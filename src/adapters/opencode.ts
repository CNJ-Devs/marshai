import { opencodeAdapter, probeCliHelpSync } from "exogent/adapters";
import {
  buildEnv,
  CliAdapter,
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
  extractOpenCodeTokens,
  formatDeniedActionsError,
  tryParseStructuredFromText,
  readErrorString,
  readLogTailText,
} from "./parse.js";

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

function extractOpenCodeSessionId(obj: Record<string, unknown>): string | undefined {
  const part =
    obj.part && typeof obj.part === "object" && !Array.isArray(obj.part)
      ? (obj.part as Record<string, unknown>)
      : undefined;
  const raw =
    obj.sessionID ?? obj.session_id ?? part?.sessionID ?? part?.session_id;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

const OPENCODE_NO_AUTH_PATTERN =
  /\b(?:0\s+(?:credentials?|integrations?|providers?)|no\s+(?:authenticated\s+)?(?:credentials?|integrations?|providers?)(?:\s+(?:found|configured|available))?|not\s+(?:authenticated|logged\s+in|signed\s+in))\b/i;

const OPENCODE_BORDER_ONLY_PATTERN = /^[-_=─━═┌┐└┘├┤┬┴┼│┃|+.\s]+$/;
const OPENCODE_COLUMN_HEADER_PATTERN =
  /^(?:provider|integration|name|service)(?:\s+(?:type|method|auth|status|account|source))+$/i;
const OPENCODE_GENERIC_NON_ENTRY_PATTERN =
  /^(?:none|empty|n\/a|credentials?|integrations?|providers?|authenticated\s+integrations?)$/i;

function extractOpenCodeAuthenticatedSummary(authText: string): string | undefined {
  const cleaned = stripAnsi(authText).trim();
  if (!cleaned || OPENCODE_NO_AUTH_PATTERN.test(cleaned) || isAuthFailureText(cleaned)) {
    return undefined;
  }

  const credMatch = /\b(\d+)\s+credentials?\b/i.exec(cleaned);
  if (credMatch) {
    const count = Number.parseInt(credMatch[1]!, 10);
    return count > 0
      ? `Authenticated (${count} credential${count === 1 ? "" : "s"})`
      : undefined;
  }

  const intMatch = /\b(\d+)\s+integrations?\b/i.exec(cleaned);
  if (intMatch) {
    const count = Number.parseInt(intMatch[1]!, 10);
    return count > 0
      ? `Authenticated (${count} integration${count === 1 ? "" : "s"})`
      : undefined;
  }

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^[│┃|•●*✓✔]+\s*/, "")
      .replace(/\s*[│┃|]+$/, "")
      .trim();
    if (!line || OPENCODE_BORDER_ONLY_PATTERN.test(line)) continue;
    if (line.endsWith(":")) continue;
    if (/^credentials\s+[~/.\\a-z]/i.test(line)) continue;
    if (OPENCODE_COLUMN_HEADER_PATTERN.test(line)) continue;
    if (OPENCODE_GENERIC_NON_ENTRY_PATTERN.test(line)) continue;
    if (/^(?:usage:|tip:|note:|hint:|warning:|error:|run\s+['"]?opencode\b)/i.test(line)) {
      continue;
    }
    if (/[a-z0-9]/i.test(line)) {
      return `Authenticated (${line.slice(0, 80)})`;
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

export class OpenCodeAdapter extends CliAdapter {
  readonly kind = "opencode" as const;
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
    const authSummary =
      authProbe.exitCode === 0
        ? extractOpenCodeAuthenticatedSummary(authText)
        : undefined;

    if (authSummary) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: authSummary,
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
    const modelsArgs = ["models"];
    if (this.spawnFn === undefined) {
      const help = probeCliHelpSync(profile.command, ["models", "--help"], { env });
      if (help && /(?:^|[\s,])--standalone\b/.test(help.text)) {
        modelsArgs.push("--standalone");
      }
    }
    const modelsProbe = await runCliProbe(
      profile.command,
      modelsArgs,
      env,
      modelsArgs.includes("--standalone") ? 10_000 : 5000,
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
        "No credentials configured (0 credentials / no authenticated integrations); run 'opencode auth login' or configure a provider API key",
    };
  }

  protected invocation(ctx: CliContext) {
    const native = opencodeAdapter.buildInvocation(ctx);
    const args = native.args.slice(0, -2);
    const effort = takeOption(args, "--variant");
    // Legacy launchers use short aliases and expect the session before the agent.
    const model = takeOption(args, "--model");
    const session = takeOption(args, "--session");
    const agent = takeOption(args, "--agent");
    const auto = takeToggle(args, "--auto");
    const standalone = takeToggle(args, "--standalone");
    if (session.length) args.push("-s", session[1]);
    if (!ctx.inheritSandbox) args.push(...agent, ...auto);
    if (standalone.length) args.push(...standalone);
    if (model.length) args.push("-m", model[1]);
    // OpenCode v2 encodes effort into --model provider/model#variant instead of --variant;
    // strip stale v1 --variant flags from profile extraArgs when effort was already encoded.
    const baseExtra =
      ctx.effort && effort.length === 0
        ? stripOptionBeforeTail(ctx.extraArgs, "--variant")
        : ctx.extraArgs;
    args.push(...withEffort(baseExtra, effort, [ctx.turn.prompt]));
    return { args };
  }

  parseStdoutLine(line: string): ParsedStdoutEvent {
    const obj = parseJsonRecord(line);
    return obj ? { sessionId: extractOpenCodeSessionId(obj), tokensUsed: extractOpenCodeTokens(obj) } : {};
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
    let sessionId: string | undefined;
    let totalTokens = 0;
    let sawTokens = false;
    const textChunks: string[] = [];
    const deniedActions: string[] = [];
    let error: string | undefined;

    for (const obj of parseJsonEnvelopes(scanText)) {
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
      if (type === "text") {
        const text = nativeAnswer(opencodeAdapter, obj);
        if (text) textChunks.push(text);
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
