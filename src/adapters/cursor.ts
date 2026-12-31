import { cursorAdapter } from "exogent/adapters";
import { CliEnvelopeReader } from "exogent/core";
import {
  buildEnv,
  CliAdapter,
  resolveAdapterCommand,
  splitExtras,
  stripOptionBeforeTail,
  takeOption,
  takeToggle,
  withEffort,
  type CliContext,
} from "./cli.js";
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
  const raw = obj.session_id ?? obj.sessionId ?? obj.chat_id ?? obj.conversation_id;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function extractAssistantDeltaText(obj: Record<string, unknown>): string {
  let delta = "";
  cursorAdapter.readEvent?.(obj, {
    delta(chunk) { delta += chunk; },
    message() {}, resultPart() {}, progress() {}, fail() {}, tool() {}, addUsage() {},
  });
  return delta;
}

function hasAssistantToolUseBlock(obj: Record<string, unknown>): boolean {
  const content = (obj.message as { content?: unknown } | undefined)?.content;
  return (
    Array.isArray(content) &&
    content.some((block) =>
      Boolean(block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_use")
    )
  );
}

function extractNonJsonDiagnosticText(text: string): string | undefined {
  const reader = new CliEnvelopeReader();
  const lines = text.split(/\r\n?|\n/).map((line) => line.trim());
  const nonJsonLines: string[] = [];
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const res = reader.line(line);
    if (res === undefined && index < lines.length - 1) continue;
    if (res === "text") {
      if (line) nonJsonLines.push(line);
    } else if (res === "invalid" || res === undefined) {
      // Keep only plain-text lines inside interrupted frames; never leak truncated JSON/thinking fragments.
      for (let i = start; i <= index; i += 1) {
        const candidate = lines[i]!;
        if (candidate && !candidate.startsWith("{") && !parseJsonRecord(candidate)) {
          nonJsonLines.push(candidate);
        }
      }
    }
    start = index + 1;
  }
  return nonJsonLines.length > 0 ? nonJsonLines.join("\n") : undefined;
}

function extractAssistantMessageText(obj: Record<string, unknown>): string | undefined {
  const content = (obj.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return nativeAnswer(cursorAdapter, obj);
  // Preserve legacy per-block whitespace trimming before joining text blocks.
  return content.map(block => nativeAnswer(cursorAdapter, {
    type: "assistant", message: { content: [block] },
  })).filter(Boolean).join("\n") || undefined;
}

const CURSOR_API_KEY_ENV_VARS = ["CURSOR_API_KEY", "GROK_BUILD_API_KEY", "XAI_API_KEY"] as const;
const CURSOR_NO_LOGIN_PATTERN =
  /\b(?:not (?:logged in|authenticated)|(?:log ?in|sign in) required|please (?:run \/?login|log ?in|sign in))\b/i;
const CURSOR_REJECTED_AUTH_PATTERN =
  /\b(?:http\s*40[13]|401|403|invalid (?:api )?(?:key|token|credentials?)|api key (?:is )?(?:invalid|expired|revoked|rejected)|bad (?:api )?key|authentication failed|auth(?:entication)? (?:error|rejected|denied)|failed to authenticate|unauthorized|unauthenticated|forbidden|access denied|permission denied|not authorized|revoked|expired)\b/i;
const CURSOR_AUTH_HINT =
  "Not logged in; run 'cursor-agent login' (or 'agent login' / 'grok login') or set CURSOR_API_KEY / GROK_BUILD_API_KEY / XAI_API_KEY";

function findCursorApiKeyVar(env: NodeJS.ProcessEnv): string | undefined {
  return CURSOR_API_KEY_ENV_VARS.find(
    (key) => typeof env[key] === "string" && env[key]!.trim().length > 0
  );
}

function isUnauthenticatedSessionOnly(text: string, stdout: string): boolean {
  if (CURSOR_REJECTED_AUTH_PATTERN.test(text)) {
    return false;
  }
  const payload = parseJsonRecord(stdout.trim());
  if (payload && (payload.loggedIn === false || payload.authenticated === false)) {
    return typeof payload.error !== "string" && typeof payload.code !== "string";
  }
  return CURSOR_NO_LOGIN_PATTERN.test(text);
}

export class CursorAdapter extends CliAdapter {
  readonly kind = "cursor" as const;
  constructor(spawnFn?: SpawnFn) {
    super(undefined, spawnFn);
  }

  async healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    if (profile.trustProfile === "isolated-app") return isolatedHealth(profile);
    const env = buildEnv(profile);
    const command = resolveAdapterCommand(
      this.kind,
      profile,
      env,
      this.spawnFn !== undefined
    );
    const ver = await checkCliVersion(
      { ...profile, command },
      ["--version"],
      this.spawnFn
    );
    if (ver.status === "unavailable") {
      return ver;
    }

    const probe = await runCliProbe(
      command,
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
    const apiKeyVar = findCursorApiKeyVar(env);

    // Explicit credential/key rejections must remain needs_auth even when an API key env var is set.
    if (CURSOR_REJECTED_AUTH_PATTERN.test(combined)) {
      return {
        status: "needs_auth",
        available: false,
        version: ver.version,
        message: line || CURSOR_AUTH_HINT,
      };
    }

    if (isUnauthenticatedSessionOnly(combined, probe.stdout)) {
      if (apiKeyVar) {
        return {
          status: "ready",
          available: true,
          version: ver.version,
          message: `Authenticated (${apiKeyVar})`,
        };
      }
      const msg =
        line && !/^not logged in$/i.test(line)
          ? line
          : CURSOR_AUTH_HINT;
      return {
        status: "needs_auth",
        available: false,
        version: ver.version,
        message: msg,
      };
    }

    if (isAuthFailureText(combined)) {
      const msg =
        line && !/^not logged in$/i.test(line)
          ? line
          : CURSOR_AUTH_HINT;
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
      message: line || CURSOR_AUTH_HINT,
    };
  }

  protected invocation(ctx: CliContext) {
    const native = cursorAdapter.buildInvocation(ctx);
    const args = native.args.slice(0, -2);
    const trust = takeToggle(args, "--trust");
    const force = takeToggle(args, "--force", "-f");
    const cwdFlag = takeOption(args, "--cwd");
    const workspace = cwdFlag.length ? cwdFlag : takeOption(args, "--workspace");
    const resume = takeOption(args, "--resume");
    const model = takeOption(args, "--model");
    const reasoningEffort = takeOption(args, "--reasoning-effort");
    const effort = reasoningEffort.length ? reasoningEffort : takeOption(args, "--effort");
    args.splice(args.indexOf("--output-format") + 2, 0, ...trust, ...workspace, ...resume);
    if (ctx.sandbox !== "read-only") args.push(...force);
    args.push(...model);
    let extra = ctx.extraArgs;
    if (ctx.sandbox === "read-only" && extra.length) {
      // Strip value-taking permission/sandbox overrides first so toggles never shift option values.
      for (const flag of ["--permission-mode", "--mode", "--sandbox"]) {
        extra = stripOptionBeforeTail(extra, flag);
      }
      const [before, tail] = splitExtras(extra);
      const filtered = before.filter(
        (arg) => !["-f", "--force", "--yolo", "--always-approve"].includes(arg.split("=", 1)[0]!)
      );
      extra = [...filtered, ...tail];
    }
    if (effort.length) {
      // Unified grok 2.0 treats --effort as an alias for --reasoning-effort; strip the
      // opposite alias before applying withEffort so request/profile effort wins cleanly.
      const alias = effort[0] === "--reasoning-effort" ? "--effort" : "--reasoning-effort";
      const cleanedExtra = stripOptionBeforeTail(extra, alias);
      args.push(...withEffort(cleanedExtra, effort, [ctx.turn.prompt]));
    } else {
      args.push(...extra, ...native.args.slice(-2));
    }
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
    const segments: string[] = [];
    if (input.stdoutTruncated && input.stdoutTail) {
      const head = input.stdout.endsWith(input.stdoutTail)
        ? input.stdout.slice(0, input.stdout.length - input.stdoutTail.length)
        : input.stdout;
      if (head) segments.push(head);
      segments.push(input.stdoutTail);
    } else if (logTail) {
      if (input.stdout) segments.push(input.stdout);
      segments.push(logTail);
    } else {
      segments.push(input.stdout);
    }

    const segmentEnvelopes = segments.map((seg) => parseJsonEnvelopes(seg));
    const totalEnvelopes = segmentEnvelopes.reduce((sum, list) => sum + list.length, 0);
    const scanText = segments.join("\n");

    if (totalEnvelopes === 0) {
      return parseJsonEnvelopeOutput(scanText);
    }

    let sessionId: string | undefined;
    let tokensUsed: number | undefined;
    let resultText: string | undefined;
    let lastAssistantText: string | undefined;
    const assistantDeltaChunks: string[] = [];
    let result: StructuredTaskResult | undefined;
    const deniedActions: string[] = [];
    let error: string | undefined;
    let sawSuccessResult = false;
    let sawIgnoredStreamFrame = false;

    const flushAssistantDeltas = () => {
      if (assistantDeltaChunks.length === 0) return;
      const flushed = assistantDeltaChunks.join("").trim();
      if (flushed) lastAssistantText = flushed;
      assistantDeltaChunks.length = 0;
    };

    for (let segIdx = 0; segIdx < segmentEnvelopes.length; segIdx += 1) {
      // Never concatenate unfinished incremental deltas across a stdout truncation gap.
      if (segIdx > 0) assistantDeltaChunks.length = 0;

      for (const obj of segmentEnvelopes[segIdx]!) {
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
        if (type === "thinking") {
          // Unified grok 2.0 streams internal reasoning frames; never surface them as output or error.
          sawIgnoredStreamFrame = true;
          continue;
        } else if (type === "assistant") {
          if (typeof obj.timestamp_ms === "number") {
            const chunk = extractAssistantDeltaText(obj);
            if (chunk) assistantDeltaChunks.push(chunk);
            if (hasAssistantToolUseBlock(obj)) flushAssistantDeltas();
          } else {
            const txt = extractAssistantMessageText(obj);
            if (txt) {
              lastAssistantText = txt;
              assistantDeltaChunks.length = 0;
            } else if (hasAssistantToolUseBlock(obj)) {
              flushAssistantDeltas();
            }
          }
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
          sawIgnoredStreamFrame = true;
          if (type === "tool_call" || type === "user") flushAssistantDeltas();
          continue;
        } else if (type === "error" || type === "turn.failed") {
          error = extractExplicitEnvelopeError(obj);
          sawSuccessResult = false;
        } else {
          const currentText =
            (typeof obj.result === "string" && obj.result.trim()) ||
            (typeof obj.response === "string" && obj.response.trim()) ||
            (type === undefined && !sawSuccessResult && typeof obj.text === "string" && obj.text.trim()) ||
            undefined;
          const envErr = !sawSuccessResult ? extractExplicitEnvelopeError(obj, currentText) : undefined;
          if (envErr) {
            error = envErr;
          } else if (type === undefined && currentText && !sawSuccessResult) {
            resultText = currentText;
          } else if (type !== undefined) {
            sawIgnoredStreamFrame = true;
          }
        }
      }
    }

    const streamedAssistantText = assistantDeltaChunks.join("").trim() || undefined;
    const assistantText = streamedAssistantText ?? lastAssistantText;
    const rawLastMessage =
      resultText ??
      assistantText ??
      (error
        ? undefined
        : sawIgnoredStreamFrame
          ? extractNonJsonDiagnosticText(scanText)
          : input.stdout.trim() || undefined);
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
