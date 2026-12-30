import fs from "node:fs";
import { getMarshaiHome } from "./config.js";
import {
  DEFAULT_DEAD_TASK_GRACE_MS,
  inspectTaskProcessState,
  isLiveProcess,
  reconcileStaleRunningTask,
  type ProcessProbeFn,
} from "./liveness.js";
import {
  CorruptTaskMetadataError,
  getTaskPaths,
  loadTask,
  readLogTail,
} from "./store.js";
import type { GitSnapshot, TaskRecord } from "./types.js";
import { MAX_TIMER_MS, scheduleTimeout } from "./timers.js";

export type WaitMode = "all" | "any";

export interface CompactTaskOutcome {
  task_id: string;
  kind: TaskRecord["kind"];
  status: TaskRecord["status"];
  executor: string;
  adapter: TaskRecord["adapter"];
  model?: string;
  effort?: TaskRecord["effort"];
  cwd: string;
  session_id?: string;
  is_active?: boolean;
  recoverable?: boolean;
  hint?: string;
  parent_task_id?: string;
  worktree?: boolean;
  worktree_path: string | null;
  worktree_path_verified?: boolean;
  reported_worktree_path?: string;
  worktree_setup?: TaskRecord["worktreeSetup"];
  git_snapshot?: GitSnapshot;
  duration_ms?: number;
  exit_code?: number | null;
  tokens_used?: number;
  result?: TaskRecord["result"];
  raw_last_message?: string;
  error?: string;
  log_path: string;
  log_tail?: string;
}

export interface WaitTasksOptions {
  taskIds: string[];
  mode?: WaitMode;
  timeoutMs?: number;
  pollIntervalMs?: number;
  marshaiHome?: string;
  tailLines?: number;
  includeRaw?: boolean;
  staleGraceMs?: number;
  probeFn?: ProcessProbeFn;
}

export interface WaitTasksResult {
  timedOut: boolean;
  mode: WaitMode;
  tasks: CompactTaskOutcome[];
}

export interface WorktreeVisibilitySummary {
  worktree_path: string | null;
  worktree_path_verified?: boolean;
  reported_worktree_path?: string;
  worktree_setup?: TaskRecord["worktreeSetup"];
}

/** Formats worktree visibility across CLI and MCP surfaces, exposing worktree_path only when verified. */
export function formatWorktreeVisibility(
  record: Pick<TaskRecord, "worktree" | "worktreePath" | "worktreePathVerified" | "worktreeSetup">
): WorktreeVisibilitySummary {
  if (!record.worktree) {
    return {
      worktree_path: record.worktreePath ?? null,
    };
  }
  const verified =
    record.worktreePathVerified === true && Boolean(record.worktreePath);
  return {
    worktree_path: verified ? record.worktreePath! : null,
    worktree_path_verified: verified,
    ...(record.worktreeSetup ? { worktree_setup: record.worktreeSetup } : {}),
    ...(!verified && record.worktreePath
      ? { reported_worktree_path: record.worktreePath }
      : {}),
  };
}

export function isTerminalStatus(status: TaskRecord["status"]): boolean {
  return status !== "running";
}

/** Returns true when the task completed cleanly with a parsed completed structured result and no error. */
export function isCleanStructuredCompletion(
  record: Pick<TaskRecord, "status" | "result" | "error">
): boolean {
  return (
    record.status === "completed" &&
    Boolean(record.result) &&
    record.result?.status === "completed" &&
    !record.error
  );
}

/**
 * Resolves raw_last_message under MarshAI's Context Firewall:
 * omitted on clean structured completions unless includeRaw is true,
 * and automatically included when structured output is missing or non-completed/errored.
 */
export function resolveVisibleRawLastMessage(
  record: Pick<
    TaskRecord,
    "status" | "result" | "error" | "rawLastMessage" | "outputPath"
  >,
  includeRaw?: boolean
): string | undefined {
  if (includeRaw === false) {
    return undefined;
  }
  if (includeRaw !== true && isCleanStructuredCompletion(record)) {
    return undefined;
  }
  if (record.rawLastMessage && record.rawLastMessage.trim().length > 0) {
    return record.rawLastMessage;
  }
  if (includeRaw === true && record.outputPath) {
    try {
      if (!fs.lstatSync(record.outputPath).isFile()) return undefined;
      const raw = fs.readFileSync(record.outputPath, "utf8").trim();
      return raw.length > 0 ? raw : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function formatRecovery(record: TaskRecord) {
  return record.status === "failed" && record.recoverable && record.sessionId
    ? { recoverable: true, hint: `Task interrupted. Use marshai_resume with task_id "${record.taskId}" and a follow-up prompt.` }
    : {};
}

/** Formats a token-economical task summary, omitting log_tail and raw_last_message on clean structured completions unless requested. */
export function formatCompactTaskOutcome(
  record: TaskRecord,
  tailLines?: number,
  includeRaw?: boolean
): CompactTaskOutcome {
  let effectiveTailLines: number;
  if (tailLines !== undefined) {
    effectiveTailLines = tailLines;
  } else if (isCleanStructuredCompletion(record)) {
    effectiveTailLines = 0;
  } else {
    effectiveTailLines = 20;
  }

  const visibleRaw = resolveVisibleRawLastMessage(record, includeRaw);

  const outcome: CompactTaskOutcome = {
    task_id: record.taskId,
    kind: record.kind,
    status: record.status,
    executor: record.executor,
    adapter: record.adapter,
    model: record.model,
    effort: record.effort,
    cwd: record.cwd,
    session_id: record.sessionId,
    ...formatRecovery(record),
    parent_task_id: record.parentTaskId,
    worktree: record.worktree,
    ...formatWorktreeVisibility(record),
    ...(record.gitSnapshot ? { git_snapshot: record.gitSnapshot } : {}),
    duration_ms: record.durationMs,
    exit_code: record.exitCode,
    tokens_used: record.tokensUsed,
    result: record.result,
    ...(visibleRaw !== undefined ? { raw_last_message: visibleRaw } : {}),
    error: record.error,
    log_path: record.logPath,
  };

  if (effectiveTailLines > 0) {
    const tail = readLogTail(record.logPath, effectiveTailLines);
    if (tail) {
      outcome.log_tail = tail;
    }
  }

  return outcome;
}

const MAX_MISSED_POLLS = 3;

/** Waits for one or more persisted MarshAI tasks to finish using fs.watch plus a low-frequency fallback timer. */
export async function waitForTasks(
  options: WaitTasksOptions
): Promise<WaitTasksResult> {
  const uniqueIds = [...new Set(options.taskIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new Error("At least one task_id is required.");
  }

  const mode: WaitMode = options.mode ?? "all";
  const timeoutMs = options.timeoutMs ?? 0;
  const pollIntervalMs = Math.min(MAX_TIMER_MS, Math.max(25, options.pollIntervalMs ?? 500));
  const staleGraceMs = options.staleGraceMs ?? DEFAULT_DEAD_TASK_GRACE_MS;
  const home = options.marshaiHome ?? getMarshaiHome();

  const observedDeadAt = new Map<string, number>();
  const maybeReconcile = (rec: TaskRecord): TaskRecord => {
    if (isTerminalStatus(rec.status)) {
      observedDeadAt.delete(rec.taskId);
      return rec;
    }
    const res = reconcileStaleRunningTask(rec, {
      marshaiHome: home,
      graceMs: staleGraceMs,
      observedDeadSinceMs: observedDeadAt.get(rec.taskId),
      probeFn: options.probeFn,
    });
    if (res.liveness.status === "dead" && res.record.status === "running") {
      if (!observedDeadAt.has(rec.taskId)) {
        observedDeadAt.set(rec.taskId, Date.now());
      }
    } else if (res.record.status !== "running") {
      observedDeadAt.delete(rec.taskId);
    }
    return res.record;
  };

  const records = new Map<string, TaskRecord>();
  for (const id of uniqueIds) {
    const loaded = loadTask(id, home);
    if (!loaded) {
      throw new Error(`Task not found: ${id}`);
    }
    records.set(id, maybeReconcile(loaded));
  }

  const isDone = (): boolean => {
    const values = [...records.values()];
    return mode === "any"
      ? values.some((r) => isTerminalStatus(r.status))
      : values.every((r) => isTerminalStatus(r.status));
  };

  const buildResult = (timedOut: boolean): WaitTasksResult => ({
    timedOut,
    mode,
    tasks: uniqueIds.map((id) => {
      const record = records.get(id)!;
      const task = formatCompactTaskOutcome(record, options.tailLines, options.includeRaw);
      if (record.detached && record.status === "running") {
        task.is_active = isLiveProcess(inspectTaskProcessState(record, options.probeFn));
      }
      return task;
    }),
  });

  if (isDone()) {
    return buildResult(false);
  }

  const missedPolls = new Map<string, number>();
  type RefreshSource = "watch" | "poll" | "timeout";
  const reload = (id: string, source: RefreshSource) => {
    // One metadata replacement can produce many watch events. Only consecutive
    // poll misses consume retries, and a deadline must never return stale state.
    const misses = (missedPolls.get(id) ?? 0) + 1;
    const retry = source === "watch" || (source === "poll" && misses < MAX_MISSED_POLLS);
    let record: TaskRecord | null = null;
    try {
      record = loadTask(id, home);
    } catch (err) {
      const transient = err instanceof CorruptTaskMetadataError || (err as NodeJS.ErrnoException)?.code === "ENOENT";
      if (!retry || !transient) throw err;
    }
    if (record) {
      missedPolls.delete(id);
      records.set(id, maybeReconcile(record));
    } else if (!retry) {
      throw new Error(`Task not found: ${id}`);
    } else if (source === "poll") {
      missedPolls.set(id, misses);
    }
  };

  const watchers: fs.FSWatcher[] = [];
  let pollTimer: NodeJS.Timeout | undefined;
  let cancelTimeout: (() => void) | undefined;
  try {
    const timedOut = await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const refresh = (source: RefreshSource, targetIds = uniqueIds) => {
        if (settled) return;
        try {
          for (const id of targetIds) {
            if (!isTerminalStatus(records.get(id)!.status)) reload(id, source);
          }
          const done = isDone();
          if (done || source === "timeout") {
            settled = true;
            resolve(!done);
          }
        } catch (err) {
          settled = true;
          reject(err);
        }
      };

      for (const id of uniqueIds) {
        if (isTerminalStatus(records.get(id)!.status)) continue;
        const { taskDir } = getTaskPaths(id, home);
        try {
          const watcher = fs.watch(taskDir, () => refresh("watch", [id]));
          watchers.push(watcher);
          watcher.on("error", () => {});
        } catch {
          // Fallback interval handles environments without fs.watch support.
        }
      }

      // Keep standalone CLI waits alive even when every filesystem watcher fails.
      pollTimer = setInterval(() => refresh("poll"), pollIntervalMs);
      if (timeoutMs > 0) {
        cancelTimeout = scheduleTimeout(() => refresh("timeout"), timeoutMs, { ref: false });
      }
    });
    return buildResult(timedOut);
  } finally {
    clearInterval(pollTimer);
    cancelTimeout?.();
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore already-closed watchers.
      }
    }
  }
}
