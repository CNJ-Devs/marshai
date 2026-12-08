import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "./adapters/index.js";
import { isStructuredTaskResult } from "./adapters/parse.js";
import { getMarshaiHome, loadConfig, resolveExecutorProfile } from "./config.js";
import {
  captureGateBaseline,
  evaluateReviewGate,
  resolveGitWorktreeRoot,
} from "./gate.js";
import { ensureRuntimeSchemaFile } from "./schema.js";
import {
  createTaskDir,
  createTaskId,
  listTasksDetailed,
  loadTask,
  readLogTail,
  saveTask,
  type CorruptTaskEntry,
} from "./store.js";
import { isTerminalStatus, waitForTasks } from "./wait.js";
import type {
  EffortLevel,
  ExecutorAdapter,
  ExecutorProfileConfig,
  MarshaiConfig,
  ParsedFinalOutput,
  SandboxMode,
  SessionOwner,
  SpawnFn,
  SpawnSpec,
  TaskKind,
  TaskRecord,
} from "./types.js";

export interface TaskProgressEvent {
  taskId: string;
  executor: string;
  progress: number;
  elapsedMs: number;
  message: string;
}

export type ProgressCallback = (event: TaskProgressEvent) => void;

export interface RunnerOptions {
  marshaiHome?: string;
  configPath?: string;
  spawnFn?: SpawnFn;
  getAdapterFn?: typeof getAdapter;
  env?: NodeJS.ProcessEnv;
  progressIntervalMs?: number;
}

export const MARSHAI_ROLE_ENV = "MARSHAI_ROLE";
export const MARSHAI_TASK_ID_ENV = "MARSHAI_TASK_ID";
export const MARSHAI_DEPTH_ENV = "MARSHAI_DEPTH";
export const MARSHAI_MAX_DEPTH_ENV = "MARSHAI_MAX_DEPTH";

export interface MarshaiSessionContext {
  role: "commander" | "executor";
  depth: number;
  maxDepth: number;
  taskId: string | null;
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  return Number.parseInt(trimmed, 10);
}

/** Inspects MarshAI role/depth environment variables to detect whether this process is a Commander or Executor worker. */
export function getSessionContext(
  env: NodeJS.ProcessEnv = process.env
): MarshaiSessionContext {
  const isExecutorRole =
    env[MARSHAI_ROLE_ENV]?.trim().toLowerCase() === "executor";
  const parsedDepth = parseNonNegativeInt(env[MARSHAI_DEPTH_ENV]);
  const depth = parsedDepth ?? (isExecutorRole ? 1 : 0);
  const role: "commander" | "executor" =
    isExecutorRole || depth > 0 ? "executor" : "commander";
  const maxDepth = parseNonNegativeInt(env[MARSHAI_MAX_DEPTH_ENV]) ?? 1;
  const taskId = env[MARSHAI_TASK_ID_ENV]?.trim() || null;

  return {
    role,
    depth,
    maxDepth,
    taskId,
  };
}

/** Rejects nested MarshAI delegation when the current process is already running at or beyond max depth. */
export function assertDelegationAllowed(
  env: NodeJS.ProcessEnv = process.env
): MarshaiSessionContext {
  const ctx = getSessionContext(env);
  if (ctx.depth >= ctx.maxDepth) {
    throw new Error(
      `Nested MarshAI delegation is blocked: this process is already running inside a MarshAI ${ctx.role} session (MARSHAI_ROLE=${ctx.role}, MARSHAI_DEPTH=${ctx.depth}, max_depth=${ctx.maxDepth}${ctx.taskId ? `, task_id=${ctx.taskId}` : ""}). Execute the task directly in cwd instead of calling marshai_run, marshai_resume, or marshai_review.`
    );
  }
  return ctx;
}

/** Prepends an explicit worker-identity header so dispatched sessions recognize they are Executors, not the Commander. */
export function wrapExecutorPrompt(
  prompt: string,
  context: { taskId: string; executor: string; depth: number }
): string {
  return `[MarshAI Executor Context: role=executor, task_id=${context.taskId}, executor=${context.executor}, depth=${context.depth}. You are an execution worker dispatched by a Commander, not the Commander. Execute this task directly in cwd and do NOT delegate back through marshai_* tools.]\n\n${prompt}`;
}

function startProgressHeartbeat(
  taskId: string,
  executor: string,
  startedAtMs: number,
  intervalMs: number,
  onProgress?: ProgressCallback
): () => void {
  if (!onProgress) {
    return () => undefined;
  }
  let progress = 1;
  const emit = (isStart = false) => {
    const elapsedMs = Math.max(0, Date.now() - startedAtMs);
    const elapsedSec = Math.round(elapsedMs / 1000);
    onProgress({
      taskId,
      executor,
      progress,
      elapsedMs,
      message: isStart
        ? `MarshAI task ${taskId} started on ${executor}`
        : `MarshAI task ${taskId} still running on ${executor} (${elapsedSec}s elapsed)`,
    });
    progress += 1;
  };
  emit(true);
  const timer = setInterval(() => emit(false), Math.max(10, intervalMs));
  timer.unref();
  return () => clearInterval(timer);
}

export interface RunTaskParams {
  cwd: string;
  prompt: string;
  executor?: string;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  worktree?: boolean;
  ephemeral?: boolean;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
  waitMs?: number;
  timeoutMs?: number;
  onProgress?: ProgressCallback;
}

export interface ResumeTaskParams {
  prompt: string;
  taskId?: string;
  sessionId?: string;
  cwd?: string;
  executor?: string;
  model?: string;
  effort?: EffortLevel;
  worktree?: boolean;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
  waitMs?: number;
  timeoutMs?: number;
  onProgress?: ProgressCallback;
}

export interface ReviewTaskParams {
  cwd: string;
  executor?: string;
  base?: string;
  commit?: string;
  uncommitted?: boolean;
  title?: string;
  instructions?: string;
  model?: string;
  effort?: EffortLevel;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
  waitMs?: number;
  timeoutMs?: number;
  onProgress?: ProgressCallback;
}

interface ActiveExecution {
  child: ChildProcess;
  cancelled: boolean;
  timedOut: boolean;
  timeoutTimer: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  completion: Promise<TaskRecord>;
}

const SESSION_ISOLATION_ENV_KEYS = [
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "ANTIGRAVITY_HOME",
  "XDG_CONFIG_HOME",
  "HOME",
] as const;

function extractSessionOwner(profile: ExecutorProfileConfig): SessionOwner {
  const env: Record<string, string> = {};
  for (const key of SESSION_ISOLATION_ENV_KEYS) {
    const val = profile.env?.[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  return {
    command: profile.command,
    env,
  };
}

function assertResumeProfileCompatible(
  parentTask: TaskRecord,
  targetName: string,
  targetProfile: ExecutorProfileConfig,
  config: MarshaiConfig
): void {
  if (targetProfile.adapter !== parentTask.adapter) {
    throw new Error(
      `Cannot resume task "${parentTask.taskId}" (adapter "${parentTask.adapter}") using executor "${targetName}" (adapter "${targetProfile.adapter}"). Resume requires the same adapter.`
    );
  }

  const parentProfileFromConfig = config.executors[parentTask.executor];
  const parentOwner: SessionOwner | undefined =
    parentTask.sessionOwner ??
    (parentProfileFromConfig
      ? extractSessionOwner(parentProfileFromConfig)
      : undefined);

  if (!parentOwner) {
    return;
  }

  const targetOwner = extractSessionOwner(targetProfile);
  if (parentOwner.command !== targetOwner.command) {
    throw new Error(
      `Cannot resume task "${parentTask.taskId}" (command "${parentOwner.command}") using executor "${targetName}" (command "${targetOwner.command}").`
    );
  }

  const mismatchedKeys = SESSION_ISOLATION_ENV_KEYS.filter(
    (key) => (parentOwner.env[key] ?? "") !== (targetOwner.env[key] ?? "")
  );
  if (mismatchedKeys.length > 0) {
    throw new Error(
      `Cannot resume task "${parentTask.taskId}" using executor "${targetName}": session-isolation env mismatch (${mismatchedKeys.join(", ")}).`
    );
  }
}

function assertValidCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Working directory does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${resolved}`);
  }
  return resolved;
}

function parseOutputFile(outputPath: string): ParsedFinalOutput {
  if (!fs.existsSync(outputPath)) {
    return {};
  }
  const raw = fs.readFileSync(outputPath, "utf8").trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isStructuredTaskResult(parsed)) {
      return { result: parsed, rawLastMessage: raw };
    }
  } catch {
    // Fall back to returning the plain text message.
  }
  return { rawLastMessage: raw };
}

function waitWithRace(
  completion: Promise<TaskRecord>,
  waitMs: number,
  getCurrent: () => TaskRecord
): Promise<TaskRecord> {
  if (waitMs <= 0) {
    return Promise.resolve(getCurrent());
  }
  return new Promise<TaskRecord>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(getCurrent());
    }, waitMs);

    completion.then(
      (finalRecord) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(finalRecord);
      },
      () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(getCurrent());
      }
    );
  });
}

/** Spawns, tracks, persists, and supervises executor CLI invocations. */
export class TaskRunner {
  private readonly marshaiHome?: string;
  private readonly configPath?: string;
  private readonly spawnFn: SpawnFn;
  private readonly getAdapterFn: typeof getAdapter;
  private readonly envOverride?: NodeJS.ProcessEnv;
  private readonly progressIntervalMs: number;
  private readonly active = new Map<string, ActiveExecution>();

  constructor(options: RunnerOptions = {}) {
    this.marshaiHome = options.marshaiHome;
    this.configPath = options.configPath;
    this.spawnFn = options.spawnFn ?? spawn;
    this.getAdapterFn = options.getAdapterFn ?? getAdapter;
    this.envOverride = options.env;
    this.progressIntervalMs = options.progressIntervalMs ?? 5000;
  }

  private currentEnv(): NodeJS.ProcessEnv {
    return this.envOverride ?? process.env;
  }

  getSessionContext(): MarshaiSessionContext {
    return getSessionContext(this.currentEnv());
  }

  private home(): string {
    return this.marshaiHome ?? getMarshaiHome();
  }

  private loadCfg(): MarshaiConfig {
    return this.configPath ? loadConfig(this.configPath) : loadConfig();
  }

  async run(params: RunTaskParams): Promise<TaskRecord> {
    const session = assertDelegationAllowed(this.currentEnv());
    const nextDepth = session.depth + 1;
    const cfg = this.loadCfg();
    const cwd = assertValidCwd(params.cwd);
    const { name: executorName, profile } = resolveExecutorProfile(
      cfg,
      params.executor
    );
    const adapter = this.getAdapterFn(profile.adapter);
    const useOutputSchema =
      params.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema
      ? ensureRuntimeSchemaFile(this.home())
      : undefined;
    const taskId = createTaskId();
    const paths = {
      ...createTaskDir(taskId, this.home()),
      schemaPath,
    };
    const spec = adapter.buildRunSpec(
      {
        cwd,
        prompt: wrapExecutorPrompt(params.prompt, {
          taskId,
          executor: executorName,
          depth: nextDepth,
        }),
        model: params.model,
        effort: params.effort,
        sandbox: params.sandbox,
        worktree: params.worktree,
        ephemeral: params.ephemeral,
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema: params.useOutputSchema,
      },
      profile,
      paths
    );

    return this.executeSpec({
      taskId,
      kind: "run",
      executor: executorName,
      adapter,
      profile,
      model: params.model ?? profile.model,
      effort: params.effort ?? profile.effort,
      sessionOwner: extractSessionOwner(profile),
      cwd,
      worktree: params.worktree,
      depth: nextDepth,
      spec,
      logPath: paths.logPath,
      outputPath: paths.outputPath,
      waitMs: params.waitMs ?? cfg.defaultWaitMs,
      timeoutMs: params.timeoutMs ?? cfg.defaultTimeoutMs,
      onProgress: params.onProgress,
    });
  }

  async resume(params: ResumeTaskParams): Promise<TaskRecord> {
    const session = assertDelegationAllowed(this.currentEnv());
    const nextDepth = session.depth + 1;
    const cfg = this.loadCfg();
    const home = this.home();

    let parentTask: TaskRecord | null = null;
    if (params.taskId) {
      parentTask = loadTask(params.taskId, home);
      if (!parentTask) {
        throw new Error(`Task not found: ${params.taskId}`);
      }
    }

    const sessionId = params.sessionId ?? parentTask?.sessionId;
    if (!sessionId) {
      throw new Error(
        params.taskId
          ? `Task "${params.taskId}" does not have a recorded sessionId to resume.`
          : "Either task_id or session_id must be provided to resume."
      );
    }

    const rawCwd = params.cwd ?? parentTask?.cwd;
    if (!rawCwd) {
      throw new Error("cwd is required when resuming by session_id.");
    }
    const cwd = assertValidCwd(rawCwd);

    const { name: executorName, profile } = resolveExecutorProfile(
      cfg,
      params.executor ?? parentTask?.executor
    );
    if (parentTask) {
      assertResumeProfileCompatible(parentTask, executorName, profile, cfg);
    }

    const adapter = this.getAdapterFn(profile.adapter);
    const useOutputSchema =
      params.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema
      ? ensureRuntimeSchemaFile(home)
      : undefined;
    const taskId = createTaskId();
    const paths = {
      ...createTaskDir(taskId, home),
      schemaPath,
    };
    const spec = adapter.buildResumeSpec(
      {
        cwd,
        sessionId,
        prompt: wrapExecutorPrompt(params.prompt, {
          taskId,
          executor: executorName,
          depth: nextDepth,
        }),
        model: params.model,
        effort: params.effort,
        worktree: params.worktree,
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema: params.useOutputSchema,
      },
      profile,
      paths
    );

    const expectedWorktreePath =
      parentTask &&
      parentTask.worktreePath &&
      parentTask.worktreePathVerified === true &&
      parentTask.sessionId === sessionId
        ? parentTask.worktreePath
        : undefined;

    return this.executeSpec({
      taskId,
      kind: "resume",
      executor: executorName,
      adapter,
      profile,
      model: params.model ?? profile.model,
      effort: params.effort ?? profile.effort,
      sessionOwner: extractSessionOwner(profile),
      cwd,
      parentTaskId: parentTask?.taskId,
      initialSessionId: sessionId,
      expectedWorktreePath,
      worktree: params.worktree,
      depth: nextDepth,
      spec,
      logPath: paths.logPath,
      outputPath: paths.outputPath,
      waitMs: params.waitMs ?? cfg.defaultWaitMs,
      timeoutMs: params.timeoutMs ?? cfg.defaultTimeoutMs,
      onProgress: params.onProgress,
    });
  }

  async review(params: ReviewTaskParams): Promise<TaskRecord> {
    const session = assertDelegationAllowed(this.currentEnv());
    const nextDepth = session.depth + 1;
    const cfg = this.loadCfg();
    const cwd = assertValidCwd(params.cwd);
    const { name: executorName, profile } = resolveExecutorProfile(
      cfg,
      params.executor
    );
    const adapter = this.getAdapterFn(profile.adapter);
    const useOutputSchema =
      params.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema
      ? ensureRuntimeSchemaFile(this.home())
      : undefined;
    const taskId = createTaskId();
    const paths = {
      ...createTaskDir(taskId, this.home()),
      schemaPath,
    };
    const spec = adapter.buildReviewSpec(
      {
        cwd,
        base: params.base,
        commit: params.commit,
        uncommitted: params.uncommitted,
        title: params.title,
        instructions: params.instructions
          ? wrapExecutorPrompt(params.instructions, {
              taskId,
              executor: executorName,
              depth: nextDepth,
            })
          : undefined,
        model: params.model,
        effort: params.effort,
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema: params.useOutputSchema,
      },
      profile,
      paths
    );

    return this.executeSpec({
      taskId,
      kind: "review",
      executor: executorName,
      adapter,
      profile,
      model: params.model ?? profile.model,
      effort: params.effort ?? profile.effort,
      sessionOwner: extractSessionOwner(profile),
      cwd,
      depth: nextDepth,
      spec,
      logPath: paths.logPath,
      outputPath: paths.outputPath,
      waitMs: params.waitMs ?? cfg.defaultWaitMs,
      timeoutMs: params.timeoutMs ?? cfg.defaultTimeoutMs,
      onProgress: params.onProgress,
    });
  }

  async waitForTask(
    taskId: string,
    waitMs: number,
    onProgress?: ProgressCallback
  ): Promise<{ task: TaskRecord; isActive: boolean }> {
    const home = this.home();
    const activeEntry = this.active.get(taskId);
    if (activeEntry) {
      const current = loadTask(taskId, home);
      if (waitMs <= 0) {
        if (!current) {
          throw new Error(`Task not found: ${taskId}`);
        }
        return { task: current, isActive: true };
      }
      const startedAtMs = current ? Date.parse(current.createdAt) || Date.now() : Date.now();
      const stopHeartbeat = startProgressHeartbeat(
        taskId,
        current?.executor ?? "executor",
        startedAtMs,
        this.progressIntervalMs,
        onProgress
      );
      try {
        const task = await waitWithRace(
          activeEntry.completion,
          waitMs,
          () => loadTask(taskId, home) as TaskRecord
        );
        return { task, isActive: this.active.has(taskId) };
      } finally {
        stopHeartbeat();
      }
    }

    const existing = loadTask(taskId, home);
    if (!existing) {
      throw new Error(`Task not found: ${taskId}`);
    }
    if (isTerminalStatus(existing.status) || waitMs <= 0) {
      return { task: existing, isActive: false };
    }

    const startedAtMs = Date.parse(existing.createdAt) || Date.now();
    const stopHeartbeat = startProgressHeartbeat(
      taskId,
      existing.executor,
      startedAtMs,
      this.progressIntervalMs,
      onProgress
    );
    try {
      await waitForTasks({
        taskIds: [taskId],
        mode: "all",
        timeoutMs: waitMs,
        marshaiHome: home,
        tailLines: 0,
      });
    } finally {
      stopHeartbeat();
    }
    return { task: loadTask(taskId, home) ?? existing, isActive: false };
  }

  getStatus(
    taskId?: string,
    tailLines = 40,
    limit = 20
  ):
    | { task: TaskRecord; logTail: string; isActive: boolean }
    | { tasks: TaskRecord[]; corrupt: CorruptTaskEntry[] } {
    const home = this.home();
    if (!taskId) {
      return listTasksDetailed(limit, home);
    }
    const task = loadTask(taskId, home);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    return {
      task,
      logTail: readLogTail(task.logPath, tailLines),
      isActive: this.active.has(taskId),
    };
  }

  async cancel(taskId: string): Promise<{
    task: TaskRecord;
    signalSent: boolean;
    message: string;
  }> {
    const home = this.home();
    const entry = this.active.get(taskId);
    if (!entry) {
      const existing = loadTask(taskId, home);
      if (!existing) {
        throw new Error(`Task not found: ${taskId}`);
      }
      return {
        task: existing,
        signalSent: false,
        message: `Task "${taskId}" is not running (status: ${existing.status}).`,
      };
    }

    entry.cancelled = true;
    entry.child.kill("SIGTERM");
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        if (this.active.has(taskId)) {
          entry.child.kill("SIGKILL");
        }
      }, 5000);
      entry.killTimer.unref();
    }

    const finalRecord = await waitWithRace(
      entry.completion,
      2000,
      () => loadTask(taskId, home) as TaskRecord
    );

    return {
      task: finalRecord,
      signalSent: true,
      message: `Cancellation requested for task "${taskId}".`,
    };
  }

  async shutdownAll(): Promise<void> {
    const ids = [...this.active.keys()];
    await Promise.all(ids.map((id) => this.cancel(id).catch(() => undefined)));
  }

  private async executeSpec(input: {
    taskId: string;
    kind: TaskKind;
    executor: string;
    adapter: ExecutorAdapter;
    profile: ExecutorProfileConfig;
    model?: string;
    effort?: EffortLevel;
    sessionOwner: SessionOwner;
    cwd: string;
    parentTaskId?: string;
    initialSessionId?: string;
    expectedWorktreePath?: string | null;
    worktree?: boolean;
    depth: number;
    spec: SpawnSpec;
    logPath: string;
    outputPath: string;
    waitMs: number;
    timeoutMs: number;
    onProgress?: ProgressCallback;
  }): Promise<TaskRecord> {
    const home = this.home();
    const startedAtMs = Date.now();
    const nowIso = new Date(startedAtMs).toISOString();

    let record: TaskRecord = {
      taskId: input.taskId,
      kind: input.kind,
      executor: input.executor,
      adapter: input.adapter.kind,
      model: input.model,
      effort: input.effort,
      cwd: input.cwd,
      status: "running",
      createdAt: nowIso,
      updatedAt: nowIso,
      sessionId: input.initialSessionId,
      sessionOwner: input.sessionOwner,
      parentTaskId: input.parentTaskId,
      worktree: input.worktree,
      worktreePath: input.worktree ? undefined : null,
      logPath: input.logPath,
      outputPath: input.outputPath,
    };
    saveTask(record, home);

    const normalizeCompareWorktree = (p: string): string => {
      const root = resolveGitWorktreeRoot(p);
      return fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
    };

    const adapterResumeResolution =
      input.kind === "resume" && input.worktree
        ? input.adapter.resolveWorktreePath?.({
            cwd: input.cwd,
            sessionId: input.initialSessionId,
            profile: input.profile,
          })
        : undefined;

    const adapterResumeWorktree =
      typeof adapterResumeResolution === "string"
        ? adapterResumeResolution
        : undefined;

    const preResolvedResumeWorktree =
      input.kind === "resume" && input.worktree
        ? adapterResumeResolution === null
          ? undefined
          : input.expectedWorktreePath &&
              adapterResumeWorktree &&
              normalizeCompareWorktree(input.expectedWorktreePath) !==
                normalizeCompareWorktree(adapterResumeWorktree)
            ? undefined
            : input.expectedWorktreePath ?? adapterResumeWorktree ?? undefined
        : undefined;

    const capturedResumeWorktreeBaseline = Boolean(
      input.kind === "resume" &&
        input.worktree &&
        preResolvedResumeWorktree &&
        fs.existsSync(preResolvedResumeWorktree)
    );

    const baselineEnv = this.currentEnv();
    let gateBaseline: ReturnType<typeof captureGateBaseline> & {
      baselineCallerInGitRepo?: boolean;
      baselineCallerRepoRoot?: string;
    };
    if (capturedResumeWorktreeBaseline && preResolvedResumeWorktree) {
      const wtBase = captureGateBaseline(
        preResolvedResumeWorktree,
        { marshaiHome: home, env: baselineEnv },
        { isolatedWorktree: false }
      );
      const callerBase = captureGateBaseline(
        input.cwd,
        { marshaiHome: home, env: baselineEnv },
        { isolatedWorktree: true }
      );
      const mergedLoadErrors = [
        ...new Set([
          ...(wtBase.baselineLoadErrors ?? []),
          ...(callerBase.baselineLoadErrors ?? []),
        ]),
      ];
      gateBaseline = {
        ...wtBase,
        baselineCallerInGitRepo: callerBase.baselineInGitRepo,
        ...(callerBase.baselineRepoRoot !== undefined
          ? { baselineCallerRepoRoot: callerBase.baselineRepoRoot }
          : {}),
        ...(callerBase.baselineWorktreePaths !== undefined
          ? { baselineWorktreePaths: callerBase.baselineWorktreePaths }
          : {}),
        ...(callerBase.baselineWorktreeHeads !== undefined
          ? { baselineWorktreeHeads: callerBase.baselineWorktreeHeads }
          : {}),
        ...(wtBase.baselineUserPolicyRelPath === undefined &&
        callerBase.baselineUserPolicyRelPath !== undefined
          ? {
              baselineUserPolicyRelPath: callerBase.baselineUserPolicyRelPath,
              baselineCommittedUserPolicy:
                callerBase.baselineCommittedUserPolicy,
            }
          : {}),
        ...(mergedLoadErrors.length > 0
          ? { baselineLoadErrors: mergedLoadErrors }
          : {}),
      };
    } else {
      gateBaseline = captureGateBaseline(
        input.cwd,
        { marshaiHome: home, env: baselineEnv },
        { isolatedWorktree: Boolean(input.worktree) }
      );
    }

    const logStream = fs.createWriteStream(input.logPath, { flags: "a" });
    const childEnv: NodeJS.ProcessEnv = {
      ...input.spec.env,
      [MARSHAI_ROLE_ENV]: "executor",
      [MARSHAI_TASK_ID_ENV]: input.taskId,
      [MARSHAI_DEPTH_ENV]: String(input.depth),
    };
    const child = this.spawnFn(input.spec.command, input.spec.args, {
      cwd: input.spec.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let fullStdout = "";
    let fullStderr = "";
    let lastStderrLine = "";

    const appendCaptured = (current: string, chunkText: string): string => {
      if (current.length >= MAX_CAPTURE_BYTES) {
        return current;
      }
      const remaining = MAX_CAPTURE_BYTES - current.length;
      return current + chunkText.slice(0, remaining);
    };

    const applyParsedEvent = (parsed: {
      sessionId?: string;
      tokensUsed?: number;
      worktreePath?: string;
    }) => {
      let dirty = false;
      if (parsed.sessionId && parsed.sessionId !== record.sessionId) {
        record.sessionId = parsed.sessionId;
        dirty = true;
      }
      if (parsed.tokensUsed !== undefined) {
        record.tokensUsed = parsed.tokensUsed;
        dirty = true;
      }
      if (
        input.worktree &&
        parsed.worktreePath &&
        parsed.worktreePath !== record.worktreePath
      ) {
        record.worktreePath = parsed.worktreePath;
        dirty = true;
      }
      if (dirty) {
        record.updatedAt = new Date().toISOString();
        saveTask(record, home);
      }
    };

    const handleStdoutLine = (line: string) => {
      if (!input.adapter.parseStdoutLine) {
        return;
      }
      applyParsedEvent(input.adapter.parseStdoutLine(line));
    };

    const handleStderrLine = (line: string) => {
      if (!input.adapter.parseStderrLine) {
        return;
      }
      applyParsedEvent(input.adapter.parseStderrLine(line));
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      logStream.write(text);
      fullStdout = appendCaptured(fullStdout, text);
      stdoutBuffer += text;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        handleStdoutLine(line);
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      logStream.write(text);
      fullStderr = appendCaptured(fullStderr, text);
      stderrBuffer += text;
      const errLines = stderrBuffer.split(/\r?\n/);
      stderrBuffer = errLines.pop() ?? "";
      for (const line of errLines) {
        handleStderrLine(line);
      }
      const trimmed = text.trim();
      if (trimmed) {
        const lines = trimmed.split(/\r?\n/);
        lastStderrLine = lines.at(-1) ?? lastStderrLine;
      }
    });

    if (input.spec.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });
      child.stdin.end(input.spec.stdin);
    } else {
      child.stdin?.end();
    }

    let execution!: ActiveExecution;

    const completion = new Promise<TaskRecord>((resolve) => {
      let finalized = false;

      const finalize = (exitCode: number | null, spawnError?: Error) => {
        if (finalized) {
          return;
        }
        finalized = true;

        clearTimeout(execution.timeoutTimer);
        if (execution.killTimer) {
          clearTimeout(execution.killTimer);
        }
        this.active.delete(input.taskId);

        if (stdoutBuffer.trim()) {
          handleStdoutLine(stdoutBuffer);
          stdoutBuffer = "";
        }
        if (stderrBuffer.trim()) {
          handleStderrLine(stderrBuffer);
          stderrBuffer = "";
        }

        const completedAtMs = Date.now();
        const completedIso = new Date(completedAtMs).toISOString();
        const parsedFinal = input.adapter.parseFinalOutput
          ? input.adapter.parseFinalOutput({
              stdout: fullStdout,
              stderr: fullStderr,
              outputPath: input.outputPath,
            })
          : parseOutputFile(input.outputPath);

        if (parsedFinal.sessionId && !record.sessionId) {
          record.sessionId = parsedFinal.sessionId;
        }
        if (parsedFinal.tokensUsed !== undefined) {
          record.tokensUsed = parsedFinal.tokensUsed;
        }
        const sessionResolvedWorktree =
          input.worktree && input.adapter.resolveWorktreePath
            ? input.adapter.resolveWorktreePath({
                cwd: input.cwd,
                sessionId: record.sessionId,
                profile: input.profile,
              })
            : undefined;
        if (input.worktree && parsedFinal.worktreePath && !record.worktreePath) {
          record.worktreePath = parsedFinal.worktreePath;
        }
        if (
          input.worktree &&
          !record.worktreePath &&
          typeof sessionResolvedWorktree === "string"
        ) {
          record.worktreePath = sessionResolvedWorktree;
        }
        let sessionWorktreePath: string | null | undefined;
        if (!input.worktree) {
          sessionWorktreePath = undefined;
        } else if (input.kind === "resume") {
          if (!capturedResumeWorktreeBaseline) {
            sessionWorktreePath =
              sessionResolvedWorktree === null || gateBaseline.baselineInGitRepo
                ? null
                : undefined;
          } else if (
            sessionResolvedWorktree === null ||
            (typeof sessionResolvedWorktree === "string" &&
              normalizeCompareWorktree(sessionResolvedWorktree) !==
                normalizeCompareWorktree(preResolvedResumeWorktree!))
          ) {
            sessionWorktreePath = null;
          } else {
            sessionWorktreePath = preResolvedResumeWorktree;
          }
        } else {
          sessionWorktreePath = sessionResolvedWorktree;
        }

        let status: TaskRecord["status"];
        let errorMsg: string | undefined;

        if (spawnError) {
          status = "failed";
          errorMsg = spawnError.message;
        } else if (execution.cancelled) {
          status = "cancelled";
          errorMsg = "Task cancelled by caller.";
        } else if (execution.timedOut) {
          status = "timed_out";
          errorMsg = `Task exceeded timeout of ${input.timeoutMs}ms.`;
        } else if (exitCode === 0) {
          status = "completed";
        } else {
          status = "failed";
          errorMsg =
            parsedFinal.error ||
            lastStderrLine ||
            `Executor exited with code ${exitCode ?? "null"}.`;
        }

        record = {
          ...record,
          status,
          updatedAt: completedIso,
          completedAt: completedIso,
          durationMs: completedAtMs - startedAtMs,
          exitCode,
          worktreePath: record.worktreePath ?? null,
          result: parsedFinal.result,
          rawLastMessage: parsedFinal.rawLastMessage,
          error: errorMsg,
        };

        if (input.kind === "run" || input.kind === "resume") {
          try {
            const gateOutcome = evaluateReviewGate({
              record,
              repoDir: record.worktreePath ?? input.cwd,
              policyOptions: {
                marshaiHome: home,
                env: this.currentEnv(),
                ...gateBaseline,
                ...(sessionWorktreePath !== undefined
                  ? { sessionWorktreePath }
                  : {}),
              },
            });
            record.reviewGate = gateOutcome.reviewGate;
            record.gateWeakening = gateOutcome.gateWeakening;
            record.worktreePathVerified = Boolean(
              input.worktree &&
                record.worktreePath &&
                gateOutcome.reviewGate.policy_source !==
                  "error:worktree_unavailable"
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const reason = `gate_evaluation_error: ${msg}`;
            record.worktreePathVerified = false;
            record.reviewGate = {
              required: true,
              human_approval_required: true,
              policy_source: "error:gate_evaluation_failed",
              reasons: [reason],
              recommended_action:
                "STOP: Gate evaluation failed unexpectedly. Escalate to human for explicit approval before finalizing.",
            };
            record.gateWeakening = {
              detected: false,
              human_approval_required: true,
              violations: [reason],
            };
          }
        }

        saveTask(record, home);

        logStream.end(() => {
          resolve(record);
        });
      };

      child.on("error", (err) => {
        logStream.write(`\n[marshai] spawn error: ${err.message}\n`);
        finalize(null, err);
      });

      child.on("close", (code) => {
        finalize(code);
      });
    });

    const timeoutTimer = setTimeout(() => {
      execution.timedOut = true;
      child.kill("SIGTERM");
      execution.killTimer = setTimeout(() => {
        if (this.active.has(input.taskId)) {
          child.kill("SIGKILL");
        }
      }, 5000);
      execution.killTimer.unref();
    }, input.timeoutMs);
    timeoutTimer.unref();

    execution = {
      child,
      cancelled: false,
      timedOut: false,
      timeoutTimer,
      completion,
    };
    this.active.set(input.taskId, execution);

    const stopHeartbeat =
      input.waitMs > 0
        ? startProgressHeartbeat(
            input.taskId,
            input.executor,
            startedAtMs,
            this.progressIntervalMs,
            input.onProgress
          )
        : () => undefined;

    try {
      return await waitWithRace(completion, input.waitMs, () => record);
    } finally {
      stopHeartbeat();
    }
  }
}
