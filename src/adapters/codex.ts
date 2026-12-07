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

function buildCommonFlags(
  options: {
    model?: string;
    effort?: EffortLevel;
    worktree?: boolean;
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
      'The "codex" adapter does not support effort="max". Supported values: low, medium, high, xhigh.'
    );
  }
  if (effort) {
    args.push("-c", `model_reasoning_effort="${effort}"`);
  }
  if (options.worktree) {
    args.push("--worktree");
  }
  if (options.ephemeral) {
    args.push("--ephemeral");
  }
  const skipGitCheck = options.skipGitRepoCheck ?? profile.skipGitRepoCheck;
  if (skipGitCheck) {
    args.push("--skip-git-repo-check");
  }
  if (profile.extraArgs?.length) {
    args.push(...profile.extraArgs);
  }
  return args;
}

function buildEnv(profile: ExecutorProfileConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...profile.env,
  };
}

function findSessionFile(dir: string, sessionId: string, depth = 0): string | null {
  if (depth > 4 || !fs.existsSync(dir)) {
    return null;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  // Scan newest date directories first.
  entries.sort((a, b) => b.name.localeCompare(a.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.includes(sessionId) && entry.name.endsWith(".jsonl")) {
      return full;
    }
    if (entry.isDirectory()) {
      const found = findSessionFile(full, sessionId, depth + 1);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function readFirstLine(filePath: string): string | null {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(16 * 1024);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) {
      return null;
    }
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const newlineIdx = text.indexOf("\n");
    return newlineIdx >= 0 ? text.slice(0, newlineIdx) : text;
  } finally {
    fs.closeSync(fd);
  }
}

/** Adapter for OpenAI Codex CLI (`codex exec`, `resume`, `review`). */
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
    if (req.worktree && req.ephemeral) {
      throw new Error(
        'The "codex" adapter cannot combine "worktree: true" with "ephemeral: true" (codex exec rejects --worktree with --ephemeral).'
      );
    }

    const sandbox = req.sandbox ?? profile.sandbox ?? "workspace-write";
    const useOutputSchema =
      req.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? this.resolveSchemaPath(paths) : "";
    const common = buildCommonFlags(
      {
        model: req.model,
        effort: req.effort,
        worktree: req.worktree,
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
        worktree: req.worktree,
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
    // `codex exec review` does not accept `-s` or `-C`.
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
    const args: string[] = ["exec", "review", ...common];

    if (req.base) {
      args.push("--base", req.base);
    } else if (req.commit) {
      args.push("--commit", req.commit);
    } else {
      args.push("--uncommitted");
    }

    if (req.title) {
      args.push("--title", req.title);
    }

    if (req.instructions) {
      args.push("-");
    }

    return {
      command: profile.command,
      args,
      cwd: req.cwd,
      env: buildEnv(profile),
      stdin: req.instructions,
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

  resolveWorktreePath(input: {
    cwd: string;
    sessionId?: string;
    profile: ExecutorProfileConfig;
  }): string | undefined {
    if (!input.sessionId) {
      return undefined;
    }
    const codexHome =
      input.profile.env?.CODEX_HOME ??
      process.env.CODEX_HOME ??
      path.join(os.homedir(), ".codex");
    const sessionsDir = path.join(codexHome, "sessions");
    try {
      const sessionFile = findSessionFile(sessionsDir, input.sessionId);
      if (!sessionFile) {
        return undefined;
      }
      const firstLine = readFirstLine(sessionFile);
      if (!firstLine) {
        return undefined;
      }
      const meta = JSON.parse(firstLine) as {
        type?: unknown;
        payload?: { cwd?: unknown };
      };
      if (meta.type !== "session_meta" || typeof meta.payload?.cwd !== "string") {
        return undefined;
      }
      const sessionCwd = path.resolve(meta.payload.cwd);
      const originalCwd = path.resolve(input.cwd);
      return sessionCwd !== originalCwd ? sessionCwd : undefined;
    } catch {
      return undefined;
    }
  }
}
