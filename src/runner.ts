import { preflight } from "exogent/adapters";
import { classifyCliError } from "exogent/core";
import { spawnProcessGroup, stopProcessGroup } from "exogent/process";
import type { SessionTransport } from "exogent/session";
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { readSessionTurn, SessionAdapter, type SessionHooks } from "./adapters/acp.js";
import { accountScope, checkIsolatedLaunch } from "./isolation.js";
import { getAdapter, isAdapterOverridden } from "./adapters/index.js";
import {
  extractExplicitEnvelopeError,
  parseJsonRecord,
  parseOutputFile,
  readErrorString,
} from "./adapters/parse.js";
import { getMarshaiHome, loadConfig, resolveExecutorProfile } from "./config.js";
import { requestCancellation, startSupervisor, type WorkerRequest } from "./detached.js";
import {
  captureCurrentProcessIdentity,
  captureProcessStartTime,
  clearDeadObservedMarker,
  DEFAULT_DEAD_TASK_GRACE_MS,
  inspectRecordedProcess,
  inspectTaskOwner,
  inspectTaskProcessState,
  isLiveProcess,
  isValidPid,
  reconcileStaleRunningTask,
  TaskStateLockContentionError,
  withTaskStateLock,
  type DeadProcessReason,
  type ProcessProbeFn,
  type RecordedProcessStatus,
} from "./liveness.js";
import { ensureRuntimeSchemaFile } from "./schema.js";
import { getHumanTakeover } from "./takeover-store.js";
import {
  buildSteerPrompt, detectGitIndexLock, hasEphemeralFlag, loadSteerOptions, saveSteerOptions, summarizeSteerDiff,
} from "./steer.js";
import { assertSafeTaskId, resolveSafeTaskFile } from "./ui/safe-fs.js";
import { createTaskDir, createTaskId, derivePromptPreview, discardUnstartedTask, getTaskPaths, listTasksDetailed, loadTask, readLogTail, saveTask, saveTaskPrompt, type CorruptTaskEntry } from "./store.js";
import { isTerminalStatus, waitForTasks } from "./wait.js";
import { MAX_TIMER_MS, scheduleTimeout } from "./timers.js";
import {
  assertSafeWorktreesRoot, captureExecutionBaseline, createLeasedWorktree, finalizeExecutionSnapshot,
  GIT_LOCATION_ENV_KEYS, resolveRepoRoot, stripGitLocationEnv, validateManagedWorktree, worktreeGit,
} from "./worktree.js";
import {
  acquireSteerLock, acquireWorktreeLease, activeWorktreeLease, inspectWorktreeLease,
  WorktreeLeaseConflictError, type WorktreeLease,
} from "./worktree-lease.js";
import { slotEnvironment, warmUpWorktree } from "./worktree-setup.js";
import { managedWorktreeForCwd } from "./worktree-paths.js";
import type {
  EffortLevel, ExecutorAdapter, ExecutorProfileConfig, MarshaiConfig, ParsedFinalOutput, SandboxMode,
  SessionOwner, SpawnFn, SpawnSpec, TaskKind, TaskPaths, TaskRecord,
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
  supervision?: "dispatch" | "worker";
  marshaiHome?: string;
  configPath?: string;
  spawnFn?: SpawnFn;
  sessionHooks?: SessionHooks;
  getAdapterFn?: typeof getAdapter;
  env?: NodeJS.ProcessEnv;
  progressIntervalMs?: number;
  staleGraceMs?: number;
  crossProcessKillGraceMs?: number;
  probeFn?: ProcessProbeFn;
  signalFn?: (pid: number, signal: NodeJS.Signals) => void;
  onTaskTerminal?: (record: TaskRecord) => void;
}

export const MARSHAI_ROLE_ENV = "MARSHAI_ROLE";
export const MARSHAI_TASK_ID_ENV = "MARSHAI_TASK_ID";
export const MARSHAI_DEPTH_ENV = "MARSHAI_DEPTH";
export const MARSHAI_MAX_DEPTH_ENV = "MARSHAI_MAX_DEPTH";
export const MARSHAI_LEGION_ID_ENV = "MARSHAI_LEGION_ID";
export const MARSHAI_MEMBER_NAME_ENV = "MARSHAI_MEMBER_NAME";

export interface MarshaiSessionContext {
  role: "commander" | "executor";
  depth: number;
  maxDepth: number;
  taskId: string | null;
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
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

  return { role, depth, maxDepth, taskId };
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

export interface ExecutorLegionContext {
  commander?: TaskRecord["commander"];
  legionId: string;
  memberName: string;
  primaryChannel?: string;
  reservationId?: string;
  recoverWorktree?: boolean;
  onSupervisorReady?: (pid: number) => Promise<void>;
  onSupervisorExit?: (taskId: string) => void;
}

export type LegionRunContext = ExecutorLegionContext;

const NO_SHELL_PLAN_ADAPTERS = new Set(["acp", "antigravity", "claude", "cursor", "opencode"]);

/** Prepends an explicit worker-identity header so dispatched sessions recognize they are Executors, not the Commander. */
export function wrapExecutorPrompt(
  prompt: string,
  context: {
    taskId: string;
    executor: string;
    depth: number;
    legion?: ExecutorLegionContext;
    noShellReadOnly?: boolean;
  }
): string {
  const noShellNote = context.noShellReadOnly
    ? " Shell/Bash commands are disabled or restricted in read-only plan mode; use file-read/search tools only."
    : "";
  if (context.legion) {
    const ch = context.legion.primaryChannel ?? "main";
    return `[MarshAI Executor Context: role=executor, task_id=${context.taskId}, executor=${context.executor}, depth=${context.depth}, legion_id=${context.legion.legionId}, member=@${context.legion.memberName}, channel=#${ch}. You are a specialist worker inside a MarshAI Legion. Execute your task directly in cwd. You MAY use marshai_board (read/post) to ask questions, coordinate with @peers, or share [checkpoint]/[done] updates on #${ch}, but do NOT spawn nested tasks via marshai_run, marshai_resume, marshai_review, or marshai_mission.${noShellNote}]\n\n${prompt}`;
  }
  return `[MarshAI Executor Context: role=executor, task_id=${context.taskId}, executor=${context.executor}, depth=${context.depth}. You are an execution worker dispatched by a Commander, not the Commander. Execute this task directly in cwd and do NOT delegate back through marshai_* tools.${noShellNote}]\n\n${prompt}`;
}

function startProgressHeartbeat(
  taskId: string,
  executor: string,
  startedAtMs: number,
  intervalMs: number,
  onProgress?: ProgressCallback
): () => void {
  if (!onProgress) return () => undefined;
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
  const timer = setInterval(() => emit(false), Math.min(MAX_TIMER_MS, Math.max(10, intervalMs)));
  timer.unref();
  return () => clearInterval(timer);
}

interface TaskOwnership {
  commander?: TaskRecord["commander"];
  legionId?: string;
}

export interface RunTaskParams extends TaskOwnership {
  /** Internal reservation for a persisted mission dispatch. */
  taskId?: string;
  /** A supervisor must revalidate the interrupted parent instead of allocating a checkout. */
  steerFromTaskId?: string;
  /** A new Wargame turn in a settled candidate checkout, without replaying the native session. */
  handoffFromTaskId?: string;
  expectedProfileScope?: string;
  resumedTakeoverAt?: string;
  cwd: string;
  prompt: string;
  executor?: string;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  worktree?: boolean;
  worktreeBranch?: string;
  baseRef?: string;
  ephemeral?: boolean;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
  waitMs?: number;
  timeoutMs?: number;
  extraEnv?: Record<string, string>;
  legionContext?: ExecutorLegionContext;
  onProgress?: ProgressCallback;
}

export interface SteerTaskParams {
  taskId: string;
  instruction: string;
  legionContext?: LegionRunContext;
  waitMs?: number;
  timeoutMs?: number;
  onProgress?: ProgressCallback;
}

export type SteerTaskResult = {
  task: TaskRecord;
  git_index_lock_detected: boolean;
  warning?: string;
} & (
  | { mode: "native"; resumed_with_session: false; message?: string }
  | { mode: "interrupt_resume"; resumed_with_session: true; previous_task: TaskRecord }
  | { mode: "interrupt_fallback_run"; resumed_with_session: false; previous_task: TaskRecord; fallback_reason: string }
);

export interface ResumeTaskParams extends TaskOwnership {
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
  extraEnv?: Record<string, string>;
  legionContext?: ExecutorLegionContext;
  onProgress?: ProgressCallback;
}

export interface ReviewTaskParams {
  expectedProfileScope?: string;
  commander?: TaskRecord["commander"];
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

interface ExecutionSpec extends TaskOwnership {
  taskId: string;
  kind: TaskKind;
  executor: string;
  adapter: ExecutorAdapter;
  profile: ExecutorProfileConfig;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  ephemeral?: boolean;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
  prompt?: string;
  sessionOwner: SessionOwner;
  cwd: string;
  parentTaskId?: string;
  initialSessionId?: string;
  baseCommit?: string;
  worktreePath?: string;
  worktree?: boolean;
  depth: number;
  spec: SpawnSpec;
  extraEnv?: Record<string, string>;
  logPath: string;
  outputPath: string;
  waitMs: number;
  timeoutMs: number;
  onProgress?: ProgressCallback;
  onSpawned?: () => void;
  startupSignal?: AbortSignal;
  lease?: WorktreeLease;
  worktreeSetup?: TaskRecord["worktreeSetup"];
}

interface PendingStartup {
  taskId: string;
  controller: AbortController;
  settled: Promise<void>;
}

interface ActiveExecution {
  child: ChildProcess;
  cancelled: boolean;
  timedOut: boolean;
  finalizing: boolean;
  cancelTimeout?: () => void;
  killTimer?: NodeJS.Timeout;
  group?: ReturnType<typeof spawnProcessGroup>;
  stopping?: Promise<void>;
  session?: SessionTransport;
  sessionEnded?: boolean;
  completion: Promise<TaskRecord>;
  completedRecord?: TaskRecord;
  waiters: Set<(record: TaskRecord) => void>;
}

const HEAD_CAPTURE_CHARS = 1024 * 1024;
const TAIL_CAPTURE_CHARS = 1024 * 1024;
const MAX_LINE_BUFFER_CHARS = 256 * 1024;
const MAX_LAST_STDERR_CHARS = 4096;

/** Captures a bounded prefix + bounded rolling tail in O(1) memory and amortized O(1) time. */
export class BoundedStreamCapture {
  private readonly headParts: string[] = [];
  private headLen = 0;
  private tailParts: string[] = [];
  private tailHeadIdx = 0;
  private tailLen = 0;
  private tailStartsMidLine = false;
  truncated = false;

  constructor(
    private readonly headMax = HEAD_CAPTURE_CHARS,
    private readonly tailMax = TAIL_CAPTURE_CHARS
  ) {}

  append(text: string): void {
    if (!text) return;
    let rest = text;
    if (this.headLen < this.headMax) {
      const headRoom = this.headMax - this.headLen;
      if (rest.length <= headRoom) {
        this.headParts.push(rest);
        this.headLen += rest.length;
        return;
      }
      this.headParts.push(rest.slice(0, headRoom));
      this.headLen = this.headMax;
      rest = rest.slice(headRoom);
    }

    if (rest.length >= this.tailMax) {
      if (rest.length > this.tailMax) {
        this.truncated = true;
        this.tailStartsMidLine = rest.charCodeAt(rest.length - this.tailMax - 1) !== 0x0a;
      } else if (this.tailLen > 0) {
        this.truncated = true;
        const prev = this.tailParts[this.tailParts.length - 1]!;
        this.tailStartsMidLine = prev.charCodeAt(prev.length - 1) !== 0x0a;
      }
      this.tailParts = [rest.slice(rest.length - this.tailMax)];
      this.tailHeadIdx = 0;
      this.tailLen = this.tailMax;
      return;
    }

    this.tailParts.push(rest);
    this.tailLen += rest.length;

    if (this.tailLen > this.tailMax) {
      this.truncated = true;
      let overflow = this.tailLen - this.tailMax;
      let lastDroppedCode = -1;
      while (overflow > 0 && this.tailHeadIdx < this.tailParts.length) {
        const front = this.tailParts[this.tailHeadIdx]!;
        if (front.length <= overflow) {
          if (front.length > 0) {
            lastDroppedCode = front.charCodeAt(front.length - 1);
          }
          overflow -= front.length;
          this.tailLen -= front.length;
          this.tailParts[this.tailHeadIdx] = "";
          this.tailHeadIdx += 1;
        } else {
          lastDroppedCode = front.charCodeAt(overflow - 1);
          this.tailParts[this.tailHeadIdx] = front.slice(overflow);
          this.tailLen -= overflow;
          overflow = 0;
        }
      }
      if (lastDroppedCode !== -1) {
        this.tailStartsMidLine = lastDroppedCode !== 0x0a;
      }
      if (this.tailHeadIdx >= 64 && this.tailHeadIdx * 2 >= this.tailParts.length) {
        this.tailParts = this.tailParts.slice(this.tailHeadIdx);
        this.tailHeadIdx = 0;
      }
    }
  }

  toOutput(): { text: string; tail?: string; truncated: boolean } {
    const head = this.headParts.join("");
    const tail = this.tailParts.slice(this.tailHeadIdx).join("");
    if (!this.truncated) {
      return { text: head + tail, truncated: false };
    }
    const lastHeadNl = head.lastIndexOf("\n");
    const cleanHead = lastHeadNl >= 0 ? head.slice(0, lastHeadNl) : head;
    let cleanTail: string;
    if (!this.tailStartsMidLine) {
      // Tail already starts on a clean line boundary; keep its complete first line.
      cleanTail = tail;
    } else {
      const firstTailNl = tail.indexOf("\n");
      // Drop the mid-line leading fragment up through its terminating newline;
      // if no newline exists in tail at all, preserve the raw suffix.
      cleanTail = firstTailNl >= 0 ? tail.slice(firstTailNl + 1) : tail;
    }
    return {
      text: cleanHead && cleanTail ? `${cleanHead}\n${cleanTail}` : cleanHead || cleanTail,
      tail: cleanTail,
      truncated: true,
    };
  }
}

/** Splits streaming text into lines in O(n) time while strictly bounding unfinished newline-free lines. */
class BoundedLineSplitter {
  private parts: string[] = [];
  private bufferedLen = 0;
  private discardingOversized = false;

  constructor(private readonly maxLineChars = MAX_LINE_BUFFER_CHARS) {}

  push(text: string, onLine: (line: string) => void, shouldStop?: () => boolean): void {
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf("\n", pos);
      if (nl === -1) {
        if (!this.discardingOversized) {
          const segment = text.slice(pos);
          if (this.bufferedLen + segment.length <= this.maxLineChars) {
            this.parts.push(segment);
            this.bufferedLen += segment.length;
          } else {
            this.parts = [];
            this.bufferedLen = 0;
            this.discardingOversized = true;
          }
        }
        return;
      }

      if (this.discardingOversized) {
        this.discardingOversized = false;
        this.parts = [];
        this.bufferedLen = 0;
        pos = nl + 1;
        continue;
      }

      const segment = text.slice(pos, nl);
      if (this.bufferedLen + segment.length <= this.maxLineChars) {
        const rawLine = this.parts.length === 0 ? segment : this.parts.join("") + segment;
        this.parts = [];
        this.bufferedLen = 0;
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        onLine(line);
        if (shouldStop?.()) return;
      } else {
        this.parts = [];
        this.bufferedLen = 0;
      }
      pos = nl + 1;
    }
  }

  flush(onLine: (line: string) => void): void {
    if (!this.discardingOversized && this.bufferedLen > 0) {
      const rawLine = this.parts.join("");
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      this.parts = [];
      this.bufferedLen = 0;
      if (line.trim()) onLine(line);
      return;
    }
    this.parts = [];
    this.bufferedLen = 0;
    this.discardingOversized = false;
  }
}

function extractLastNonEmptyLine(text: string): string | undefined {
  let end = text.length;
  while (end > 0) {
    const ch = text.charCodeAt(end - 1);
    if (ch === 0x0a || ch === 0x0d || ch === 0x20 || ch === 0x09) {
      end -= 1;
    } else {
      break;
    }
  }
  if (end === 0) return undefined;
  const prevNl = text.lastIndexOf("\n", end - 1);
  const start = Math.max(prevNl + 1, end - MAX_LAST_STDERR_CHARS);
  const line = text.slice(start, end).trim();
  return line || undefined;
}

interface StreamErrorState {
  fatalError?: string;
  softError?: string;
  sawTurnCompleted: boolean;
}

const STREAM_ERROR_HINT_RE =
  /"(?:error|turn\.failed|turn\.completed|turn\.started|is_error|subtype|result|denied_actions|permission_denials|status)"/;

function updateStreamErrorState(
  state: StreamErrorState,
  line: string,
  adapterKind: TaskRecord["adapter"]
): void {
  if (
    adapterKind !== "codex" &&
    adapterKind !== "cursor" &&
    adapterKind !== "opencode" &&
    adapterKind !== "custom"
  ) {
    return;
  }
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !STREAM_ERROR_HINT_RE.test(trimmed)) {
    return;
  }
  const obj = parseJsonRecord(trimmed);
  if (!obj) return;
  const type = typeof obj.type === "string" ? obj.type : undefined;

  if (adapterKind === "codex") {
    if (type === "turn.started") {
      state.sawTurnCompleted = false;
      state.fatalError = undefined;
      state.softError = undefined;
    } else if (type === "turn.completed") {
      state.sawTurnCompleted = true;
      state.fatalError = undefined;
      state.softError = undefined;
    } else if (type === "turn.failed") {
      state.fatalError =
        readErrorString(obj.error) ?? readErrorString(obj.message) ?? "Codex turn failed.";
    } else if (type === "error") {
      state.softError =
        readErrorString(obj.error) ?? readErrorString(obj.message) ?? "Codex stream error.";
    }
    return;
  }

  if (adapterKind === "opencode") {
    if (type === "error") {
      state.fatalError =
        readErrorString(obj.error) ?? readErrorString(obj.message) ?? "OpenCode execution error";
    }
    return;
  }

  if (type === "turn.started") {
    state.sawTurnCompleted = false;
  } else if (adapterKind === "custom" && type === "turn.completed") {
    state.sawTurnCompleted = true;
    state.fatalError = undefined;
  } else if (type === "result") {
    const fallbackText =
      typeof obj.result === "string" && obj.result.trim() ? obj.result.trim() : undefined;
    const envErr = extractExplicitEnvelopeError(obj, fallbackText);
    if (envErr) {
      state.fatalError = envErr;
      state.sawTurnCompleted = false;
    } else {
      state.fatalError = undefined;
      state.sawTurnCompleted = true;
    }
  } else if (
    type === "tool_call" ||
    type === "tool_result" ||
    type === "tool_use" ||
    type === "item.started" ||
    type === "item.updated" ||
    type === "item.completed" ||
    type === "user" ||
    type === "system"
  ) {
    return;
  } else if (type === "error" || type === "turn.failed") {
    const fallbackText =
      typeof obj.result === "string" && obj.result.trim() ? obj.result.trim() : undefined;
    state.fatalError = extractExplicitEnvelopeError(obj, fallbackText);
    state.sawTurnCompleted = false;
  }
}

function hasNonEmptyOutputFile(filePath: string): boolean {
  if (!filePath) return false;
  let fd: number | undefined;
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) return false;
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size <= 0) {
      return false;
    }
    const buf = Buffer.allocUnsafe(Math.min(opened.size, 4096));
    let offset = 0;
    while (offset < opened.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, opened.size - offset), offset);
      if (n <= 0) break;
      if (buf.subarray(0, n).toString("utf8").trim().length > 0) return true;
      offset += n;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

const SESSION_ISOLATION_ENV_KEYS = [
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "ANTIGRAVITY_HOME",
  "XDG_CONFIG_HOME",
  "HOME",
] as const;

function allocateRunWorktree(params: RunTaskParams, cwd: string, taskId: string, home: string) {
  const branchName = params.worktreeBranch;
  const headCommit = params.baseRef;
  if (params.taskId && params.legionContext?.recoverWorktree && headCommit) {
    const target = path.resolve(assertSafeWorktreesRoot(home).root, taskId);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      const lease = acquireWorktreeLease({ worktreePath: target, role: "agent", marshaiHome: home });
      try {
        const { worktreePath } = lease;
        const repoRoot = resolveRepoRoot(cwd);
        const ref = branchName ? `refs/heads/${branchName}` : "HEAD";
        if (validateManagedWorktree(worktreePath, cwd, home) !== worktreePath ||
            worktreeGit(worktreePath, ["rev-parse", "--verify", "HEAD"]) !== headCommit ||
            worktreeGit(worktreePath, ["rev-parse", "--symbolic-full-name", "HEAD"]) !== ref ||
            worktreeGit(worktreePath, ["status", "--porcelain"])) {
          throw new Error(`Cannot verify reserved worktree for "${taskId}".`);
        }
        // This attempt did not create the checkout or branch. Never remove either on a startup error.
        return {
          checkout: { worktreePath, headCommit, createdBranch: undefined }, lease, rollback: undefined,
          warmUp: (env: NodeJS.ProcessEnv, signal?: AbortSignal) =>
            warmUpWorktree(repoRoot, lease, home, taskId, env, signal),
        };
      } catch (err) {
        lease.release();
        throw err;
      }
    }
  }
  return createLeasedWorktree(cwd, taskId, home, { branchName, baseRef: headCommit });
}

function assertWorktreeProfile(profile: ExecutorProfileConfig): void {
  const conflicts = GIT_LOCATION_ENV_KEYS.filter(key => profile.env?.[key] !== undefined);
  if (conflicts.length) throw new Error(`Managed worktree conflicts with profile env: ${conflicts.join(", ")}.`);
}

export function continuationWorktree(task: TaskRecord, home: string, sessionId?: string): string | undefined {
  if (!task.worktree) return undefined;
  if (!task.worktreePath || task.worktreePathVerified === false) {
    throw new Error(`Task "${task.taskId}" has no verified worktree path to resume.`);
  }
  if (sessionId !== undefined && sessionId !== task.sessionId) {
    throw new Error(`Session ID does not match the worktree task "${task.taskId}".`);
  }
  const validated = validateManagedWorktree(task.worktreePath, task.cwd, home);
  if (validated !== task.worktreePath || validated !== fs.realpathSync.native(task.worktreePath)) {
    throw new Error(`Cannot resume task "${task.taskId}": invalid worktree "${task.worktreePath}".`);
  }
  return validated;
}

function assertNoHumanTakeover(worktreePath: string | undefined, cwd: string, home: string): void {
  const managed = worktreePath ?? (fs.existsSync(cwd) && managedWorktreeForCwd(cwd, home));
  if (managed && inspectWorktreeLease(managed, home).persistent) {
    throw new WorktreeLeaseConflictError("human");
  }
}

function extractSessionOwner(profile: ExecutorProfileConfig): SessionOwner {
  const env: Record<string, string> = {};
  for (const key of profile.trustProfile === "isolated-app" ? [] : SESSION_ISOLATION_ENV_KEYS) {
    const val = profile.env?.[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  return {
    command: profile.command, env, accountScope: accountScope(profile),
    ...(profile.adapter === "acp" || profile.executionMode === "session" ? { executionMode: "session" } : {}),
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

  const targetOwner = extractSessionOwner(targetProfile);
  const scope = targetOwner.accountScope;
  if ((scope || parentTask.sessionOwner?.accountScope) &&
      (targetName !== parentTask.executor || scope !== parentTask.sessionOwner?.accountScope ||
       (scope && parentTask.sessionOwner?.executionMode && !parentTask.sessionOwner.binding))) {
    throw new Error("Cannot resume across an isolated account, transport, MCP scope or unbound session. Start a fresh task.");
  }
  const parentProfileFromConfig = config.executors[parentTask.executor];
  const parentOwner: SessionOwner | undefined =
    parentTask.sessionOwner ??
    (parentProfileFromConfig
      ? extractSessionOwner(parentProfileFromConfig)
      : undefined);

  if (!parentOwner) return;

  if (parentOwner.executionMode !== targetOwner.executionMode) {
    throw new Error("Cannot resume a task with a different session transport.");
  }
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
  if (!fs.existsSync(resolved)) throw new Error(`Working directory does not exist: ${resolved}`);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) throw new Error(`Working directory is not a directory: ${resolved}`);
  return resolved;
}

function signalExecutor(child: ChildProcess, signal: NodeJS.Signals, group: boolean): void {
  if (!group || !isValidPid(child.pid)) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
  }
}

function requestStop(entry: ActiveExecution, group: boolean): void {
  if (entry.killTimer || entry.stopping) return;
  if (entry.session) {
    const session = entry.session;
    const close = () => { void session.close().catch(() => {}); };
    // A native cancellation acknowledgement does not guarantee a terminal event.
    entry.killTimer = setTimeout(close, 5000);
    entry.killTimer.unref();
    void session.cancel().catch(close);
  } else if (entry.group) {
    entry.stopping = stopProcessGroup(entry.group, 5000).catch(() => {
      if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill("SIGKILL");
    });
  } else {
    signalExecutor(entry.child, "SIGTERM", group);
    entry.killTimer = setTimeout(() => {
      if (!entry.finalizing) signalExecutor(entry.child, "SIGKILL", group);
    }, 5000);
    entry.killTimer.unref();
  }
}

async function terminateAndReap(child: ChildProcess, group: boolean): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || (child instanceof ChildProcess && child.pid === undefined)) return;
  const exit = once(child, "close").catch(() => undefined);
  signalExecutor(child, "SIGKILL", group);
  await exit;
}

async function assertGroupStopped(taskId: string, pid: number): Promise<void> {
  // A dead leader alone cannot prove that an orphaned group has stopped editing.
  // Probe only. Once the original leader has exited it is unsafe to signal its PID again.
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      process.kill(-pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Cannot confirm that task "${taskId}" process group ${pid} stopped. Inspect it before continuing.`);
}

async function waitWithRace(
  entry: Pick<ActiveExecution, "completedRecord" | "waiters">,
  waitMs: number,
  getCurrent: () => TaskRecord
): Promise<TaskRecord> {
  if (entry.completedRecord) return entry.completedRecord;
  if (waitMs <= 0) return getCurrent();
  let onDone: ((record: TaskRecord) => void) | undefined;
  try {
    const result = await new Promise<TaskRecord | undefined>((resolve) => {
      let settled = false;
      const cancelTimeout = scheduleTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(undefined);
      }, waitMs);
      onDone = (record: TaskRecord) => {
        if (settled) return;
        settled = true;
        cancelTimeout();
        resolve(record);
      };
      entry.waiters.add(onDone);
    });
    return result ?? getCurrent();
  } finally {
    if (onDone) entry.waiters.delete(onDone);
  }
}

/** Spawns, tracks, persists, and supervises executor CLI invocations. */
export class TaskRunner {
  private readonly supervision?: RunnerOptions["supervision"];
  private readonly marshaiHome?: string;
  private readonly configPath?: string;
  private readonly spawnFn: SpawnFn;
  private readonly sessionHooks?: SessionHooks;
  private readonly processGroup: boolean;
  private readonly getAdapterFn: typeof getAdapter;
  private readonly envOverride?: NodeJS.ProcessEnv;
  private readonly progressIntervalMs: number;
  private readonly staleGraceMs: number;
  private readonly crossProcessKillGraceMs: number;
  private readonly probeFn?: ProcessProbeFn;
  private readonly signalFn: (pid: number, signal: NodeJS.Signals) => void;
  private readonly active = new Map<string, ActiveExecution>();
  private readonly pendingStartups = new Set<PendingStartup>();
  private shuttingDownCount = 0;
  private readonly terminalListeners = new Set<(record: TaskRecord) => void>();

  private readonly unsavedTerminal = new Map<string, TaskRecord>();

  private beginPendingStartup(taskId: string): { pending: PendingStartup; finish: () => void } {
    if (this.shuttingDownCount > 0) {
      throw new Error("TaskRunner is shutting down.");
    }
    const controller = new AbortController();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const pending: PendingStartup = { taskId, controller, settled };
    this.pendingStartups.add(pending);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      this.pendingStartups.delete(pending);
      resolveSettled();
    };
    return { pending, finish };
  }

  private recordUnsavedTerminal(record: TaskRecord): void {
    this.unsavedTerminal.set(record.taskId, structuredClone(record));
  }

  private resolveTask(taskId: string, home: string): TaskRecord | null {
    const cached = this.unsavedTerminal.get(taskId);
    return cached ? structuredClone(cached) : loadTask(taskId, home);
  }

  private requireTask(taskId: string, home: string): TaskRecord {
    const task = this.resolveTask(taskId, home);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return task;
  }

  private failReservedStartup(
    taskId: string,
    error: unknown,
    rollbackWorktree: boolean
  ): { record: TaskRecord | null; skipDiscard: boolean } {
    const home = this.home();
    try {
      const record = withTaskStateLock(taskId, home, () => {
        const current = loadTask(taskId, home);
        if (!current || current.status !== "running" || current.ownerPid !== process.pid) return current;
        const now = new Date().toISOString();
        const failed: TaskRecord = {
          ...current,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          updatedAt: now,
          completedAt: now,
          ...(rollbackWorktree ? { worktreePath: null, worktreePathVerified: false } : {}),
        };
        try {
          saveTask(failed, home);
          clearDeadObservedMarker(taskId, home);
        } catch {
          this.recordUnsavedTerminal(failed);
        }
        return failed;
      });
      return { record, skipDiscard: false };
    } catch (lockErr) {
      if (lockErr instanceof TaskStateLockContentionError) {
        console.error(
          `[marshai] failed to acquire task state lock while failing reserved startup for "${taskId}": ${lockErr.message}`
        );
        return { record: null, skipDiscard: true };
      }
      console.error(
        `[marshai] failed to mark reserved startup "${taskId}" as failed: ${
          lockErr instanceof Error ? lockErr.message : String(lockErr)
        }`
      );
      return { record: null, skipDiscard: Boolean(resolveSafeTaskFile(taskId, "meta.json", home)) };
    }
  }

  /** Inspects whether a task's recorded OS process is still alive and verified. */
  inspectTaskLiveness(record: TaskRecord): RecordedProcessStatus {
    if (this.active.has(record.taskId)) {
      return { status: "alive_verified", canSignal: true };
    }
    if (record.status !== "running") {
      return { status: "unknown" };
    }
    return inspectTaskProcessState(record, this.probeFn);
  }

  /** Reconciles a stale on-disk `"running"` task whose OS process is definitively dead. */
  reconcileTaskRecord(record: TaskRecord): TaskRecord {
    if (
      record.status !== "running" ||
      this.active.has(record.taskId) ||
      this.unsavedTerminal.has(record.taskId)
    ) {
      return record;
    }
    const result = reconcileStaleRunningTask(record, {
      marshaiHome: this.home(),
      isInProcessActive: false,
      graceMs: this.staleGraceMs,
      probeFn: this.probeFn,
    });
    if (result.reconciled) {
      this.emitTaskTerminal(result.record);
    }
    return result.record;
  }

  constructor(options: RunnerOptions = {}) {
    this.supervision = options.supervision;
    this.marshaiHome = options.marshaiHome;
    this.configPath = options.configPath;
    this.spawnFn = options.spawnFn ?? spawn;
    this.sessionHooks = options.sessionHooks;
    // A local POSIX executor can also leave descendants editing the checkout. Only a
    // dedicated supervisor owns a detached task record. Preserve the dispatch fallback
    // on hosts that prohibit starting detached processes.
    this.processGroup = this.supervision === "worker" ||
      (!this.supervision && this.spawnFn === spawn && process.platform !== "win32");
    this.getAdapterFn = options.getAdapterFn ?? getAdapter;
    this.envOverride = options.env;
    this.progressIntervalMs = options.progressIntervalMs ?? 5000;
    this.staleGraceMs = options.staleGraceMs ?? DEFAULT_DEAD_TASK_GRACE_MS;
    this.crossProcessKillGraceMs = Math.max(50, options.crossProcessKillGraceMs ?? 2000);
    this.probeFn = options.probeFn;
    this.signalFn = options.signalFn ?? ((pid, signal) => process.kill(pid, signal));
    if (options.onTaskTerminal) {
      this.terminalListeners.add(options.onTaskTerminal);
    }
  }

  /** Subscribes to best-effort terminal TaskRecord notifications (completed/failed/cancelled/timed_out). */
  addTerminalListener(listener: (record: TaskRecord) => void): () => void {
    this.terminalListeners.add(listener);
    return () => {
      this.terminalListeners.delete(listener);
    };
  }

  /** Awaits full completion of an active task without a wait_ms cap, or returns the persisted record if terminal. */
  async awaitCompletion(taskId: string): Promise<TaskRecord | null> {
    const activeEntry = this.active.get(taskId);
    if (activeEntry) {
      return await activeEntry.completion;
    }
    const record = this.resolveTask(taskId, this.home());
    if (record?.detached && record.status === "running") {
      await waitForTasks({
        taskIds: [taskId], marshaiHome: this.home(), tailLines: 0,
        staleGraceMs: this.staleGraceMs, probeFn: this.probeFn,
      });
      return this.resolveTask(taskId, this.home());
    }
    return record ? this.reconcileTaskRecord(record) : null;
  }

  private emitTaskTerminal(record: TaskRecord): void {
    if (this.terminalListeners.size === 0) return;
    const snapshot = structuredClone(record);
    for (const listener of this.terminalListeners) {
      try {
        listener(snapshot);
      } catch {
        // Terminal listeners are best-effort and must never disrupt task completion.
      }
    }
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
    const resolvedConfigPath =
      this.configPath ??
      (this.marshaiHome ? path.join(this.marshaiHome, "config.json") : undefined);
    return resolvedConfigPath ? loadConfig(resolvedConfigPath, this.home()) : loadConfig();
  }

  private preflight(cwd: string, profile: ExecutorProfileConfig, skipGitRepoCheck?: boolean): string {
    // An injected spawn implementation owns its own CLI contract. Its cwd must still be usable.
    const kind = profile.adapter === "acp" || this.spawnFn !== spawn ? "custom" : profile.adapter;
    const extraArgs = (skipGitRepoCheck ?? profile.skipGitRepoCheck)
      ? ["--skip-git-repo-check", ...(profile.extraArgs ?? [])] : profile.extraArgs;
    const result = preflight(kind, { cwd, profile: { extraArgs } });
    if (!result.ok) {
      const hint = kind === "codex" && result.error.code === "permission_denied"
        ? " For an intentional non-Git run, set skip_git_repo_check or configure --skip-git-repo-check." : "";
      throw new Error(`Workspace preflight failed for "${cwd}". ${result.error.message}${hint}`);
    }
    return path.resolve(cwd);
  }

  private shouldDispatch(profile: ExecutorProfileConfig): boolean {
    if (this.supervision !== "dispatch") return false;
    // Runtime-injected callbacks, spawn hooks, and process-local adapter overrides
    // cannot be serialized over detached supervisor IPC.
    if (this.getAdapterFn !== getAdapter) return false;
    if (this.spawnFn !== spawn) return false;
    if (this.sessionHooks && (profile.adapter === "acp" || profile.executionMode === "session")) {
      return false;
    }
    const usesBuiltinSession =
      profile.executionMode === "session" &&
      (profile.adapter === "codex" || profile.adapter === "claude");
    if (!usesBuiltinSession && isAdapterOverridden(profile.adapter)) return false;
    return true;
  }

  private async dispatch(request: WorkerRequest): Promise<TaskRecord | undefined> {
    const waitMs = request.params.waitMs ?? this.loadCfg().defaultWaitMs;
    const onExit = request.kind === "review" ? undefined : request.params.legionContext?.onSupervisorExit;
    const home = request.home;
    const started = await startSupervisor(request, (taskId) => {
      try {
        const final = this.resolveTask(taskId, home);
        if (final && isTerminalStatus(final.status)) this.emitTaskTerminal(final);
        onExit?.(taskId);
      } catch {
        // Host notifications are best-effort. The supervisor owns the result.
      }
    });
    if (!started || waitMs <= 0 || isTerminalStatus(started.status)) return started;
    return (await this.waitForTask(started.taskId, waitMs, request.params.onProgress)).task;
  }

  async run(params: RunTaskParams): Promise<TaskRecord> {
    const session = assertDelegationAllowed(this.currentEnv());
    if (params.taskId !== undefined) {
      const taskId = assertSafeTaskId(params.taskId);
      const { taskDir } = getTaskPaths(taskId, this.home());
      // The first atomic metadata write precedes spawn. An interrupted rename
      // may leave just its private temporary file in a reserved task directory.
      if (loadTask(taskId, this.home()) || (fs.existsSync(taskDir) &&
          fs.readdirSync(taskDir, { withFileTypes: true }).some(file =>
            !params.legionContext || !file.isFile() || !/^meta\.json\.\d+(?:\.[0-9a-f-]+)?\.tmp$/.test(file.name)))) {
        throw new Error(`Task "${taskId}" already exists or has unsafe artifacts.`);
      }
      params = { ...params, taskId };
    }
    const nextDepth = session.depth + 1;
    const cfg = this.loadCfg();
    const { name: executorName, profile } = resolveExecutorProfile(cfg, params.executor);
    const expectedProfileScope = accountScope(profile, "assignment");
    if (params.expectedProfileScope && params.expectedProfileScope !== expectedProfileScope) {
      throw new Error("Isolated executor configuration changed before dispatch.");
    }
    const requestedCwd = this.preflight(params.cwd, profile, params.skipGitRepoCheck);
    if (this.shouldDispatch(profile)) {
      const task = await this.dispatch({
        kind: "run", home: this.home(), configPath: this.configPath,
        params: { ...params, expectedProfileScope },
      });
      if (task) return task;
    }
    let interrupted: TaskRecord | undefined;
    if (params.handoffFromTaskId !== undefined) {
      const parent = this.resolveTask(assertSafeTaskId(params.handoffFromTaskId), this.home());
      if (!parent?.worktree || parent.status === "running" || parent.worktreePath !== requestedCwd ||
          !parent.sessionOwner?.accountScope || profile.trustProfile !== "isolated-app" ||
          parent.adapter !== profile.adapter || parent.sandbox !== params.sandbox || parent.executor === executorName ||
          params.worktree || params.taskId || params.steerFromTaskId) {
        throw new Error("Invalid isolated candidate handoff.");
      }
      interrupted = parent;
    }
    if (params.steerFromTaskId !== undefined) {
      const parent = this.resolveTask(assertSafeTaskId(params.steerFromTaskId), this.home());
      const takeover = params.resumedTakeoverAt && parent ? getHumanTakeover(parent.taskId, this.home()) : null;
      const eligible = params.resumedTakeoverAt === undefined ? parent?.status === "cancelled"
        : takeover?.status === "resumed" && takeover.updatedAt === params.resumedTakeoverAt && takeover.cwd === requestedCwd;
      if (!parent || !eligible || parent.status === "running" || parent.executor !== executorName ||
          (parent.worktree ? parent.worktreePath : parent.cwd) !== requestedCwd ||
          params.taskId || params.worktree || params.worktreeBranch) {
        throw new Error("Continuation requires the interrupted task's original executor and checkout.");
      }
      assertResumeProfileCompatible(parent, executorName, profile, cfg);
      interrupted = parent;
    }
    const cwd = interrupted ? assertValidCwd(interrupted.cwd) : requestedCwd;
    if (params.baseRef !== undefined && !params.worktree) throw new Error("base_ref requires worktree: true.");
    if (params.worktree || interrupted?.worktree) assertWorktreeProfile(profile);
    const adapter = this.getAdapterFn(profile.adapter, profile.executionMode);
    const sandbox = params.sandbox ?? profile.sandbox;
    const useOutputSchema = params.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? ensureRuntimeSchemaFile(this.home()) : undefined;
    const taskId = params.taskId ?? createTaskId();
    const { pending, finish: finishPending } = this.beginPendingStartup(taskId);
    let allocation: ReturnType<typeof allocateRunWorktree> | undefined;
    let paths: TaskPaths | undefined;
    let spawned = false;
    try {
      allocation = params.worktree ? allocateRunWorktree(params, cwd, taskId, this.home()) : undefined;
      const worktreePath = interrupted ? continuationWorktree(interrupted, this.home()) : allocation?.checkout.worktreePath;
      paths = { ...createTaskDir(taskId, this.home()), schemaPath };
      const spec = adapter.buildRunSpec({
        cwd: worktreePath ?? cwd,
        prompt: wrapExecutorPrompt(params.prompt, {
          taskId,
          executor: executorName,
          depth: nextDepth,
          legion: params.legionContext,
          noShellReadOnly:
            sandbox === "read-only" && NO_SHELL_PLAN_ADAPTERS.has(profile.adapter),
        }),
        model: params.model,
        effort: params.effort,
        sandbox: params.sandbox,
        ephemeral: interrupted && hasEphemeralFlag(profile.adapter, profile.extraArgs) ? undefined : params.ephemeral,
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema: params.useOutputSchema,
      }, profile, paths);

      if (pending.controller.signal.aborted) {
        throw new Error("TaskRunner is shutting down.");
      }

      const sessionOwner = extractSessionOwner(profile);
      const warm = allocation && await allocation.warmUp(profile.trustProfile === "isolated-app" ? spec.env : {
        ...this.currentEnv(),
        ...params.extraEnv,
        PORT: params.extraEnv?.PORT ?? profile.env?.PORT ?? this.currentEnv().PORT ?? spec.env.PORT,
      }, pending.controller.signal);
      if (pending.controller.signal.aborted) {
        throw new Error("TaskRunner is shutting down.");
      }
      if (warm) {
        if (profile.trustProfile !== "isolated-app") spec.env = { ...warm.defaults, ...spec.env };
        spec.env.PORT = warm.dynamic.PORT;
      }

      return await this.executeSpec({
        taskId,
        kind: "run",
        commander: params.commander ?? params.legionContext?.commander,
        legionId: params.legionId ?? params.legionContext?.legionId,
        worktreeSetup: warm?.setup,
        executor: executorName,
        adapter,
        profile,
        model: params.model ?? profile.model,
        effort: params.effort ?? profile.effort,
        sandbox,
        ephemeral: params.ephemeral,
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema,
        prompt: params.prompt,
        sessionOwner,
        cwd,
        parentTaskId: interrupted?.taskId,
        worktree: interrupted?.worktree ?? params.worktree,
        worktreePath,
        baseCommit: interrupted?.gitSnapshot?.base_commit ?? allocation?.checkout.headCommit,
        lease: allocation?.lease,
        depth: nextDepth,
        spec,
        extraEnv: {
          ...(params.extraEnv ?? {}),
          ...(params.legionContext
            ? {
                [MARSHAI_LEGION_ID_ENV]: params.legionContext.legionId,
                [MARSHAI_MEMBER_NAME_ENV]: params.legionContext.memberName,
              }
            : {}),
        },
        logPath: paths.logPath,
        outputPath: paths.outputPath,
        waitMs: params.waitMs ?? cfg.defaultWaitMs,
        timeoutMs: params.timeoutMs ?? cfg.defaultTimeoutMs,
        onProgress: params.onProgress,
        startupSignal: pending.controller.signal,
        onSpawned: () => {
          spawned = true;
          finishPending();
        },
      });
    } catch (err) {
      if (!spawned) {
        let reserved: TaskRecord | null = null;
        let skipDiscard = false;
        try {
          // Once a DAG task is visible to other reconcilers it cannot disappear
          // on startup rollback, even when the launching Commander has exited.
          if (paths && params.taskId && params.legionContext) {
            const failed = this.failReservedStartup(taskId, err, !!allocation?.rollback);
            reserved = failed.record;
            skipDiscard = failed.skipDiscard;
          }
          if (paths && !reserved && !skipDiscard) discardUnstartedTask(paths);
        } finally {
          if (allocation) {
            try { allocation.rollback?.(); } finally { allocation.lease.release(); }
          }
        }
        if (reserved) {
          if (isTerminalStatus(reserved.status)) this.emitTaskTerminal(reserved);
          return reserved;
        }
      }
      throw err;
    } finally {
      finishPending();
    }
  }

  async resume(params: ResumeTaskParams): Promise<TaskRecord> {
    const session = assertDelegationAllowed(this.currentEnv());
    const nextDepth = session.depth + 1;
    const cfg = this.loadCfg();
    const home = this.home();

    let parentTask: TaskRecord | null = null;
    if (params.taskId) {
      parentTask = this.resolveTask(params.taskId, home);
      if (!parentTask) throw new Error(`Task not found: ${params.taskId}`);
    }

    const sessionId = params.sessionId ?? parentTask?.sessionId;
    const worktreePath = parentTask ? continuationWorktree(parentTask, home, sessionId) : undefined;
    if (parentTask) assertNoHumanTakeover(worktreePath, params.cwd ?? parentTask.cwd, home);
    if (!sessionId) {
      throw new Error(
        params.taskId
          ? `Task "${params.taskId}" does not have a recorded sessionId to resume.`
          : "Either task_id or session_id must be provided to resume."
      );
    }

    if (!worktreePath && params.worktree) {
      throw new Error("Resuming in a managed worktree requires a parent task with a recorded worktree path.");
    }
    const rawCwd = worktreePath ? parentTask?.cwd : params.cwd ?? parentTask?.cwd;
    if (!rawCwd) throw new Error("cwd is required when resuming by session_id.");

    const { name: executorName, profile } = resolveExecutorProfile(
      cfg,
      params.executor ?? parentTask?.executor
    );
    if (profile.trustProfile === "isolated-app" && (!parentTask || parentTask.sessionId !== sessionId)) {
      throw new Error("Isolated resume requires the original task_id and matching session ID.");
    }
    if (parentTask?.sessionId !== sessionId && listTasksDetailed(Number.MAX_SAFE_INTEGER, home).tasks.some(
      task => task.sessionId === sessionId && task.sessionOwner?.accountScope
    )) throw new Error("An isolated session requires its original task_id.");
    this.preflight(worktreePath ?? rawCwd, profile, params.skipGitRepoCheck);
    const cwd = worktreePath ? assertValidCwd(rawCwd) : path.resolve(rawCwd);
    if (this.shouldDispatch(profile)) {
      const task = await this.dispatch({ kind: "resume", params, home: this.home(), configPath: this.configPath });
      if (task) return task;
    }
    if (worktreePath) assertWorktreeProfile(profile);
    if (parentTask) {
      assertResumeProfileCompatible(parentTask, executorName, profile, cfg);
    }

    const adapter = this.getAdapterFn(profile.adapter, profile.executionMode);
    const effectiveModel = params.model ?? parentTask?.model;
    const effectiveEffort = params.effort ?? parentTask?.effort;
    const effectiveSandbox =
      params.executor !== undefined && params.executor !== parentTask?.executor
        ? (profile.sandbox ?? parentTask?.sandbox)
        : (parentTask?.sandbox ?? profile.sandbox);
    const useOutputSchema =
      params.useOutputSchema ?? parentTask?.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? ensureRuntimeSchemaFile(home) : undefined;
    const taskId = createTaskId();
    const { pending, finish: finishPending } = this.beginPendingStartup(taskId);
    let paths: TaskPaths | undefined;
    let spawned = false;
    try {
      paths = { ...createTaskDir(taskId, home), schemaPath };
      const spec = adapter.buildResumeSpec({
        cwd: worktreePath ?? cwd,
        sessionId,
        prompt: wrapExecutorPrompt(params.prompt, {
          taskId,
          executor: executorName,
          depth: nextDepth,
          legion: params.legionContext,
          noShellReadOnly:
            effectiveSandbox === "read-only" && NO_SHELL_PLAN_ADAPTERS.has(profile.adapter),
        }),
        model: effectiveModel,
        effort: effectiveEffort,
        sandbox: effectiveSandbox,
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema,
      }, profile, paths);

      return await this.executeSpec({
        taskId,
        kind: "resume",
        commander: params.commander ?? params.legionContext?.commander,
        legionId: params.legionId ?? params.legionContext?.legionId,
        executor: executorName,
        adapter,
        profile,
        model: effectiveModel ?? profile.model,
        effort: effectiveEffort ?? profile.effort,
        sandbox: effectiveSandbox,
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema,
        prompt: params.prompt,
        sessionOwner: parentTask?.sessionOwner?.accountScope ? { ...parentTask.sessionOwner }
          : { ...extractSessionOwner(profile), binding: parentTask?.sessionOwner?.binding },
        cwd,
        parentTaskId: parentTask?.taskId,
        initialSessionId: sessionId,
        baseCommit: parentTask?.gitSnapshot?.base_commit,
        worktreePath,
        worktree: parentTask?.worktree || params.worktree,
        depth: nextDepth,
        spec,
        extraEnv: {
          ...(params.extraEnv ?? {}),
          ...(params.legionContext
            ? {
                [MARSHAI_LEGION_ID_ENV]: params.legionContext.legionId,
                [MARSHAI_MEMBER_NAME_ENV]: params.legionContext.memberName,
              }
            : {}),
        },
        logPath: paths.logPath,
        outputPath: paths.outputPath,
        waitMs: params.waitMs ?? cfg.defaultWaitMs,
        timeoutMs: params.timeoutMs ?? cfg.defaultTimeoutMs,
        onProgress: params.onProgress,
        startupSignal: pending.controller.signal,
        onSpawned: () => {
          spawned = true;
          finishPending();
        },
      });
    } catch (err) {
      if (!spawned && paths) discardUnstartedTask(paths);
      throw err;
    } finally {
      finishPending();
    }
  }

  async interruptForHandoff(taskId: string, home: string): Promise<TaskRecord> {
    if (path.resolve(this.home()) !== path.resolve(home)) throw new Error("Mismatched handoff home.");
    const target = this.resolveTask(taskId, home);
    if (!target || target.status !== "running") throw new Error(`Task "${taskId}" is no longer running.`);
    const active = this.active.get(taskId);
    if (active?.cancelled || active?.timedOut || active?.finalizing) {
      throw new Error(`Task "${taskId}" is already stopping. Check its status before continuing.`);
    }
    const group = active ? active.child.pid : target.pid;
    if (!isValidPid(group)) {
      throw new Error(`Task "${taskId}" has no recorded pid. Check its status and retry after startup.`);
    }
    if (active ? !this.processGroup && !active.group : !target.detached) {
      throw new Error(`Cannot control the process group for task "${taskId}". Wait for it to finish before continuing.`);
    }
    const claim = acquireSteerLock(taskId, home);
    try {
      const cancellation = await this.cancel(taskId);
      // cancel() may return before escalation. Completion drains final output and releases the lease.
      const settled = cancellation.signalSent && cancellation.task.status === "running"
        ? (await this.waitForTask(taskId, 5_500)).task
        : cancellation.task;
      if (cancellation.signalSent && settled.status === "cancelled") {
        await assertGroupStopped(taskId, group);
      }
      const stopped = withTaskStateLock(taskId, home, () => {
        const previous = this.resolveTask(taskId, home);
        if (!cancellation.signalSent || settled.status !== "cancelled" || previous?.status !== "cancelled") {
          throw new Error(`Cannot steer task "${taskId}" safely. ${cancellation.message} Check its status before continuing.`);
        }
        const captured = settled.sessionId || cancellation.task.sessionId;
        if (captured && !previous.sessionId) {
          // A dispatched resume validates the session against the persisted parent.
          previous.sessionId = captured;
          saveTask(previous, home);
        }
        return previous;
      });
      if (stopped.executor !== target.executor || stopped.cwd !== target.cwd ||
          stopped.worktree !== target.worktree || stopped.worktreePath !== target.worktreePath) {
        throw new Error(`Task "${taskId}" changed executor or checkout during cancellation.`);
      }
      // A detached supervisor publishes terminal metadata just before dropping its lease.
      const managed = continuationWorktree(stopped, home) ?? managedWorktreeForCwd(stopped.cwd, home);
      if (managed) {
        let holder = activeWorktreeLease(managed, home);
        const remote = stopped.detached && stopped.ownerPid !== process.pid;
        for (let i = 0; remote && holder === "agent" && i < 50; i++) {
          await new Promise(resolve => setTimeout(resolve, 20));
          holder = activeWorktreeLease(managed, home);
        }
        if (holder) throw new WorktreeLeaseConflictError(holder);
      }
      return stopped;
    } finally {
      claim.release();
    }
  }

  prepareContinuation(target: TaskRecord, home: string) {
    if (path.resolve(this.home()) !== path.resolve(home)) throw new Error("Mismatched handoff home.");
    assertDelegationAllowed(this.currentEnv());
    const cfg = this.loadCfg();
    const { name, profile } = resolveExecutorProfile(cfg, target.executor);
    assertResumeProfileCompatible(target, name, profile, cfg);
    const adapter = this.getAdapterFn(profile.adapter, profile.executionMode);
    if (target.worktree) assertWorktreeProfile(profile);
    const options = loadSteerOptions(target.taskId, home);
    const ephemeral = options.ephemeral || hasEphemeralFlag(adapter.kind, profile.extraArgs);
    // Some adapters only report their final session ID while draining cancellation output.
    const fallbackReason = (sessionId?: string) => ephemeral ? "Ephemeral execution has no persistent session to resume."
      : !sessionId?.trim() ? "No session ID was captured before interruption."
      : typeof adapter.buildResumeSpec !== "function" ? "The adapter cannot resume sessions."
      : adapter.kind === "custom" && !profile.resumeArgs?.length ? "The custom profile has no resumeArgs."
      : undefined;
    return { adapter, profile, ephemeral, skipGitRepoCheck: options.skipGitRepoCheck, fallbackReason };
  }

  async steer(params: SteerTaskParams): Promise<SteerTaskResult> {
    assertDelegationAllowed(this.currentEnv());
    const taskId = assertSafeTaskId(params.taskId);
    const { instruction, waitMs, timeoutMs, onProgress } = params;
    if (!instruction.trim() || instruction.includes("\0")) throw new Error("A non-empty steering instruction is required.");
    for (const [name, value] of Object.entries({ waitMs, timeoutMs })) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > MAX_TIMER_MS)) {
        throw new Error(`Invalid ${name}. Expected a non-negative integer within the timer range.`);
      }
    }

    const home = this.home();
    const target = this.resolveTask(taskId, home);
    if (!target) throw new Error(`Task not found: ${taskId}`);
    const worktreePath = continuationWorktree(target, home);
    assertNoHumanTakeover(worktreePath, target.cwd, home);
    if (target.status !== "running") {
      throw new Error(`Cannot steer task "${taskId}" (status: ${target.status}). Only running tasks can be steered. Resume its session or start a new run.`);
    }
    const cwd = worktreePath ?? assertValidCwd(target.cwd);
    const { adapter, profile, ephemeral, skipGitRepoCheck, fallbackReason } = this.prepareContinuation(target, home);
    const nativeSession = this.active.get(taskId)?.session;
    if (nativeSession?.steer) {
      try {
        await nativeSession.steer(instruction);
        return {
          mode: "native", resumed_with_session: false, git_index_lock_detected: false,
          task: this.resolveTask(taskId, home) ?? target,
        };
      } catch (reason) {
        // Claude only accepts extra user frames during tool use. Never replay an ambiguous delivery.
        const error = classifyCliError(reason);
        if (error.code !== "unsupported_capability") throw new Error(`Native steering failed. ${error.message}`);
      }
    }
    if (adapter.steerNative) {
      const native = await adapter.steerNative({
        taskId, instruction, cwd, sessionId: target.sessionId, pid: target.pid,
      }, profile);
      if (native.steered) {
        return {
          mode: "native", resumed_with_session: false, git_index_lock_detected: false,
          task: this.resolveTask(taskId, home) ?? target, message: native.message,
        };
      }
    }

    const previous = await this.interruptForHandoff(taskId, home);
    if (previous.executor !== target.executor || previous.cwd !== target.cwd ||
        (continuationWorktree(previous, home) ?? previous.cwd) !== cwd) {
      throw new Error(`Task "${taskId}" changed executor or checkout during cancellation.`);
    }

    const lock = detectGitIndexLock(cwd);
    const sessionId = previous.sessionId;
    const fallback = fallbackReason(sessionId);
    const prompt = buildSteerPrompt({
      instruction, interruptedTask: previous, indexLockWarning: lock.warning, usedFallbackRun: !!fallback,
      diffSummary: fallback && (lock.locked || !lock.warning)
        ? summarizeSteerDiff(cwd, previous.gitSnapshot?.base_commit) : undefined,
    });
    const result = {
      previous_task: previous, git_index_lock_detected: lock.locked, warning: lock.warning,
    };
    const next = { prompt, waitMs, timeoutMs, onProgress, skipGitRepoCheck, legionContext: params.legionContext };
    if (!fallback) {
      const task = await this.resume({ ...next, taskId, sessionId });
      return { ...result, mode: "interrupt_resume", resumed_with_session: true, task };
    }
    const task = await this.run({
      ...next, steerFromTaskId: taskId, cwd, executor: previous.executor, ephemeral,
      model: previous.model, effort: previous.effort, sandbox: previous.sandbox, useOutputSchema: previous.useOutputSchema,
    });
    return { ...result, mode: "interrupt_fallback_run", resumed_with_session: false, fallback_reason: fallback, task };
  }

  async review(params: ReviewTaskParams): Promise<TaskRecord> {
    const session = assertDelegationAllowed(this.currentEnv());
    const nextDepth = session.depth + 1;
    const cfg = this.loadCfg();
    const { name: executorName, profile } = resolveExecutorProfile(cfg, params.executor);
    const expectedProfileScope = accountScope(profile, "assignment");
    if (params.expectedProfileScope && params.expectedProfileScope !== expectedProfileScope) {
      throw new Error("Isolated executor configuration changed before review.");
    }
    const cwd = this.preflight(params.cwd, profile, params.skipGitRepoCheck);
    if (this.shouldDispatch(profile)) {
      const task = await this.dispatch({
        kind: "review", params: { ...params, expectedProfileScope }, home: this.home(), configPath: this.configPath,
      });
      if (task) return task;
    }
    const adapter = this.getAdapterFn(profile.adapter, profile.executionMode);
    const useOutputSchema = params.useOutputSchema ?? profile.useOutputSchema ?? true;
    const schemaPath = useOutputSchema ? ensureRuntimeSchemaFile(this.home()) : undefined;
    const taskId = createTaskId();
    const { pending, finish: finishPending } = this.beginPendingStartup(taskId);
    let paths: TaskPaths | undefined;
    let spawned = false;
    try {
      paths = { ...createTaskDir(taskId, this.home()), schemaPath };
      const spec = adapter.buildReviewSpec({
        cwd,
        base: params.base,
        commit: params.commit,
        uncommitted: params.uncommitted,
        title: params.title,
        instructions: params.instructions
          ? wrapExecutorPrompt(params.instructions, { taskId, executor: executorName, depth: nextDepth })
          : undefined,
        model: params.model,
        effort: params.effort,
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema: params.useOutputSchema,
      }, profile, paths);

      const reviewPromptParts = [
        params.title ? `Review: ${params.title}` : "Code review",
        params.base ? `base=${params.base}` : params.commit ? `commit=${params.commit}` : "uncommitted changes",
      ];
      const reviewPrompt = params.instructions
        ? `${reviewPromptParts.join(" — ")}\n\n${params.instructions}`
        : reviewPromptParts.join(" — ");

      return await this.executeSpec({
        taskId,
        kind: "review",
        commander: params.commander,
        executor: executorName,
        adapter,
        profile,
        model: params.model ?? profile.model,
        effort: params.effort ?? profile.effort,
        sandbox: "read-only",
        skipGitRepoCheck: params.skipGitRepoCheck,
        useOutputSchema,
        prompt: reviewPrompt,
        sessionOwner: extractSessionOwner(profile),
        cwd,
        depth: nextDepth,
        spec,
        logPath: paths.logPath,
        outputPath: paths.outputPath,
        waitMs: params.waitMs ?? cfg.defaultWaitMs,
        timeoutMs: params.timeoutMs ?? cfg.defaultTimeoutMs,
        onProgress: params.onProgress,
        startupSignal: pending.controller.signal,
        onSpawned: () => {
          spawned = true;
          finishPending();
        },
      });
    } catch (err) {
      if (!spawned && paths) discardUnstartedTask(paths);
      throw err;
    } finally {
      finishPending();
    }
  }

  async waitForTask(
    taskId: string,
    waitMs: number,
    onProgress?: ProgressCallback
  ): Promise<{ task: TaskRecord; isActive: boolean }> {
    const home = this.home();
    const activeEntry = this.active.get(taskId);
    const current = this.requireTask(taskId, home);
    if (activeEntry) {
      if (waitMs <= 0) {
        return { task: current, isActive: true };
      }
      const startedAtMs = Date.parse(current.createdAt) || Date.now();
      const stopHeartbeat = startProgressHeartbeat(
        taskId,
        current.executor,
        startedAtMs,
        this.progressIntervalMs,
        onProgress
      );
      try {
        const task = await waitWithRace(
          activeEntry,
          waitMs,
          () => this.requireTask(taskId, home)
        );
        return { task, isActive: this.active.has(taskId) };
      } finally {
        stopHeartbeat();
      }
    }

    const existing = this.reconcileTaskRecord(current);
    if (isTerminalStatus(existing.status) || waitMs <= 0) return { task: existing, isActive: this.isDetachedActive(existing) };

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
        staleGraceMs: this.staleGraceMs,
        probeFn: this.probeFn,
      });
    } finally {
      stopHeartbeat();
    }
    const latest = this.reconcileTaskRecord(this.requireTask(taskId, home));
    return { task: latest, isActive: this.isDetachedActive(latest) };
  }

  private isDetachedActive(record: TaskRecord | null): boolean {
    if (!record?.detached || record.status !== "running") return false;
    return isLiveProcess(this.inspectTaskLiveness(record));
  }

  isActive(taskId: string, record?: TaskRecord): boolean {
    return this.active.has(taskId) || this.isDetachedActive(record ?? this.resolveTask(taskId, this.home()));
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
      const listed = listTasksDetailed(limit, home);
      return {
        ...listed,
        tasks: listed.tasks.map((t) =>
          this.reconcileTaskRecord(structuredClone(this.unsavedTerminal.get(t.taskId) ?? t))
        ),
      };
    }
    const rawTask = this.resolveTask(taskId, home);
    if (!rawTask) throw new Error(`Task not found: ${taskId}`);
    const task = this.reconcileTaskRecord(rawTask);
    return {
      task,
      logTail: readLogTail(task.logPath, tailLines),
      isActive: this.isActive(taskId, task),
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
      const existing = this.resolveTask(taskId, home);
      if (!existing) throw new Error(`Task not found: ${taskId}`);
      if (existing.status !== "running") {
        return {
          task: existing,
          signalSent: false,
          message: `Task "${taskId}" is not running (status: ${existing.status}).`,
        };
      }

      const reconcileDead = (
        target: TaskRecord,
        reason: DeadProcessReason,
        signalSent: boolean,
        customMessage?: string
      ) => {
        const res = reconcileStaleRunningTask(target, {
          marshaiHome: home,
          isInProcessActive: false,
          targetStatus: !signalSent && target.detached && target.sessionId ? "failed" : "cancelled",
          forceImmediate: true,
          probeFn: this.probeFn,
          ...(signalSent ? { reasonOverride: "Task cancelled by caller (cross-process)." } : {}),
        });
        if (res.reconciled) {
          this.emitTaskTerminal(res.record);
        }
        const pidLabel = target.pid !== undefined ? ` (pid ${target.pid})` : "";
        if (res.record.status === "running") {
          return {
            task: res.record,
            signalSent,
            message: `Task "${taskId}" process${pidLabel} was no longer running (${reason}), but another process is currently updating its status; retry marshai_status or marshai_cancel shortly.`,
          };
        }
        return {
          task: res.record,
          signalSent,
          message:
            customMessage ??
            `Task "${taskId}" process${pidLabel} was no longer running (${reason}); reconciled stale running status to ${res.record.status}.`,
        };
      };

      if (existing.detached) {
        const owner = inspectTaskOwner(existing, this.probeFn);
        if (isLiveProcess(owner)) {
          requestCancellation(taskId, home);
          const { task } = await this.waitForTask(taskId, 7_000);
          return {
            task,
            signalSent: task.status === "cancelled",
            message: task.status === "running"
              ? `Cancellation requested for task "${taskId}". Check marshai_status shortly.`
              : `Task "${taskId}" finished with status ${task.status}.`,
          };
        }
      }
      // A supervisor fingerprint never authorizes signaling the executor's PID.
      const liveness = existing.detached && isValidPid(existing.pid)
        ? inspectRecordedProcess({ ...existing, probeFn: this.probeFn })
        : inspectTaskProcessState(existing, this.probeFn);

      if (liveness.status === "dead") {
        return reconcileDead(existing, liveness.reason, false);
      }

      if (
        liveness.status === "alive_verified" &&
        liveness.canSignal &&
        isValidPid(existing.pid) &&
        existing.pid !== process.pid
      ) {
        const targetPid = existing.pid;
        try {
          this.signalFn(existing.detached ? -targetPid : targetPid, "SIGTERM");
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ESRCH") {
            return reconcileDead(existing, "exited", false);
          }
          return {
            task: existing,
            signalSent: false,
            message: `Failed to send SIGTERM to cross-process task "${taskId}" (pid ${targetPid}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          };
        }

        const waitForCrossProcessExit = async (maxMs: number): Promise<TaskRecord | null> => {
          const deadline = Date.now() + maxMs;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
            const disk = this.resolveTask(taskId, home);
            if (disk && disk.status !== "running") {
              return disk;
            }
            const probe = inspectRecordedProcess({
              pid: targetPid,
              pidStartedAt: existing.pidStartedAt,
              createdAt: existing.createdAt,
              probeFn: this.probeFn,
            });
            if (probe.status === "dead") {
              return null;
            }
          }
          return null;
        };

        const settledAfterTerm = await waitForCrossProcessExit(this.crossProcessKillGraceMs);
        if (settledAfterTerm) {
          return {
            task: settledAfterTerm,
            signalSent: true,
            message: `Cancellation signal sent to cross-process task "${taskId}" (pid ${targetPid}).`,
          };
        }

        const afterTerm = inspectRecordedProcess({
          pid: targetPid,
          pidStartedAt: existing.pidStartedAt,
          createdAt: existing.createdAt,
          probeFn: this.probeFn,
        });
        if (afterTerm.status === "alive_verified" && afterTerm.canSignal) {
          try {
            this.signalFn(existing.detached ? -targetPid : targetPid, "SIGKILL");
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "ESRCH") {
              return {
                task: this.resolveTask(taskId, home) ?? existing,
                signalSent: true,
                message: `SIGTERM sent to cross-process task "${taskId}" (pid ${targetPid}), but SIGKILL failed: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              };
            }
          }
          const settledAfterKill = await waitForCrossProcessExit(500);
          if (settledAfterKill) {
            return {
              task: settledAfterKill,
              signalSent: true,
              message: `Cancellation signal sent to cross-process task "${taskId}" (pid ${targetPid}).`,
            };
          }
        }

        const latest = this.resolveTask(taskId, home) ?? existing;
        if (latest.status !== "running") {
          return {
            task: latest,
            signalSent: true,
            message: `Cancellation signal sent to cross-process task "${taskId}" (pid ${targetPid}).`,
          };
        }

        const finalProbe = inspectRecordedProcess({
          pid: targetPid,
          pidStartedAt: existing.pidStartedAt,
          createdAt: existing.createdAt,
          probeFn: this.probeFn,
        });
        if (finalProbe.status === "dead") {
          return reconcileDead(
            latest,
            finalProbe.reason,
            true,
            `Cancellation signal sent and cross-process task "${taskId}" (pid ${targetPid}) terminated.`
          );
        }

        return {
          task: latest,
          signalSent: true,
          message: `Cancellation signal sent to cross-process task "${taskId}" (pid ${targetPid}), but the process has not exited yet.`,
        };
      }

      return {
        task: existing,
        signalSent: false,
        message: existing.pid
          ? `Task "${taskId}" is marked running on disk, but process pid ${existing.pid} could not be verified as a signalable MarshAI executor; signal not sent.`
          : `Task "${taskId}" is marked running on disk with no recorded pid and is not owned by this server process.`,
      };
    }

    const waitForExit = () => waitWithRace(entry, 2000, () => this.requireTask(taskId, home));
    if (entry.finalizing || entry.sessionEnded || (!this.processGroup && !entry.group && (entry.child.exitCode !== null || entry.child.signalCode !== null))) {
      const task = await entry.completion;
      return { task, signalSent: false, message: `Task "${taskId}" is already finishing (status: ${task.status}).` };
    }
    entry.cancelled = true;
    requestStop(entry, this.processGroup);

    const finalRecord = await waitForExit();

    return {
      task: finalRecord,
      signalSent: true,
      message: `Cancellation requested for task "${taskId}".`,
    };
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDownCount += 1;
    try {
      while (this.pendingStartups.size > 0 || this.active.size > 0) {
        const pendingSnapshot = [...this.pendingStartups];
        for (const pending of pendingSnapshot) {
          if (!pending.controller.signal.aborted) {
            pending.controller.abort(new Error("TaskRunner is shutting down."));
          }
        }
        const activeSnapshot = [...this.active];
        await Promise.all([
          ...pendingSnapshot.map((pending) => pending.settled.catch(() => undefined)),
          ...activeSnapshot.map(async ([id, entry]) => {
            await this.cancel(id).catch(() => undefined);
            // In-process fallback must stay alive for escalation and the final metadata write.
            await entry.completion;
          }),
        ]);
      }
    } finally {
      this.shuttingDownCount -= 1;
    }
  }

  private async executeSpec(input: ExecutionSpec): Promise<TaskRecord> {
    const home = this.home();
    const target = input.worktreePath ?? managedWorktreeForCwd(input.spec.cwd, home);
    if (input.lease || !target) return this.spawnSpec(input, home);

    const lease = acquireWorktreeLease({ worktreePath: target, role: "agent", marshaiHome: home });
    let spawned = false;
    try {
      return await this.spawnSpec({
        ...input,
        lease,
        onSpawned: () => { spawned = true; input.onSpawned?.(); },
      }, home);
    } finally {
      // A background response can return long before the child exits.
      if (!spawned) lease.release();
    }
  }

  private async spawnSpec(input: ExecutionSpec, home: string): Promise<TaskRecord> {
    const startedAtMs = Date.now();
    const nowIso = new Date(startedAtMs).toISOString();
    const owner = captureCurrentProcessIdentity();
    const supervised = this.supervision === "worker";

    let record: TaskRecord = {
      taskId: input.taskId,
      ...(input.commander && { commander: input.commander }),
      ...(input.legionId && { legionId: input.legionId }),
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
      worktreePath: input.worktreePath ?? null,
      ...(input.worktreeSetup ? { worktreeSetup: input.worktreeSetup } : {}),
      logPath: input.logPath,
      outputPath: input.outputPath,
      sandbox: input.sandbox,
      useOutputSchema: input.useOutputSchema,
      ownerPid: owner.pid,
      ...(supervised ? { detached: true } : {}),
      ...(owner.startedAt ? { ownerPidStartedAt: owner.startedAt } : {}),
      ...(input.prompt ? { promptPreview: derivePromptPreview(input.prompt) || undefined } : {}),
    };

    const executionBaseline = captureExecutionBaseline(
      input.worktreePath ?? input.cwd,
      input.worktreePath,
      input.baseCommit
    );
    if (input.kind !== "review" && executionBaseline.baseCommit) {
      record.gitSnapshot = { base_commit: executionBaseline.baseCommit };
    }

    const isolated = input.profile.trustProfile === "isolated-app";
    if (isolated && Object.keys(input.extraEnv ?? {}).some(key =>
      ![MARSHAI_LEGION_ID_ENV, MARSHAI_MEMBER_NAME_ENV].includes(key))) {
      throw new Error("Isolated tasks require environment overrides in the executor profile.");
    }
    const mergedBaseEnv: NodeJS.ProcessEnv = {
      ...input.spec.env,
      ...(input.extraEnv ?? {}),
    };
    // Keep Exogent's replacement environment, including its non-enumerable host inheritance guards.
    const childEnv: NodeJS.ProcessEnv = Object.assign(isolated ? input.spec.env : {}, {
      ...(input.worktreePath ? stripGitLocationEnv(mergedBaseEnv) : mergedBaseEnv),
      ...(input.lease ? slotEnvironment(input.lease, input.taskId, mergedBaseEnv.PORT) : {}),
      [MARSHAI_ROLE_ENV]: "executor",
      [MARSHAI_TASK_ID_ENV]: input.taskId,
      [MARSHAI_DEPTH_ENV]: String(input.depth),
    });
    if (isolated && input.worktreePath) {
      for (const key of GIT_LOCATION_ENV_KEYS) delete childEnv[key];
    }
    saveTask(record, home);
    saveSteerOptions(input.taskId, home, {
      ephemeral: input.ephemeral || hasEphemeralFlag(input.adapter.kind, input.spec.args),
      skipGitRepoCheck: input.skipGitRepoCheck,
    });
    if (input.prompt) {
      try {
        saveTaskPrompt(input.taskId, input.prompt, home);
      } catch {
        // Prompt persistence is best-effort for observability UIs and must not block execution.
      }
    }
    let logStream!: fs.WriteStream;
    let pipeChild: ChildProcess | undefined;
    let pausedForDrain = false;
    let drainHandler: (() => void) | undefined;
    let ioError: Error | undefined;
    let ioKilled = false;
    const stdoutCapture = new BoundedStreamCapture();
    const stderrCapture = new BoundedStreamCapture();
    const stdoutLines = new BoundedLineSplitter();
    const stderrLines = new BoundedLineSplitter();
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutDecoderFlushed = false;
    let stderrDecoderFlushed = false;
    const streamErrorState: StreamErrorState = { sawTurnCompleted: false };
    const skipCustomTextLineParsing =
      input.profile.adapter === "custom" && input.profile.outputFormat === "text";
    let lastStderrLine = "";

    const resumePipeSources = () => {
      if (!pausedForDrain) return;
      pausedForDrain = false;
      if (drainHandler && logStream) {
        logStream.off("drain", drainHandler);
      }
      drainHandler = undefined;
      pipeChild?.stdout?.resume();
      pipeChild?.stderr?.resume();
    };

    const writeToLogStream = (chunk: Buffer | string) => {
      if (logStream.destroyed || logStream.writableEnded || ioError) return;
      const ok = logStream.write(chunk);
      if (!ok && !pausedForDrain && !logStream.destroyed && !logStream.writableEnded && !ioError) {
        pausedForDrain = true;
        pipeChild?.stdout?.pause();
        pipeChild?.stderr?.pause();
        drainHandler = () => {
          resumePipeSources();
        };
        logStream.once("drain", drainHandler);
      }
    };

    const applyParsedEvent = (parsed: { sessionId?: string; tokensUsed?: number }) => {
      let dirty = false;
      if (parsed.sessionId && parsed.sessionId !== record.sessionId) {
        record.sessionId = parsed.sessionId;
        dirty = true;
      }
      if (parsed.tokensUsed !== undefined) {
        record.tokensUsed = parsed.tokensUsed;
        dirty = true;
      }
      if (dirty && !execution.finalizing && !ioError) {
        record.updatedAt = new Date().toISOString();
        try { saveTask(record, home); } catch (err) {
          failRuntimeIo(err instanceof Error ? err : new Error(String(err)));
        }
      }
    };

    const handleStdoutLine = (line: string) => {
      if (skipCustomTextLineParsing) return;
      updateStreamErrorState(streamErrorState, line, input.adapter.kind);
      if (!input.adapter.parseStdoutLine) return;
      applyParsedEvent(input.adapter.parseStdoutLine(line));
    };

    const handleStderrLine = (line: string) => {
      const trimmed = line.trim();
      if (trimmed) {
        lastStderrLine =
          trimmed.length > MAX_LAST_STDERR_CHARS
            ? trimmed.slice(trimmed.length - MAX_LAST_STDERR_CHARS)
            : trimmed;
      }
      if (!input.adapter.parseStderrLine) return;
      applyParsedEvent(input.adapter.parseStderrLine(line));
    };

    const processStdoutText = (text: string) => {
      if (!text) return;
      stdoutCapture.append(text);
      stdoutLines.push(text, handleStdoutLine, () => Boolean(ioError));
    };

    const processStderrText = (text: string) => {
      if (!text) return;
      stderrCapture.append(text);
      stderrLines.push(text, handleStderrLine, () => Boolean(ioError));
    };

    const flushStdoutDecoder = () => {
      if (stdoutDecoderFlushed) return;
      stdoutDecoderFlushed = true;
      processStdoutText(stdoutDecoder.end());
    };

    const flushStderrDecoder = () => {
      if (stderrDecoderFlushed) return;
      stderrDecoderFlushed = true;
      processStderrText(stderrDecoder.end());
    };

    const onStdout = (chunk: Buffer | string) => {
      if (logStream.destroyed || logStream.writableEnded || ioError) return;
      writeToLogStream(chunk);
      const text = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      processStdoutText(text);
    };

    const onStderr = (chunk: Buffer | string) => {
      if (logStream.destroyed || logStream.writableEnded || ioError) return;
      writeToLogStream(chunk);
      const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      processStderrText(text);
    };

    let resolveCompletion!: (record: TaskRecord) => void;
    const completion = new Promise<TaskRecord>((resolve) => { resolveCompletion = resolve; });
    let sessionResult: ParsedFinalOutput | undefined;
    const finishRecord = (exitCode: number | null, spawnError?: Error) => {
      this.active.delete(input.taskId);
      ioError ??= logStream.errored ?? undefined;
      flushStdoutDecoder();
      flushStderrDecoder();
      stdoutLines.flush(handleStdoutLine);
      stderrLines.flush(handleStderrLine);

      const stdoutOutput = stdoutCapture.toOutput();
      const stderrOutput = stderrCapture.toOutput();
      if (!lastStderrLine && stderrOutput.text) {
        lastStderrLine = extractLastNonEmptyLine(stderrOutput.text) ?? "";
      }
      const stdoutTruncated = stdoutOutput.truncated;

      const completedAtMs = Date.now();
      const completedIso = new Date(completedAtMs).toISOString();
      const outputPath = resolveSafeTaskFile(input.taskId, "last-message.txt", home) ?? "";
      let parsedFinal: ParsedFinalOutput;
      try {
        parsedFinal = sessionResult ?? (input.adapter.parseFinalOutput
          ? input.adapter.parseFinalOutput({
              stdout: stdoutOutput.text,
              stderr: stderrOutput.text,
              outputPath,
              logPath: resolveSafeTaskFile(input.taskId, "output.log", home) ?? undefined,
              stdoutTruncated,
              stdoutTail: stdoutOutput.tail,
              outputFormat: input.profile.outputFormat,
              profile: input.profile,
            })
          : parseOutputFile(outputPath));
      } catch (err) {
        parsedFinal = { error: err instanceof Error ? err.message : String(err) };
      }

      const parsedFromDedicatedOutputFile =
        !sessionResult &&
        (!input.adapter.parseFinalOutput || input.adapter.kind === "custom") &&
        hasNonEmptyOutputFile(outputPath);

      if (!sessionResult && !parsedFinal.error && stdoutTruncated && !parsedFromDedicatedOutputFile) {
        const hasOutputContent = Boolean(parsedFinal.result || parsedFinal.rawLastMessage);
        const recoveredError =
          streamErrorState.fatalError ??
          (input.adapter.kind === "codex" && !streamErrorState.sawTurnCompleted && !hasOutputContent
            ? streamErrorState.softError
            : undefined);
        if (recoveredError) {
          parsedFinal = { ...parsedFinal, error: recoveredError };
        }
      }

      if (parsedFinal.sessionId && !record.sessionId) {
        record.sessionId = parsedFinal.sessionId;
      }
      if (parsedFinal.tokensUsed !== undefined && (!stdoutTruncated || record.tokensUsed === undefined)) {
        record.tokensUsed = parsedFinal.tokensUsed;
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
      } else if (ioError) {
        status = "failed";
        errorMsg = ioError.message;
      } else if (parsedFinal.error) {
        status = "failed";
        errorMsg = parsedFinal.error;
      } else if (exitCode === 0) {
        status = "completed";
      } else {
        status = "failed";
        errorMsg =
          lastStderrLine ||
          `Executor exited with code ${exitCode ?? "null"}.`;
      }

      record = {
        ...record,
        status,
        ...(status === "failed" && !execution.session && execution.child.signalCode && record.sessionId && !ioError
          ? { recoverable: true } : {}),
        updatedAt: completedIso,
        completedAt: completedIso,
        durationMs: completedAtMs - startedAtMs,
        exitCode,
        result: parsedFinal.result,
        rawLastMessage: parsedFinal.rawLastMessage,
        error: errorMsg,
      };

      const applyExecutionSnapshot = () => {
        if (input.kind !== "run" && input.kind !== "resume") return;
        try {
          const snapshot = finalizeExecutionSnapshot({
            callerCwd: input.cwd,
            worktree: input.worktree,
            worktreePath: record.worktreePath,
            baseline: executionBaseline,
          });
          if (snapshot.worktreePathVerified !== undefined) {
            record.worktreePathVerified = snapshot.worktreePathVerified;
          }
          if (snapshot.gitSnapshot !== undefined) {
            record.gitSnapshot = snapshot.gitSnapshot;
          }
        } catch {
          if (input.worktree) {
            record.worktreePathVerified = false;
          }
        }
      };
      applyExecutionSnapshot();
      try {
        withTaskStateLock(input.taskId, home, () => {
          saveTask(record, home);
          clearDeadObservedMarker(input.taskId, home);
        });
        this.unsavedTerminal.delete(input.taskId);
      } catch (err) {
        const prevStatus = record.status;
        record.status = "failed";
        const message = err instanceof Error ? err.message : String(err);
        if (!record.error) record.error = message;
        else if (!record.error.includes(message)) record.error = `${record.error}; ${message}`;
        if (prevStatus !== "failed") applyExecutionSnapshot();
        this.recordUnsavedTerminal(record);
      }
    };
    const finalize = (exitCode: number | null, spawnError?: Error) => {
      if (execution.finalizing || !this.active.has(input.taskId)) return;
      execution.finalizing = true;

      execution.cancelTimeout?.();
      if (execution.killTimer) clearTimeout(execution.killTimer);
      // A descendant can ignore TERM and close its pipes before the group leader exits.
      if (!execution.group && this.processGroup && (execution.cancelled || execution.timedOut)) {
        signalExecutor(execution.child, "SIGKILL", true);
      }
      const done = () => {
        try {
          finishRecord(exitCode, spawnError);
        } finally {
          try {
            input.lease?.release();
          } catch (err) {
            console.error(`[marshai] failed to release worktree lease for "${input.taskId}": ${String(err)}`);
          }
        }
        this.emitTaskTerminal(record);
        execution.completedRecord = record;
        const waiters = [...execution.waiters];
        execution.waiters.clear();
        for (const notify of waiters) {
          try {
            notify(record);
          } catch {
            // Waiter notifications are best-effort.
          }
        }
        resolveCompletion(record);
      };
      const finishClose = () => {
        resumePipeSources();
        // A surviving descendant may outlive both the group leader and the final pipe.
        const drained = () => execution.stopping ? void execution.stopping.then(done) : done();
        if (logStream.destroyed || logStream.writableFinished) drained();
        else {
          logStream.once("close", drained);
          logStream.end();
        }
      };
      const hasBufferedPipeData = () =>
        !ioError &&
        !logStream.destroyed &&
        !logStream.writableEnded &&
        !execution.cancelled &&
        !execution.timedOut &&
        ((pipeChild?.stdout?.readableLength ?? 0) > 0 || (pipeChild?.stderr?.readableLength ?? 0) > 0);
      if (hasBufferedPipeData()) {
        const drainBuffered = () => {
          if (!hasBufferedPipeData()) {
            finishClose();
            return;
          }
          if (pausedForDrain) {
            const onWake = () => {
              logStream.off("drain", onWake);
              logStream.off("error", onWake);
              logStream.off("close", onWake);
              drainBuffered();
            };
            logStream.once("drain", onWake);
            logStream.once("error", onWake);
            logStream.once("close", onWake);
            return;
          }
          setImmediate(drainBuffered);
        };
        drainBuffered();
      } else {
        finishClose();
      }
    };

    const spawnCwd = input.lease ? fs.realpathSync.native(input.spec.cwd) : input.spec.cwd;
    if (input.lease) {
      input.lease.assertHeld();
      if (managedWorktreeForCwd(spawnCwd, home) !== input.lease.worktreePath) {
        throw new Error("Managed worktree changed before spawn.");
      }
    }
    if (isolated && input.sessionOwner.accountScope !== accountScope(input.profile)) {
      throw new Error("Isolated account changed before launch.");
    }
    checkIsolatedLaunch(input.profile, spawnCwd);
    if (input.startupSignal?.aborted) {
      throw new Error("TaskRunner is shutting down.");
    }
    const native = input.adapter instanceof SessionAdapter
      ? await input.adapter.start(
          { ...input, spec: { ...input.spec, cwd: spawnCwd, env: childEnv } },
          this.sessionHooks ?? {},
          pid => input.lease?.trackChild(pid),
          this.spawnFn === spawn ? undefined : this.spawnFn,
          input.startupSignal
        )
      : undefined;
    if (input.startupSignal?.aborted) {
      if (native) await native.session.close().catch(() => {});
      throw new Error("TaskRunner is shutting down.");
    }
    const group = native?.child ?? (this.processGroup && this.spawnFn === spawn
      ? spawnProcessGroup({
          command: input.spec.command, args: input.spec.args, cwd: spawnCwd, clearEnv: true, envOverrides: childEnv,
        })
      : undefined);
    const child = group ?? this.spawnFn(input.spec.command, input.spec.args, {
      cwd: spawnCwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      ...(this.processGroup ? { detached: true } : {}),
    });
    pipeChild = child;
    const execution: ActiveExecution = {
      child,
      group,
      session: native?.session,
      cancelled: false,
      timedOut: false,
      finalizing: false,
      completion,
      waiters: new Set(),
    };
    const failRuntimeIo = (err: Error) => {
      ioError ??= err;
      if (logStream && !logStream.destroyed) logStream.destroy();
      resumePipeSources();
      if (execution.finalizing || !this.active.has(input.taskId)) return;
      if (native) void native.session.close().catch(() => {});
      else if (child.exitCode !== null || child.signalCode !== null) finalize(child.exitCode, err);
      else if (!ioKilled) {
        ioKilled = true;
        signalExecutor(child, "SIGKILL", this.processGroup);
      }
    };
    let activeReady = false;
    let earlyClose: { code: number | null } | undefined;
    let childError: Error | undefined;
    let logFd: number | undefined;
    try {
      if (!native) child.on("close", (code) => {
        if (activeReady) finalize(code, childError);
        else earlyClose = { code };
      });
      const initialPid = child.pid;
      if (!native && child instanceof ChildProcess) {
        // Record the PID before yielding or probing OS start time. A live, unverified child still blocks recovery.
        if (isValidPid(initialPid)) input.lease?.trackChild(initialPid);
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            child.off("spawn", onSpawn);
            child.off("error", onError);
            input.startupSignal?.removeEventListener("abort", onAbort);
          };
          const onSpawn = () => { cleanup(); resolve(); };
          const onError = (err: Error) => { cleanup(); reject(err); };
          const onAbort = () => { cleanup(); reject(new Error("TaskRunner is shutting down.")); };
          if (input.startupSignal?.aborted) {
            onAbort();
            return;
          }
          child.once("spawn", onSpawn);
          child.once("error", onError);
          input.startupSignal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (typeof child.pid === "number" && Number.isInteger(child.pid) && child.pid > 0) {
        record.pid = child.pid;
        if (child instanceof ChildProcess) {
          const childStartedAt = captureProcessStartTime(child.pid);
          if (childStartedAt) {
            record.pidStartedAt = childStartedAt;
          }
          if (childStartedAt || child.pid !== initialPid) input.lease?.trackChild(child.pid, childStartedAt);
        }
        record.updatedAt = new Date().toISOString();
        try {
          saveTask(record, home);
        } catch {
          // Best-effort pid persistence for cross-process liveness indicators.
        }
      }
      // Open synchronously so startup can roll back before reporting the task as running.
      logFd = fs.openSync(input.logPath, fs.constants.O_WRONLY | fs.constants.O_CREAT |
        fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      logStream = fs.createWriteStream(input.logPath, { flags: "a", fd: logFd });
      logStream.on("error", failRuntimeIo);
      logStream.once("close", resumePipeSources);
      logFd = undefined; // The stream owns the descriptor now.
      if (native) {
        void readSessionTurn(native, binding => {
          record.sessionOwner!.binding = binding;
          applyParsedEvent({ sessionId: binding.sessionId });
        }, event => {
          if (event.type === "turn_completed" || event.type === "error") {
            execution.sessionEnded = true;
            execution.cancelTimeout?.();
          }
          if (!logStream.destroyed && !ioError) logStream.write(JSON.stringify(event) + "\n");
        }).then(result => {
          sessionResult = result;
          finalize(result.error ? null : 0);
        }, () => {
          sessionResult = { error: "Session transport failed." };
          finalize(null);
        });
      } else {
        child.stdout?.on("data", onStdout);
        child.stdout?.once("end", flushStdoutDecoder);
        child.stderr?.on("data", onStderr);
        child.stderr?.once("end", flushStderrDecoder);
        child.once("exit", () => {
          if (execution.cancelled || execution.timedOut) resumePipeSources();
        });
        child.on("error", (err) => {
          if (!logStream.destroyed) logStream.write(`\n[marshai] spawn error: ${err.message}\n`);
          // A failed signal can emit error while the executor is still writing.
          if (input.lease && child.exitCode === null && child.signalCode === null) childError = err;
          else finalize(null, err);
        });
        // Ignore EPIPE when the executor exits before consuming stdin.
        child.stdin?.on("error", () => {});
        child.stdin?.end(input.spec.stdin);
      }
      if (input.timeoutMs > 0) {
        execution.cancelTimeout = scheduleTimeout(() => {
          if (execution.finalizing) return;
          execution.timedOut = true;
          requestStop(execution, this.processGroup);
        }, input.timeoutMs, { ref: false });
      }
      if (input.startupSignal?.aborted) {
        throw new Error("TaskRunner is shutting down.");
      }
      this.active.set(input.taskId, execution);
      activeReady = true;
      input.onSpawned?.();
      if (earlyClose !== undefined) finalize(earlyClose.code);
      else if (ioError) failRuntimeIo(ioError);
    } catch (err) {
      execution.cancelTimeout?.();
      resumePipeSources();
      logStream?.destroy();
      if (logFd !== undefined) fs.closeSync(logFd);
      if (native) await native.session.close().catch(() => {});
      else if (group) await stopProcessGroup(group, 0);
      else await terminateAndReap(child, this.processGroup);
      throw err;
    }

    const stopHeartbeat =
      input.waitMs > 0
        ? startProgressHeartbeat(input.taskId, input.executor, startedAtMs, this.progressIntervalMs, input.onProgress)
        : () => undefined;

    try {
      return await waitWithRace(execution, input.waitMs, () => record);
    } finally {
      stopHeartbeat();
    }
  }
}
