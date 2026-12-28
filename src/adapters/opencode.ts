import type {
  AdapterHealth,
  EffortLevel,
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
  isTransientProbeError,
  runCliProbe,
} from "./healthcheck.js";
import {
  buildGitReviewPrompt,
  extractDeniedActions,
  extractTokensUsed,
  formatDeniedActionsError,
  isStructuredTaskResult,
  readErrorString,
  stripFlagFromExtraArgs,
} from "./parse.js";

function appendVariantAndExtraArgs(
  args: string[],
  profile: ExecutorProfileConfig,
  effort?: EffortLevel
): string[] {
  const { beforeDoubleDash, afterDoubleDash } = profile.extraArgs?.length
    ? stripFlagFromExtraArgs(profile.extraArgs, ["--variant"], Boolean(effort))
    : { beforeDoubleDash: [], afterDoubleDash: [] };
  if (beforeDoubleDash.length) {
    args.push(...beforeDoubleDash);
  }
  if (effort) {
    args.push("--variant", effort);
  }
  return afterDoubleDash;
}

function appendOpenCodePrompt(
  args: string[],
  finalPrompt: string,
  afterDoubleDash: readonly string[]
): void {
  if (afterDoubleDash.length > 0) {
    args.push("--", ...afterDoubleDash.slice(1), finalPrompt);
  } else {
    args.push("--", finalPrompt);
  }
}

const PROVIDER_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
] as const;

const STRUCTURED_OUTPUT_MARKER = "[MarshAI Output Format:";
const STRUCTURED_OUTPUT_SUFFIX =
  '\n\n[MarshAI Output Format: Reply with a single raw JSON object (no markdown fences) matching {"status":"completed"|"partial"|"blocked"|"failed","summary":string,"changed_files":string[],"commands_run":[{"command":string,"passed":boolean,"notes":string}],"blockers":string[],"next_steps":string[]}.]';

function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...profile.env,
  };
}

function mapSandboxToOpenCodeAgent(sandbox: SandboxMode): string {
  return sandbox === "read-only" ? "plan" : "build";
}

function appendStructuredSuffix(prompt: string, useOutputSchema: boolean): string {
  if (!useOutputSchema || prompt.includes(STRUCTURED_OUTPUT_MARKER)) {
    return prompt;
  }
  return `${prompt}${STRUCTURED_OUTPUT_SUFFIX}`;
}

function extractOpenCodeTokens(obj: Record<string, unknown>): number | undefined {
  const part =
    obj.part && typeof obj.part === "object" && !Array.isArray(obj.part)
      ? (obj.part as Record<string, unknown>)
      : undefined;
  const rawTokens = part?.tokens ?? obj.tokens;
  if (rawTokens && typeof rawTokens === "object" && !Array.isArray(rawTokens)) {
    const t = rawTokens as Record<string, unknown>;
    if (typeof t.total === "number" && t.total > 0) {
      return t.total;
    }
    let sum = 0;
    let saw = false;
    for (const v of [t.input, t.output, t.reasoning]) {
      if (typeof v === "number") {
        sum += v;
        saw = true;
      }
    }
    const cache =
      t.cache && typeof t.cache === "object" && !Array.isArray(t.cache)
        ? (t.cache as Record<string, unknown>)
        : undefined;
    if (cache) {
      for (const v of [cache.read, cache.write]) {
        if (typeof v === "number") {
          sum += v;
          saw = true;
        }
      }
    }
    if (saw) {
      return sum;
    }
  }
  return extractTokensUsed(obj.usage);
}

function extractOpenCodeSessionId(obj: Record<string, unknown>): string | undefined {
  const part =
    obj.part && typeof obj.part === "object" && !Array.isArray(obj.part)
      ? (obj.part as Record<string, unknown>)
      : undefined;
  const raw =
    obj.sessionID ?? obj.session_id ?? part?.sessionID ?? part?.session_id;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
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
      // Keep trying remaining candidates.
    }
  }
  return undefined;
}

function countNonFreeProviders(modelsStdout: string): string[] {
  const providers = new Set<string>();
  for (const rawLine of modelsStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("/")) continue;
    const provider = line.split("/", 1)[0]?.trim();
    if (provider && provider !== "opencode") {
      providers.add(provider);
    }
  }
  return [...providers];
}

export class OpenCodeAdapter implements ExecutorAdapter {
  readonly kind = "opencode" as const;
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
    const activeEnvKeys = PROVIDER_ENV_KEYS.filter(
      (k) => typeof env[k] === "string" && env[k]!.trim().length > 0
    );

    const authProbe = await runCliProbe(
      profile.command,
      ["auth", "list"],
      env,
      5000,
      this.spawnFn
    );
    const authText = `${authProbe.stdout}\n${authProbe.stderr}`.trim();
    const credMatch = /(\d+)\s+credentials?/i.exec(authText);
    const credCount = credMatch ? Number.parseInt(credMatch[1]!, 10) : null;

    if (authProbe.exitCode === 0 && credCount !== null && credCount > 0) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: `Authenticated (${credCount} credential${credCount === 1 ? "" : "s"})`,
      };
    }

    if (activeEnvKeys.length > 0) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: `Ready (${activeEnvKeys[0]} set)`,
      };
    }

    // Check if a local/custom provider (e.g. ollama, lmstudio, openrouter) is configured in opencode.json.
    const modelsProbe = await runCliProbe(
      profile.command,
      ["models"],
      env,
      5000,
      this.spawnFn
    );
    if (modelsProbe.exitCode === 0) {
      const nonFreeProviders = countNonFreeProviders(modelsProbe.stdout);
      if (nonFreeProviders.length > 0) {
        return {
          status: "ready",
          available: true,
          version: ver.version,
          message: `Ready (providers: ${nonFreeProviders.slice(0, 3).join(", ")})`,
        };
      }
    }

    if (
      isTransientProbeError(authText, authProbe.timedOut) ||
      isTransientProbeError(
        `${modelsProbe.stdout}\n${modelsProbe.stderr}`,
        modelsProbe.timedOut
      )
    ) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: "CLI installed; auth probe inconclusive (timeout or transient error)",
      };
    }

    return {
      status: "needs_auth",
      available: false,
      version: ver.version,
      message:
        "No credentials configured (0 credentials); run 'opencode auth login' or configure a provider API key",
    };
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    if (req.ephemeral) {
      throw new Error(
        'The "opencode" adapter does not support "ephemeral: true" (opencode CLI always persists sessions). Omit ephemeral or use "codex" or "claude".'
      );
    }

    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = [
      "run",
      "--format",
      "json",
      "--agent",
      mapSandboxToOpenCodeAgent(sandbox),
    ];

    if (model) {
      args.push("-m", model);
    }
    const afterDoubleDash = appendVariantAndExtraArgs(args, profile, effort);

    const finalPrompt = appendStructuredSuffix(req.prompt, useSchema);
    appendOpenCodePrompt(args, finalPrompt, afterDoubleDash);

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
    const sandbox = req.sandbox ?? profile.sandbox;
    const useSchema = req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const model = req.model ?? profile.model;
    const effort = req.effort ?? profile.effort;

    const args: string[] = ["run", "--format", "json", "-s", req.sessionId];
    if (sandbox) {
      args.push("--agent", mapSandboxToOpenCodeAgent(sandbox));
    }

    if (model) {
      args.push("-m", model);
    }
    const afterDoubleDash = appendVariantAndExtraArgs(args, profile, effort);

    const finalPrompt = appendStructuredSuffix(req.prompt, useSchema);
    appendOpenCodePrompt(args, finalPrompt, afterDoubleDash);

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
    const effort = req.effort ?? profile.effort;

    const args: string[] = ["run", "--format", "json", "--agent", "plan"];

    if (model) {
      args.push("-m", model);
    }
    const afterDoubleDash = appendVariantAndExtraArgs(args, profile, effort);

    const reviewPrompt = appendStructuredSuffix(
      buildGitReviewPrompt(req, { env, noShell: true, maxInlineBytes: 48_000 }),
      useSchema
    );
    appendOpenCodePrompt(args, reviewPrompt, afterDoubleDash);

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
        sessionId: extractOpenCodeSessionId(obj),
        tokensUsed: extractOpenCodeTokens(obj),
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
    let sessionId: string | undefined;
    let totalTokens = 0;
    let sawTokens = false;
    const textChunks: string[] = [];
    const deniedActions: string[] = [];
    let error: string | undefined;

    for (const rawLine of input.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) continue;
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

      const sid = extractOpenCodeSessionId(obj);
      if (sid) sessionId = sid;

      const stepTokens = extractOpenCodeTokens(obj);
      if (stepTokens !== undefined) {
        totalTokens += stepTokens;
        sawTokens = true;
      }

      for (const label of extractDeniedActions(obj)) {
        if (!deniedActions.includes(label)) {
          deniedActions.push(label);
        }
      }

      const type = typeof obj.type === "string" ? obj.type : undefined;
      const part =
        obj.part && typeof obj.part === "object" && !Array.isArray(obj.part)
          ? (obj.part as Record<string, unknown>)
          : undefined;

      if (type === "text" && typeof part?.text === "string" && part.text.trim()) {
        textChunks.push(part.text.trim());
      } else if (type === "error") {
        error =
          readErrorString(obj.error) ??
          readErrorString(obj.message) ??
          "OpenCode execution error";
      }
    }

    const joinedText = textChunks.join("\n\n").trim();
    const lastChunk = textChunks.at(-1)?.trim();
    const rawLastMessage =
      joinedText || (error ? undefined : firstNonEmptyLine(input.stdout)) || undefined;
    const result =
      (lastChunk ? tryParseStructuredFromText(lastChunk) : undefined) ??
      (joinedText ? tryParseStructuredFromText(joinedText) : undefined);

    if (!error && deniedActions.length > 0 && (!result || result.status === "failed")) {
      error = formatDeniedActionsError(deniedActions);
    }

    return {
      sessionId,
      tokensUsed: sawTokens ? totalTokens : undefined,
      result,
      rawLastMessage,
      error,
    };
  }
}
