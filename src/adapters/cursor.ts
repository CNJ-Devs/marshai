import type {
  AdapterHealth,
  ExecutorAdapter,
  ExecutorProfileConfig,
  ParsedFinalOutput,
  ParsedStdoutEvent,
  ResumeRequest,
  ReviewRequest,
  RunRequest,
  SandboxMode,
  SpawnFn,
  SpawnSpec,
  StructuredTaskResult,
  TaskPaths,
} from "../types.js";
import {
  checkCliVersion,
  firstNonEmptyLine,
  isAuthFailureText,
  isTransientProbeError,
  runCliProbe,
  stripAnsi,
} from "./healthcheck.js";
import {
  buildGitReviewPrompt,
  extractDeniedActions,
  extractExplicitEnvelopeError,
  extractTokensUsed,
  formatDeniedActionsError,
  isStructuredTaskResult,
  parseJsonEnvelopeOutput,
} from "./parse.js";

const STRUCTURED_OUTPUT_MARKER = "[MarshAI Output Format:";
const STRUCTURED_OUTPUT_SUFFIX =
  '\n\n[MarshAI Output Format: Reply with a single raw JSON object (no markdown fences) matching {"status":"completed"|"partial"|"blocked"|"failed","summary":string,"changed_files":string[],"commands_run":[{"command":string,"passed":boolean,"notes":string}],"blockers":string[],"next_steps":string[]}.]';

function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...profile.env,
  };
}

function appendStructuredSuffix(prompt: string, useOutputSchema: boolean): string {
  if (!useOutputSchema || prompt.includes(STRUCTURED_OUTPUT_MARKER)) {
    return prompt;
  }
  return `${prompt}${STRUCTURED_OUTPUT_SUFFIX}`;
}

function pushSandboxArgs(args: string[], sandbox: SandboxMode): void {
  switch (sandbox) {
    case "read-only":
      args.push("--mode", "plan", "--sandbox", "enabled");
      return;
    case "workspace-write":
      args.push("--sandbox", "enabled", "-f");
      return;
    case "danger-full-access":
      args.push("--sandbox", "disabled", "-f");
      return;
  }
}

function extractCursorSessionId(obj: Record<string, unknown>): string | undefined {
  const raw = obj.session_id ?? obj.chat_id ?? obj.conversation_id;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function extractAssistantMessageText(obj: Record<string, unknown>): string | undefined {
  const msg =
    obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)
      ? (obj.message as Record<string, unknown>)
      : undefined;
  if (!msg) return undefined;
  if (typeof msg.content === "string" && msg.content.trim()) {
    return msg.content.trim();
  }
  if (Array.isArray(msg.content)) {
    const parts: string[] = [];
    for (const block of msg.content) {
      if (block && typeof block === "object" && !Array.isArray(block)) {
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          parts.push(b.text.trim());
        }
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return undefined;
}

function tryParseStructuredFromText(text: string): StructuredTaskResult | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const candidates = [trimmed];
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (fenced?.[1]) {
    candidates.push(fenced[1].trim());
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isStructuredTaskResult(parsed)) {
        return parsed;
      }
    } catch {
      // Keep scanning.
    }
  }
  return undefined;
}

export class CursorAdapter implements ExecutorAdapter {
  readonly kind = "cursor" as const;
  readonly supported = true;
  private readonly spawnFn?: SpawnFn;

  constructor(spawnFn?: SpawnFn) {
    this.spawnFn = spawnFn;
  }

  async healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    const ver = await checkCliVersion(profile, ["--version"], this.spawnFn);
    if (ver.status === "unavailable") {
      return ver;
    }

    const env = buildEnv(profile);
    if (typeof env.CURSOR_API_KEY === "string" && env.CURSOR_API_KEY.trim()) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: "Authenticated (CURSOR_API_KEY)",
      };
    }

    const probe = await runCliProbe(
      profile.command,
      ["status"],
      env,
      5000,
      this.spawnFn
    );
    const combined = stripAnsi(`${probe.stdout}\n${probe.stderr}`).trim();
    const meaningfulLine = combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.toLowerCase().startsWith("starting login"));
    const line = meaningfulLine ?? firstNonEmptyLine(combined);

    if (isAuthFailureText(combined)) {
      const msg =
        line && !/^not logged in$/i.test(line)
          ? line
          : "Not logged in; run 'cursor-agent login' or set CURSOR_API_KEY";
      return {
        status: "needs_auth",
        available: false,
        version: ver.version,
        message: msg,
      };
    }

    if (probe.exitCode === 0) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: line || "Authenticated",
      };
    }

    if (isTransientProbeError(combined, probe.timedOut)) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message:
          "CLI installed; auth probe inconclusive (offline or rate-limited)",
      };
    }

    return {
      status: "needs_auth",
      available: false,
      version: ver.version,
      message:
        line || "Not logged in; run 'cursor-agent login' or set CURSOR_API_KEY",
    };
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    if (req.ephemeral) {
      throw new Error(
        'The "cursor" adapter does not support "ephemeral: true" (cursor-agent CLI has no no-session-persistence flag). Omit ephemeral or use "codex" or "claude".'
      );
    }

    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;

    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--trust",
      "--workspace",
      req.cwd,
    ];
    pushSandboxArgs(args, sandbox);

    if (model) {
      args.push("--model", model);
    }
    if (profile.extraArgs?.length) {
      args.push(...profile.extraArgs);
    }

    const finalPrompt = appendStructuredSuffix(req.prompt, useSchema);
    args.push("--", finalPrompt);

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
    };
  }

  buildResumeSpec(
    req: ResumeRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";

    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--trust",
      "--workspace",
      req.cwd,
      "--resume",
      req.sessionId,
    ];
    pushSandboxArgs(args, sandbox);

    if (model) {
      args.push("--model", model);
    }
    if (profile.extraArgs?.length) {
      args.push(...profile.extraArgs);
    }

    const finalPrompt = appendStructuredSuffix(req.prompt, useSchema);
    args.push("--", finalPrompt);

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
    };
  }

  buildReviewSpec(
    req: ReviewRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    const env = buildEnv(profile);
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;

    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--trust",
      "--workspace",
      req.cwd,
      "--mode",
      "plan",
      "--sandbox",
      "enabled",
    ];

    if (model) {
      args.push("--model", model);
    }
    if (profile.extraArgs?.length) {
      args.push(...profile.extraArgs);
    }

    const reviewPrompt = appendStructuredSuffix(
      buildGitReviewPrompt(req, { env, noShell: true, maxInlineBytes: 48_000 }),
      useSchema
    );
    args.push("--", reviewPrompt);

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env,
    };
  }

  parseStdoutLine(line: string): ParsedStdoutEvent {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      const obj = parsed as Record<string, unknown>;
      return {
        sessionId: extractCursorSessionId(obj),
        tokensUsed: extractTokensUsed(obj.usage),
      };
    } catch {
      return {};
    }
  }

  parseFinalOutput(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
  }): ParsedFinalOutput {
    const jsonLines = input.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("{"));

    if (jsonLines.length === 0) {
      return parseJsonEnvelopeOutput(input.stdout);
    }

    let sessionId: string | undefined;
    let tokensUsed: number | undefined;
    let resultText: string | undefined;
    let lastAssistantText: string | undefined;
    let result: StructuredTaskResult | undefined;
    const deniedActions: string[] = [];
    let error: string | undefined;
    let sawSuccessResult = false;

    for (const line of jsonLines) {
      let obj: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          continue;
        }
        obj = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const sid = extractCursorSessionId(obj);
      if (sid) sessionId = sid;

      const u = extractTokensUsed(obj.usage);
      if (u !== undefined) tokensUsed = u;

      for (const label of extractDeniedActions(obj)) {
        if (!deniedActions.includes(label)) {
          deniedActions.push(label);
        }
      }

      if (isStructuredTaskResult(obj.structured_output)) {
        result = obj.structured_output;
      } else if (isStructuredTaskResult(obj)) {
        result = obj;
      }

      const type = typeof obj.type === "string" ? obj.type : undefined;
      if (type === "assistant") {
        const txt = extractAssistantMessageText(obj);
        if (txt) lastAssistantText = txt;
      } else if (type === "result") {
        const currentResultText =
          typeof obj.result === "string" && obj.result.trim()
            ? obj.result.trim()
            : undefined;
        if (currentResultText) {
          resultText = currentResultText;
        }
        const envErr = extractExplicitEnvelopeError(obj, currentResultText);
        if (envErr) {
          error = envErr;
          sawSuccessResult = false;
        } else {
          // A terminal non-error result event supersedes earlier transient errors.
          error = undefined;
          sawSuccessResult = true;
        }
      } else if (type === "tool_call" || type === "user" || type === "system") {
        // Intermediate tool/system events (e.g., a failing test command during TDD)
        // must not latch a fatal task error on their own.
        continue;
      } else if (type === "error" || type === "turn.failed") {
        error = extractExplicitEnvelopeError(obj);
        sawSuccessResult = false;
      } else {
        const currentText =
          (typeof obj.result === "string" && obj.result.trim()) ||
          (typeof obj.response === "string" && obj.response.trim()) ||
          undefined;
        const envErr = !sawSuccessResult ? extractExplicitEnvelopeError(obj, currentText) : undefined;
        if (envErr) {
          error = envErr;
        } else if (currentText) {
          resultText = currentText;
        }
      }
    }

    const rawLastMessage =
      resultText ??
      lastAssistantText ??
      (error ? undefined : input.stdout.trim() || undefined);
    if (!result && rawLastMessage) {
      result = tryParseStructuredFromText(rawLastMessage);
    }
    if (!error && deniedActions.length > 0 && (!result || result.status === "failed")) {
      error = formatDeniedActionsError(deniedActions);
    }

    return {
      sessionId,
      tokensUsed,
      result,
      rawLastMessage,
      error,
    };
  }
}
