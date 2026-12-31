import { cursorAdapter } from "exogent/adapters";
import { buildEnv, CliAdapter, takeOption, type CliContext } from "./cli.js";
import type {
  AdapterHealth,
  ExecutorProfileConfig,
  ParsedFinalOutput,
  ParsedStdoutEvent,
  SpawnFn,
  StructuredTaskResult,
} from "../types.js";
import {
  checkCliVersion,
  isolatedHealth,
  firstNonEmptyLine,
  isAuthFailureText,
  isTransientProbeError,
  runCliProbe,
  stripAnsi,
} from "./healthcheck.js";
import {
  parseJsonRecord,
  parseJsonEnvelopes,
  nativeAnswer,
  extractDeniedActions,
  extractExplicitEnvelopeError,
  extractTokensUsed,
  formatDeniedActionsError,
  isStructuredTaskResult,
  tryParseStructuredFromText,
  parseJsonEnvelopeOutput,
  readLogTailText,
} from "./parse.js";

function extractCursorSessionId(obj: Record<string, unknown>): string | undefined {
  const raw = obj.session_id ?? obj.chat_id ?? obj.conversation_id;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function extractAssistantMessageText(obj: Record<string, unknown>): string | undefined {
  const content = (obj.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return nativeAnswer(cursorAdapter, obj);
  // Preserve legacy per-block whitespace trimming before joining text blocks.
  return content.map(block => nativeAnswer(cursorAdapter, {
    type: "assistant", message: { content: [block] },
  })).filter(Boolean).join("\n") || undefined;
}

export class CursorAdapter extends CliAdapter {
  readonly kind = "cursor" as const;
  constructor(spawnFn?: SpawnFn) {
    super(undefined, spawnFn);
  }

  async healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    if (profile.trustProfile === "isolated-app") return isolatedHealth(profile);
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

  protected invocation(ctx: CliContext) {
    const native = cursorAdapter.buildInvocation(ctx);
    const args = native.args.slice(0, -2);
    const workspace = takeOption(args, "--workspace");
    const resume = takeOption(args, "--resume");
    const model = takeOption(args, "--model");
    args.splice(args.indexOf("--output-format") + 2, 0, "--trust", ...workspace, ...resume);
    if (ctx.sandbox !== "read-only") args.push("-f");
    args.push(...model, ...ctx.extraArgs, ...native.args.slice(-2));
    return { args };
  }

  parseStdoutLine(line: string): ParsedStdoutEvent {
    const obj = parseJsonRecord(line);
    return obj ? { sessionId: extractCursorSessionId(obj), tokensUsed: extractTokensUsed(obj.usage) } : {};
  }

  parseFinalOutput(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
    logPath?: string;
    stdoutTruncated?: boolean;
    stdoutTail?: string;
  }): ParsedFinalOutput {
    const logTail =
      input.stdoutTruncated && !input.stdoutTail && input.logPath
        ? readLogTailText(input.logPath)
        : null;
    const scanText = logTail ? `${input.stdout}\n${logTail}` : input.stdout;
    const envelopes = parseJsonEnvelopes(scanText);

    if (envelopes.length === 0) {
      return parseJsonEnvelopeOutput(scanText);
    }

    let sessionId: string | undefined;
    let tokensUsed: number | undefined;
    let resultText: string | undefined;
    let lastAssistantText: string | undefined;
    let result: StructuredTaskResult | undefined;
    const deniedActions: string[] = [];
    let error: string | undefined;
    let sawSuccessResult = false;

    for (const obj of envelopes) {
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
