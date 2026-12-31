import {
  captureProcessStartTime as captureFingerprint,
  inspectProcessLiveness,
  parseProcessStartFingerprint,
} from "exogent/process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getTasksRoot, loadTask, saveTask } from "./store.js";
import type { TaskRecord } from "./types.js";
import {
  assertSafeTaskId,
  readBoundedTextFile,
  resolveSafeTaskFile,
  statSafeRegularFile,
} from "./ui/safe-fs.js";

export const DEFAULT_DEAD_TASK_GRACE_MS = 15_000;
const LOCK_STALE_MS = 10_000;
const TASK_LOCK_WAIT_MS = 2_000;
const RECONCILE_LOCK_WAIT_MS = 250;
const LOCK_RETRY_INITIAL_MS = 10;
const LOCK_RETRY_MAX_MS = 50;
const LEGACY_START_BEFORE_MS = 5_000;
const LEGACY_START_AFTER_MS = 120_000;
const MAX_PARTIAL_RAW_BYTES = 256 * 1024;
const GETCONF_TIMEOUT_MS = 1_000;
const DEAD_SEEN_FILENAME = ".dead-seen";
const RECONCILE_LOCK_FILENAME = ".reconcile.lock";

export type DeadProcessReason = "exited" | "zombie" | "pid_reused" | "owner_exited";

export interface ProcessIdentity {
  alive: boolean;
  state: "running" | "exited" | "zombie";
  startedAt?: string;
  startMs?: number;
  canSignal: boolean;
}

export type RecordedProcessStatus =
  | { status: "unknown" }
  | { status: "alive_verified"; canSignal: boolean }
  | { status: "alive_unverified"; canSignal: boolean }
  | { status: "dead"; reason: DeadProcessReason };

export type ProcessProbeFn = (pid: number) => ProcessIdentity;

export function isLiveProcess(state: RecordedProcessStatus): boolean {
  return state.status === "alive_verified" || state.status === "alive_unverified";
}

export interface ReconcileOptions {
  marshaiHome: string;
  isInProcessActive?: boolean;
  targetStatus?: "failed" | "cancelled";
  reasonOverride?: string;
  graceMs?: number;
  forceImmediate?: boolean;
  nowMs?: number;
  observedDeadSinceMs?: number;
  probeFn?: ProcessProbeFn;
}

export interface ReconcileResult {
  record: TaskRecord;
  reconciled: boolean;
  liveness: RecordedProcessStatus;
}

let cachedLinuxBootTimeSec: number | null | undefined;
let cachedLinuxClkTck: number | undefined;
let cachedSelfIdentity: { pid: number; startedAt: string } | undefined;

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    // Fallback if Atomics.wait is unavailable in a constrained runtime.
  }
}

export function isValidPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}

function getLinuxBootTimeSec(): number | null {
  if (cachedLinuxBootTimeSec !== undefined) {
    return cachedLinuxBootTimeSec;
  }
  try {
    const raw = fs.readFileSync("/proc/stat", "utf8");
    const match = /^btime\s+(\d+)$/m.exec(raw);
    cachedLinuxBootTimeSec = match ? Number.parseInt(match[1]!, 10) : null;
  } catch {
    cachedLinuxBootTimeSec = null;
  }
  return cachedLinuxBootTimeSec;
}

function getLinuxClkTck(): number {
  if (cachedLinuxClkTck !== undefined) {
    return cachedLinuxClkTck;
  }
  try {
    const out = execFileSync("getconf", ["CLK_TCK"], {
      encoding: "utf8",
      timeout: GETCONF_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const parsed = Number.parseInt(out, 10);
    cachedLinuxClkTck = Number.isFinite(parsed) && parsed > 0 ? parsed : 100;
  } catch {
    cachedLinuxClkTck = 100;
  }
  return cachedLinuxClkTck;
}

// Some Linux sandboxes expose the process stat but hide the boot ID required by Exogent.
function readRestrictedLinuxStart(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end < 0) return undefined;
    const fields = stat.slice(end + 1).trim().split(/\s+/);
    const ticks = fields[19];
    if (fields[0] !== "Z" && fields[0] !== "X" && ticks && /^\d+$/.test(ticks)) {
      return `linux:${ticks}`;
    }
  } catch {
    // Missing procfs metadata alone cannot prove exit.
  }
  return undefined;
}

function processStartMs(startedAt: string): number | undefined {
  const token = parseProcessStartFingerprint(startedAt);
  if (!token) return undefined;
  if (token.platform === "darwin") return Date.parse(`${token.utc} UTC`);
  const boot = getLinuxBootTimeSec();
  if (boot === null) return undefined;
  return Math.round((boot + Number(token.ticks) / getLinuxClkTck()) * 1000);
}

// Existing MarshAI readers compare persisted task and lease fingerprints byte for byte.
function marshaiFingerprint(value: string): string {
  const token = parseProcessStartFingerprint(value);
  return token?.platform === "linux" ? `linux:${token.ticks}` : value;
}

export function probeLocalProcess(pid: number, pidStartedAt?: string): ProcessIdentity {
  if (!isValidPid(pid)) return { alive: false, state: "exited", canSignal: false };

  // An empty token skips the OS probe. A non-comparable token still yields exit and zombie evidence.
  const observed = inspectProcessLiveness(pid, pidStartedAt || "unrecorded");
  if (observed.status === "exited" || observed.status === "zombie") {
    return { alive: false, state: observed.status, canSignal: false };
  }

  // A readable fingerprint does not imply permission to signal the process.
  let canSignal = false;
  try {
    canSignal = process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") {
      return { alive: false, state: "exited", canSignal: false };
    }
  }

  const fingerprint = observed.observedStartedAt ?? readRestrictedLinuxStart(pid);
  if (!fingerprint) return { alive: true, state: "running", canSignal };
  const saved = pidStartedAt ? parseProcessStartFingerprint(pidStartedAt) : undefined;
  const bootScoped = saved?.platform === "linux" && saved.bootId;
  const startedAt = bootScoped ? observed.observedStartedAt : marshaiFingerprint(fingerprint);
  const startMs = pidStartedAt ? undefined : processStartMs(fingerprint);
  return {
    alive: true,
    state: "running",
    canSignal,
    ...(startedAt && { startedAt }),
    ...(Number.isFinite(startMs) && { startMs }),
  };
}

export function captureProcessStartTime(pid: number): string | undefined {
  if (!isValidPid(pid)) return undefined;
  const token = captureFingerprint(pid);
  return token ? marshaiFingerprint(token) : readRestrictedLinuxStart(pid);
}

/**
 * Returns the PID + OS start-time fingerprint of the current MarshAI server process.
 * Only caches once `startedAt` succeeds so a transient `ps` timeout cannot permanently poison future tasks.
 */
export function captureCurrentProcessIdentity(): { pid: number; startedAt?: string } {
  if (cachedSelfIdentity && cachedSelfIdentity.pid === process.pid) {
    return cachedSelfIdentity;
  }
  const startedAt = captureProcessStartTime(process.pid);
  if (startedAt) {
    cachedSelfIdentity = { pid: process.pid, startedAt };
    return cachedSelfIdentity;
  }
  return { pid: process.pid };
}

/**
 * Inspects whether a persisted task/owner PID is still the same live process.
 * Protects against zombie processes and OS PID reuse.
 *
 * Only exact `pidStartedAt` matches return `alive_verified` (authorizing cross-process SIGTERM/SIGKILL).
 * Legacy records without `pidStartedAt` can still detect out-of-window PID reuse as `dead (pid_reused)`,
 * but never escalate to `alive_verified`.
 */
export function inspectRecordedProcess(input: {
  pid?: number;
  pidStartedAt?: string;
  createdAt?: string;
  role?: "child" | "owner";
  probeFn?: ProcessProbeFn;
}): RecordedProcessStatus {
  if (!isValidPid(input.pid)) {
    return { status: "unknown" };
  }
  const identity = input.probeFn
    ? input.probeFn(input.pid)
    : probeLocalProcess(input.pid, input.pidStartedAt);

  if (!identity.alive) {
    return {
      status: "dead",
      reason: identity.state === "zombie" ? "zombie" : "exited",
    };
  }

  if (input.pidStartedAt && identity.startedAt) {
    if (identity.startedAt !== input.pidStartedAt) {
      return { status: "dead", reason: "pid_reused" };
    }
    return { status: "alive_verified", canSignal: identity.canSignal };
  }

  // Legacy record without pidStartedAt: detect PID reuse via OS startMs vs task createdAt,
  // while refusing to promote un-fingerprinted PIDs to `alive_verified`.
  if (!input.pidStartedAt && identity.startMs !== undefined && Number.isFinite(identity.startMs)) {
    const createdMs = input.createdAt ? Date.parse(input.createdAt) : Number.NaN;
    if (Number.isFinite(createdMs)) {
      const role = input.role ?? "child";
      const tooLate = identity.startMs > createdMs + LEGACY_START_AFTER_MS;
      // An owner MCP server may have booted hours/days before createdAt; only children have a lower bound.
      const tooEarly = role === "child" && identity.startMs < createdMs - LEGACY_START_BEFORE_MS;
      if (tooEarly || tooLate) {
        return { status: "dead", reason: "pid_reused" };
      }
    }
  }

  return { status: "alive_unverified", canSignal: identity.canSignal };
}

export function inspectTaskOwner(
  record: Pick<TaskRecord, "ownerPid" | "ownerPidStartedAt" | "createdAt">,
  probeFn?: ProcessProbeFn
): RecordedProcessStatus {
  return inspectRecordedProcess({
    pid: record.ownerPid,
    pidStartedAt: record.ownerPidStartedAt,
    createdAt: record.createdAt,
    role: "owner",
    probeFn,
  });
}

export function inspectTaskProcessState(
  record: Pick<TaskRecord, "pid" | "pidStartedAt" | "ownerPid" | "ownerPidStartedAt" | "createdAt" | "detached">,
  probeFn?: ProcessProbeFn
): RecordedProcessStatus {
  // A dedicated owner remains responsible through log drain, snapshot and lease release.
  // If it crashed, a surviving executor still prevents reconciliation.
  if (record.detached) {
    const owner = inspectTaskOwner(record, probeFn);
    if (isLiveProcess(owner)) return owner;
  }
  const childStatus = inspectRecordedProcess({
    pid: record.pid,
    pidStartedAt: record.pidStartedAt,
    createdAt: record.createdAt,
    role: "child",
    probeFn,
  });
  if (childStatus.status !== "unknown") {
    return childStatus;
  }
  if (isValidPid(record.ownerPid)) {
    const ownerStatus = inspectTaskOwner(record, probeFn);
    if (ownerStatus.status === "dead") {
      return { status: "dead", reason: "owner_exited" };
    }
  }
  return { status: "unknown" };
}

function resolveContainedTaskDir(taskId: string, marshaiHome: string): string | null {
  try {
    const safeId = assertSafeTaskId(taskId);
    const tasksRoot = getTasksRoot(marshaiHome);
    const rootStat = fs.lstatSync(tasksRoot, { throwIfNoEntry: false });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return null;
    }
    const canonicalRoot = fs.realpathSync.native(tasksRoot);
    const taskDir = path.join(canonicalRoot, safeId);
    const dirStat = fs.lstatSync(taskDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return null;
    }
    const canonicalDir = fs.realpathSync.native(taskDir);
    const rel = path.relative(canonicalRoot, canonicalDir);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    return canonicalDir;
  } catch {
    return null;
  }
}

export type TaskStateLockResult =
  | { status: "acquired"; release: () => void }
  | { status: "contended"; lockPath: string }
  | { status: "unavailable"; code?: string; error?: Error };

/** Raised when a per-task state lock remains contended by another live holder across the retry window. */
export class TaskStateLockContentionError extends Error {
  readonly taskId: string;
  readonly lockPath: string;

  constructor(taskId: string, lockPath: string) {
    super(`Task state lock for "${taskId}" remained contended (${lockPath}).`);
    this.name = "TaskStateLockContentionError";
    this.taskId = taskId;
    this.lockPath = lockPath;
  }
}

function isPositivePid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function tryRecoverStaleTaskLock(
  lockPath: string,
  existing: fs.Stats,
  lastProbe: Map<string, number>
): boolean {
  if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
    return false;
  }
  const ageMs = Math.max(0, Date.now() - existing.mtimeMs);
  let parsedPid: number | undefined;
  let parsedStartedAt: string | undefined;
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      lockPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== existing.dev || stat.ino !== existing.ino) return false;
    const raw = fs.readFileSync(fd, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
      if (isPositivePid(parsed.pid)) parsedPid = parsed.pid;
      if (typeof parsed.startedAt === "string" && parsed.startedAt.trim()) {
        parsedStartedAt = parsed.startedAt.trim();
      }
    }
  } catch {
    // Unparseable or vanished; fall back to age check below.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  let canUnlink = false;
  if (parsedPid !== undefined) {
    if (parsedPid === process.pid) {
      if (parsedStartedAt) {
        const self = captureCurrentProcessIdentity();
        if (self.startedAt && self.startedAt !== parsedStartedAt) {
          canUnlink = true;
        }
      }
    } else {
      const probeKey = `${existing.dev}:${existing.ino}:${parsedPid}:${parsedStartedAt ?? ""}`;
      let pidExists = true;
      let permissionDenied = false;
      try {
        process.kill(parsedPid, 0);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ESRCH") {
          pidExists = false;
          canUnlink = true;
        } else if (code === "EPERM") {
          permissionDenied = true;
        } else {
          pidExists = false;
        }
      }
      if (pidExists && (!permissionDenied || parsedStartedAt !== undefined)) {
        const now = Date.now();
        const prev = lastProbe.get(probeKey);
        const shouldProbe =
          parsedStartedAt !== undefined
            ? prev === undefined || now - prev >= 500
            : ageMs > LOCK_STALE_MS && (prev === undefined || now - prev >= 500);
        if (shouldProbe) {
          lastProbe.set(probeKey, now);
          const probed = probeLocalProcess(parsedPid, parsedStartedAt);
          if (
            !probed.alive ||
            (parsedStartedAt && probed.startedAt && probed.startedAt !== parsedStartedAt)
          ) {
            canUnlink = true;
          }
        }
      }
    }
  } else if (ageMs > LOCK_STALE_MS) {
    canUnlink = true;
  }

  if (!canUnlink) return false;
  try {
    const cur = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (cur && !cur.isSymbolicLink() && cur.isFile() && cur.dev === existing.dev && cur.ino === existing.ino) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // Another process may have already recovered or replaced the lock.
  }
  return false;
}

export function acquireTaskStateLock(
  taskDir: string,
  nowMs: number,
  options?: { waitMs?: number }
): TaskStateLockResult {
  const lockPath = path.join(taskDir, RECONCILE_LOCK_FILENAME);
  const waitMs = Math.max(0, options?.waitMs ?? TASK_LOCK_WAIT_MS);
  const deadline = Date.now() + waitMs;
  const lastProbe = new Map<string, number>();
  let backoff = LOCK_RETRY_INITIAL_MS;

  for (;;) {
    let fd: number | undefined;
    let createdLock = false;
    try {
      fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      createdLock = true;
      const stat = fs.fstatSync(fd);
      const self = captureCurrentProcessIdentity();
      fs.writeFileSync(
        fd,
        JSON.stringify({
          pid: self.pid,
          ...(self.startedAt ? { startedAt: self.startedAt } : {}),
          at: nowMs,
        }),
        "utf8"
      );
      fs.closeSync(fd);
      fd = undefined;
      return {
        status: "acquired",
        release: () => {
          try {
            const cur = fs.lstatSync(lockPath, { throwIfNoEntry: false });
            if (cur && !cur.isSymbolicLink() && cur.dev === stat.dev && cur.ino === stat.ino) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            // Best-effort lock cleanup.
          }
        },
      };
    } catch (err) {
      let createdStat: fs.Stats | undefined;
      if (fd !== undefined) {
        try {
          createdStat = fs.fstatSync(fd);
        } catch {
          // Ignore fstat failure.
        }
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
      if (createdLock) {
        try {
          const cur = fs.lstatSync(lockPath, { throwIfNoEntry: false });
          if (
            cur &&
            !cur.isSymbolicLink() &&
            (!createdStat || (cur.dev === createdStat.dev && cur.ino === createdStat.ino))
          ) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Best-effort cleanup of partially created lockfile.
        }
      }
      const errno = err as NodeJS.ErrnoException;
      const code = errno.code;
      if (code !== "EEXIST") {
        return {
          status: "unavailable",
          code,
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
      const existing = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      if (existing && tryRecoverStaleTaskLock(lockPath, existing, lastProbe)) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { status: "contended", lockPath };
      }
      sleepSync(Math.min(backoff, remaining));
      backoff = Math.min(LOCK_RETRY_MAX_MS, Math.round(backoff * 1.5));
    }
  }
}

/**
 * Runs `fn` while holding the per-task state lock (shared between `TaskRunner.finishRecord()`
 * and `reconcileStaleRunningTask()` so a clean completion is never clobbered by reconciliation).
 *
 * - On `acquired`: executes `fn()` exclusively and releases the lock in `finally`.
 * - On `unavailable` (e.g. ENOSPC, EROFS, EACCES, missing taskDir): falls back to running `fn()`
 *   so storage failure handling runs identically.
 * - On `contended` (`EEXIST` held across the retry budget): fails closed by throwing
 *   `TaskStateLockContentionError` instead of executing `fn()` unlocked.
 */
export function withTaskStateLock<T>(
  taskId: string,
  marshaiHome: string,
  fn: () => T,
  options?: { waitMs?: number }
): T {
  const taskDir = resolveContainedTaskDir(taskId, marshaiHome);
  if (!taskDir) {
    return fn();
  }
  const lock = acquireTaskStateLock(taskDir, Date.now(), options);
  if (lock.status === "contended") {
    throw new TaskStateLockContentionError(taskId, lock.lockPath);
  }
  if (lock.status === "unavailable") {
    return fn();
  }
  try {
    return fn();
  } finally {
    lock.release();
  }
}

/** Removes any transient `.dead-seen` observation marker once a task reaches terminal status. */
export function clearDeadObservedMarker(taskId: string, marshaiHome: string): void {
  const taskDir = resolveContainedTaskDir(taskId, marshaiHome);
  if (!taskDir) return;
  const markerPath = path.join(taskDir, DEAD_SEEN_FILENAME);
  try {
    const stat = fs.lstatSync(markerPath, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) {
      fs.unlinkSync(markerPath);
    }
  } catch {
    // Best-effort marker cleanup.
  }
}

/**
 * Stamps or reads the first timestamp at which a dead child was observed while `ownerPid` was alive.
 * Guarantees a full `graceMs` finalization window even when stdout/stderr was silent before exit.
 */
function readOrStampDeadObservedMs(
  taskDir: string,
  nowMs: number,
  fallbackObservedMs?: number
): number {
  const markerPath = path.join(taskDir, DEAD_SEEN_FILENAME);
  try {
    const stat = fs.lstatSync(markerPath, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) {
      try {
        const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as { at?: unknown };
        if (typeof parsed.at === "number" && Number.isFinite(parsed.at)) {
          return parsed.at;
        }
      } catch {
        // Fall back to mtime.
      }
      return stat.mtimeMs;
    }
  } catch {
    // Fall through to creating marker.
  }

  let fd: number | undefined;
  try {
    fd = fs.openSync(
      markerPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
    const stamp = fallbackObservedMs ?? nowMs;
    fs.writeFileSync(fd, JSON.stringify({ at: stamp, pid: process.pid }), "utf8");
    return stamp;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      try {
        const stat = fs.lstatSync(markerPath, { throwIfNoEntry: false });
        if (stat && !stat.isSymbolicLink() && stat.isFile()) {
          return stat.mtimeMs;
        }
      } catch {
        // Ignore read error.
      }
    }
    return fallbackObservedMs ?? nowMs;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function getLatestTaskArtifactTouchMs(record: TaskRecord, marshaiHome: string): number {
  let latest = Math.max(Date.parse(record.updatedAt) || 0, Date.parse(record.createdAt) || 0);
  for (const fileName of ["output.log", "last-message.txt"] as const) {
    try {
      const safeFile = resolveSafeTaskFile(record.taskId, fileName, marshaiHome);
      const stat = safeFile ? statSafeRegularFile(safeFile) : null;
      if (stat && stat.mtimeMs > latest) {
        latest = stat.mtimeMs;
      }
    } catch {
      // Ignore unsafe/missing artifact.
    }
  }
  return latest;
}

function formatDeadTaskError(
  pid: number | undefined,
  reason: DeadProcessReason,
  targetStatus: "failed" | "cancelled"
): string {
  const pidLabel = pid !== undefined ? ` (pid ${pid})` : "";
  if (reason === "owner_exited") {
    return targetStatus === "cancelled"
      ? "Owning MarshAI server process exited before recording executor PID; reconciled stale running task as cancelled."
      : "Owning MarshAI server process exited before recording executor PID (reconciled as orphaned).";
  }
  if (targetStatus === "cancelled") {
    if (reason === "pid_reused") {
      return `Executor process${pidLabel} no longer matched recorded process identity (PID reused); reconciled stale running task as cancelled.`;
    }
    if (reason === "zombie") {
      return `Executor process${pidLabel} was defunct (zombie) without updating task status; reconciled stale running task as cancelled.`;
    }
    return `Executor process${pidLabel} had already exited without updating task status; reconciled stale running task as cancelled.`;
  }
  if (reason === "pid_reused") {
    return `Executor process${pidLabel} no longer matched recorded process identity (PID reused); reconciled stale running task as failed.`;
  }
  if (reason === "zombie") {
    return `Executor process${pidLabel} exited into defunct (zombie) state without updating task status (reconciled as orphaned).`;
  }
  return `Executor process${pidLabel} exited unexpectedly without updating task status (reconciled as orphaned).`;
}

function readSafePartialRawOutput(taskId: string, marshaiHome: string): string | undefined {
  try {
    const safeOut = resolveSafeTaskFile(taskId, "last-message.txt", marshaiHome);
    if (!safeOut) return undefined;
    const read = readBoundedTextFile(safeOut, MAX_PARTIAL_RAW_BYTES);
    const trimmed = read?.text.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Checks whether a persisted `"running"` task's process is definitively dead/orphaned
 * and atomically reconciles its `meta.json` to a terminal state (`failed` or `cancelled`).
 *
 * Safeguards:
 * - Never reconciles tasks currently owned in-process (`isInProcessActive: true`).
 * - When `ownerPid` is alive, guarantees a full `graceMs` finalization window starting from the first
 *   dead observation (`.dead-seen`) plus artifact mtimes (`output.log` / `last-message.txt`).
 * - Coordinates via `.reconcile.lock` shared with `TaskRunner.finishRecord()` so a clean completion
 *   is never clobbered by concurrent reconciliation.
 * - Verifies `taskDir`, `meta.json` non-symlink containment, and `fresh.taskId === record.taskId`.
 */
export function reconcileStaleRunningTask(
  record: TaskRecord,
  options: ReconcileOptions
): ReconcileResult {
  if (record.status !== "running") {
    return { record, reconciled: false, liveness: { status: "unknown" } };
  }
  if (options.isInProcessActive) {
    return {
      record,
      reconciled: false,
      liveness: { status: "alive_verified", canSignal: true },
    };
  }

  const probeFn = options.probeFn;
  const liveness = inspectTaskProcessState(record, probeFn);
  if (liveness.status !== "dead") {
    return { record, reconciled: false, liveness };
  }

  const taskDir = resolveContainedTaskDir(record.taskId, options.marshaiHome);
  if (!taskDir) {
    return { record, reconciled: false, liveness };
  }

  const nowMs = options.nowMs ?? Date.now();
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_DEAD_TASK_GRACE_MS);

  if (!options.forceImmediate && graceMs > 0) {
    let ownerState: "dead" | "alive" | "unknown" = "unknown";
    if (liveness.reason === "owner_exited") {
      ownerState = "dead";
    } else if (isValidPid(record.ownerPid)) {
      const ownerStatus = inspectTaskOwner(record, probeFn);
      ownerState = ownerStatus.status === "dead" ? "dead" : "alive";
    }

    if (ownerState === "alive") {
      // Live owner may still be draining logStream and running git status in finalizeExecutionSnapshot().
      // Require a full `graceMs` window from first observing the child dead (not stale log age).
      const firstDeadMs = readOrStampDeadObservedMs(
        taskDir,
        nowMs,
        options.observedDeadSinceMs
      );
      const lastTouchMs = getLatestTaskArtifactTouchMs(record, options.marshaiHome);
      const effectiveBaseline = Math.max(firstDeadMs, lastTouchMs);
      if (nowMs - effectiveBaseline < graceMs) {
        return { record, reconciled: false, liveness };
      }
    } else if (ownerState === "unknown") {
      // Legacy task without ownerPid: allow immediate cleanup once artifact touches are older than graceMs.
      const lastTouchMs = getLatestTaskArtifactTouchMs(record, options.marshaiHome);
      if (lastTouchMs > 0 && nowMs - lastTouchMs < graceMs) {
        return { record, reconciled: false, liveness };
      }
    }
  }

  // Verify meta.json itself is a regular non-symlink file inside the contained taskDir.
  const safeMetaPath = resolveSafeTaskFile(record.taskId, "meta.json", options.marshaiHome);
  if (!safeMetaPath) {
    return { record, reconciled: false, liveness };
  }

  const targetStatus = options.targetStatus ?? "failed";
  const lock = acquireTaskStateLock(taskDir, nowMs, { waitMs: RECONCILE_LOCK_WAIT_MS });
  if (lock.status !== "acquired") {
    try {
      const latest = loadTask(record.taskId, options.marshaiHome);
      if (latest && latest.status !== "running") {
        return { record: latest, reconciled: false, liveness };
      }
    } catch {
      // Ignore transient parse race.
    }
    return { record, reconciled: false, liveness };
  }

  try {
    let fresh: TaskRecord | null = null;
    try {
      fresh = loadTask(record.taskId, options.marshaiHome);
    } catch {
      fresh = null;
    }
    if (!fresh || fresh.taskId !== record.taskId) {
      return { record, reconciled: false, liveness };
    }
    if (fresh.status !== "running") {
      clearDeadObservedMarker(record.taskId, options.marshaiHome);
      return { record: fresh, reconciled: false, liveness };
    }

    const recheck = inspectTaskProcessState(fresh, probeFn);
    if (recheck.status !== "dead") {
      return { record: fresh, reconciled: false, liveness: recheck };
    }

    const nowIso = new Date(nowMs).toISOString();
    const createdMs = Date.parse(fresh.createdAt);
    const partialRaw = fresh.rawLastMessage ?? readSafePartialRawOutput(fresh.taskId, options.marshaiHome);
    const updated: TaskRecord = {
      ...fresh,
      status: targetStatus,
      ...(targetStatus === "failed" && fresh.sessionId ? { recoverable: true } : {}),
      updatedAt: nowIso,
      completedAt: nowIso,
      durationMs: Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : fresh.durationMs,
      ...(partialRaw !== undefined ? { rawLastMessage: partialRaw } : {}),
      error:
        options.reasonOverride ??
        formatDeadTaskError(fresh.pid, recheck.reason, targetStatus),
    };

    try {
      saveTask(updated, options.marshaiHome);
      clearDeadObservedMarker(fresh.taskId, options.marshaiHome);
    } catch (err) {
      console.error(
        `[marshai] failed to persist reconciled status for task "${fresh.taskId}": ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    return { record: updated, reconciled: true, liveness: recheck };
  } finally {
    lock.release();
  }
}
