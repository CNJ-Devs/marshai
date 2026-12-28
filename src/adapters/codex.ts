import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureRuntimeSchemaFile } from "../schema.js";
import type {
  AdapterHealth,
  EffortLevel,
  ExecutorAdapter,
  ExecutorProfileConfig,
  ParsedStdoutEvent,
  ResumeRequest,
  ReviewRequest,
  RunRequest,
  SpawnFn,
  SpawnSpec,
  TaskPaths,
} from "../types.js";
import {
  checkCliVersion,
  firstNonEmptyLine,
  isAuthFailureText,
  isTransientProbeError,
  runCliProbe,
} from "./healthcheck.js";
import { buildGitReviewPrompt } from "./parse.js";

const MODEL_REASONING_EFFORT_ASSIGN_RE =
  /^(?:"model_reasoning_effort"|'model_reasoning_effort'|model_reasoning_effort)\s*=/;

function isModelReasoningEffortConfigArg(value: string): boolean {
  return MODEL_REASONING_EFFORT_ASSIGN_RE.test(value.trim());
}

/**
 * Splits `profile.extraArgs` around the first option-terminating `--` (if present),
 * optionally removing static `model_reasoning_effort` config overrides before `--`
 * while preserving all trailing arguments after `--` verbatim.
 */
function splitAndFilterExtraArgs(
  extraArgs: readonly string[],
  stripEffort: boolean
): { beforeDoubleDash: string[]; afterDoubleDash: string[] } {
  const beforeDoubleDash: string[] = [];
  let afterDoubleDash: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!;
    if (arg === "--") {
      afterDoubleDash = extraArgs.slice(i);
      break;
    }
    if (stripEffort) {
      if ((arg === "-c" || arg === "--config") && i + 1 < extraArgs.length) {
        if (isModelReasoningEffortConfigArg(extraArgs[i + 1]!)) {
          i += 1;
          continue;
        }
        beforeDoubleDash.push(arg, extraArgs[i + 1]!);
        i += 1;
        continue;
      }
      if (
        arg.startsWith("--config=") &&
        isModelReasoningEffortConfigArg(arg.slice("--config=".length))
      ) {
        continue;
      }
      if (arg.startsWith("-c=") && isModelReasoningEffortConfigArg(arg.slice(3))) {
        continue;
      }
      if (
        arg.startsWith("-c") &&
        arg.length > 2 &&
        !arg.startsWith("-c=") &&
        isModelReasoningEffortConfigArg(arg.slice(2))
      ) {
        continue;
      }
    }
    beforeDoubleDash.push(arg);
  }
  return { beforeDoubleDash, afterDoubleDash };
}

function buildCommonFlags(
  options: {
    model?: string;
    effort?: EffortLevel;
    ephemeral?: boolean;
    skipGitRepoCheck?: boolean;
    useOutputSchema?: boolean;
  },
  profile: ExecutorProfileConfig,
  outputPath: string,
  schemaPath: string
): string[] {
  const args: string[] = ["--json", "-o", outputPath];
  const useSchema = options.useOutputSchema ?? profile.useOutputSchema ?? true;
  if (useSchema) {
    args.push("--output-schema", schemaPath);
  }
  const model = options.model ?? profile.model;
  if (model) {
    args.push("-m", model);
  }
  const effort = options.effort ?? profile.effort;
  if (effort === "max") {
    throw new Error(
      'The "codex" adapter does not support effort="max". Supported values: low, medium, high, xhigh, ultra, persistent.'
    );
  }
  if (options.ephemeral) {
    args.push("--ephemeral");
  }
  const skipGitCheck = options.skipGitRepoCheck ?? profile.skipGitRepoCheck;
  if (skipGitCheck) {
    args.push("--skip-git-repo-check");
  }
  const { beforeDoubleDash, afterDoubleDash } = profile.extraArgs?.length
    ? splitAndFilterExtraArgs(profile.extraArgs, Boolean(effort))
    : { beforeDoubleDash: [], afterDoubleDash: [] };
  if (beforeDoubleDash.length) {
    args.push(...beforeDoubleDash);
  }
  if (effort) {
    args.push("-c", `model_reasoning_effort="${effort}"`);
  }
  if (afterDoubleDash.length) {
    args.push(...afterDoubleDash);
  }
  return args;
}

function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...profile.env,
  };
}

function readReviewModel(env: NodeJS.ProcessEnv): string | undefined {
  const codexHome =
    env.CODEX_HOME || process.env.CODEX_HOME || path.join(env.HOME || process.env.HOME || os.homedir(), ".codex");
  let config: string;
  try {
    config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return undefined;
  }
  // Ignore comments and multiline strings (e.g. developer_instructions)
  // without interpreting their contents as keys or table headers.
  const literalsAndComments = /#.*|"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'/g;
  const settings = config.replace(literalsAndComments, (token) => {
    if (token.startsWith("#")) return "";
    if (token.startsWith('"""') || token.startsWith("'''")) return '""';
    return token;
  });
  for (const line of settings.split(/\r?\n/)) {
    if (line.trimStart().startsWith("[")) {
      break;
    }
    const match = /^\s*(?:review_model|"review_model"|'review_model')\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(line);
    if (match) {
      return match[1] ?? match[2];
    }
  }
  return undefined;
}

export class CodexAdapter implements ExecutorAdapter {
  readonly kind = "codex" as const;
  readonly supported = true;
  private readonly customSchemaPath?: string;
  private readonly spawnFn?: SpawnFn;

  constructor(schemaPath?: string, spawnFn?: SpawnFn) {
    this.customSchemaPath = schemaPath;
    this.spawnFn = spawnFn;
  }

  private resolveSchemaPath(paths: TaskPaths): string {
    return this.customSchemaPath ?? paths.schemaPath ?? ensureRuntimeSchemaFile();
  }

  async healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    const ver = await checkCliVersion(profile, ["--version"], this.spawnFn);
    if (ver.status === "unavailable") {
      return ver;
    }

    const probe = await runCliProbe(
      profile.command,
      ["login", "status"],
      buildEnv(profile),
      5000,
      this.spawnFn
    );
    const combined = `${probe.stdout}\n${probe.stderr}`.trim();
    const line = firstNonEmptyLine(combined);

    if (probe.exitCode === 0 && !isAuthFailureText(combined)) {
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
          "CLI installed; auth probe inconclusive (transient network or rate-limit)",
      };
    }

    return {
      status: "needs_auth",
      available: false,
      version: ver.version,
      message:
        line || "Not authenticated; run 'codex login' or verify CODEX_HOME",
    };
  }

  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";
    const useOutputSchema =
      req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? this.resolveSchemaPath(paths) : "";
    const common = buildCommonFlags(
      {
        model: req.model,
        effort: req.effort,
        ephemeral: req.ephemeral,
        skipGitRepoCheck: req.skipGitRepoCheck,
        useOutputSchema,
      },
      profile,
      paths.outputPath,
      schemaPath
    );
    return {
      command: profile.command,
      args: ["exec", ...common, "-s", sandbox, "-"],
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: req.prompt,
    };
  }

  buildResumeSpec(
    req: ResumeRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    // `codex exec resume` does not accept `-s` or `-C`; working dir comes from spawn cwd.
    const useOutputSchema =
      req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? this.resolveSchemaPath(paths) : "";
    const common = buildCommonFlags(
      {
        model: req.model,
        effort: req.effort,
        skipGitRepoCheck: req.skipGitRepoCheck,
        useOutputSchema,
      },
      profile,
      paths.outputPath,
      schemaPath
    );
    return {
      command: profile.command,
      args: ["exec", "resume", ...common, req.sessionId, "-"],
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: req.prompt,
    };
  }

  buildReviewSpec(
    req: ReviewRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec {
    // Run reviews via read-only `codex exec` so `--output-schema` is honored
    // and configured `developer_instructions` are never overwritten.
    const useOutputSchema =
      req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? this.resolveSchemaPath(paths) : "";
    const env = buildEnv(profile);
    const common = buildCommonFlags(
      {
        model: req.model ?? profile.model ?? readReviewModel(env),
        effort: req.effort,
        skipGitRepoCheck: req.skipGitRepoCheck,
        useOutputSchema,
      },
      profile,
      paths.outputPath,
      schemaPath
    );
    return {
      command: profile.command,
      args: ["exec", ...common, "-s", "read-only", "-"],
      cwd: req.cwd,
      env,
      stdin: buildGitReviewPrompt(req, { env }),
    };
  }

  parseStdoutLine(line: string): ParsedStdoutEvent {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      return {};
    }
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const thread =
        obj.thread && typeof obj.thread === "object"
          ? (obj.thread as Record<string, unknown>)
          : undefined;
      const rawSession =
        obj.thread_id ?? obj.session_id ?? thread?.id ?? undefined;
      const sessionId = typeof rawSession === "string" ? rawSession : undefined;

      const worktreeObj =
        obj.worktree && typeof obj.worktree === "object"
          ? (obj.worktree as Record<string, unknown>)
          : undefined;
      const rawWorktree =
        obj.worktree_path ??
        obj.worktreePath ??
        worktreeObj?.path ??
        thread?.worktree_path ??
        undefined;
      const worktreePath =
        typeof rawWorktree === "string" && rawWorktree.length > 0
          ? rawWorktree
          : undefined;

      let tokensUsed: number | undefined;
      if (obj.usage && typeof obj.usage === "object") {
        const usage = obj.usage as Record<string, unknown>;
        if (typeof usage.total_tokens === "number") {
          tokensUsed = usage.total_tokens;
        } else if (
          typeof usage.input_tokens === "number" ||
          typeof usage.output_tokens === "number"
        ) {
          const input =
            typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
          const output =
            typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
          tokensUsed = input + output;
        }
      }

      return { sessionId, tokensUsed, worktreePath };
    } catch {
      return {};
    }
  }
}
