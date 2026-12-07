import fs from "node:fs";
import { getMarshaiHome } from "./config.js";
import { extractGateProposals } from "./gate.js";
import {
  CorruptTaskMetadataError,
  getTaskPaths,
  loadTask,
  readLogTail,
} from "./store.js";
import type {
  GateWeakeningReport,
  ReviewGateDecision,
  TaskRecord,
} from "./types.js";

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
  parent_task_id?: string;
  worktree?: boolean;
  worktree_path: string | null;
  duration_ms?: number;
  exit_code?: number | null;
  tokens_used?: number;
  result?: TaskRecord["result"];
  raw_last_message?: string;
  error?: string;
  review_gate?: ReviewGateDecision;
  gate_weakening?: GateWeakeningReport;
  gate_proposals?: string[];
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
}

export interface WaitTasksResult {
  timedOut: boolean;
  mode: WaitMode;
  tasks: CompactTaskOutcome[];
}

/** Returns true when a task is no longer running. */
export function isTerminalStatus(status: TaskRecord["status"]): boolean {
  return status !== "running";
}

/** Formats a token-economical task summary, omitting log_tail when clean structured output is present unless requested. */
export function formatCompactTaskOutcome(
  record: TaskRecord,
  tailLines?: number
): CompactTaskOutcome {
  let effectiveTailLines: number;
  if (tailLines !== undefined) {
    effectiveTailLines = tailLines;
  } else if (record.status === "completed" && record.result) {
    effectiveTailLines = 0;
  } else {
    effectiveTailLines = 20;
  }

  const gateProposals =
    record.kind === "review" && record.status === "completed"
      ? extractGateProposals(record.result)
      : undefined;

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
    parent_task_id: record.parentTaskId,
    worktree: record.worktree,
    worktree_path: record.worktreePath ?? null,
    duration_ms: record.durationMs,
    exit_code: record.exitCode,
    tokens_used: record.tokensUsed,
    result: record.result,
    raw_last_message: record.rawLastMessage,
    error: record.error,
    ...(record.reviewGate ? { review_gate: record.reviewGate } : {}),
    ...(record.gateWeakening?.detected
      ? { gate_weakening: record.gateWeakening }
      : {}),
    ...(gateProposals !== undefined ? { gate_proposals: gateProposals } : {}),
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

function tryReloadTask(taskId: string, home: string): TaskRecord | null {
  try {
    return loadTask(taskId, home);
  } catch (err) {
    // Allow brief transient parse races if a writer is replacing metadata concurrently.
    if (err instanceof CorruptTaskMetadataError) {
      return null;
    }
    throw err;
  }
}

/** Waits for one or more persisted MarshAI tasks to finish using fs.watch plus a low-frequency fallback timer. */
export async function waitForTasks(
  options: WaitTasksOptions
): Promise<WaitTasksResult> {
  const uniqueIds = [...new Set(options.taskIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new Error("At least one task_id is required.");
  }

  const mode: WaitMode = options.mode ?? "all";
  const timeoutMs = options.timeoutMs ?? 600_000;
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 500);
  const home = options.marshaiHome ?? getMarshaiHome();

  const records = new Map<string, TaskRecord>();
  for (const id of uniqueIds) {
    const loaded = loadTask(id, home);
    if (!loaded) {
      throw new Error(`Task not found: ${id}`);
    }
    records.set(id, loaded);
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
    tasks: uniqueIds.map((id) =>
      formatCompactTaskOutcome(records.get(id) as TaskRecord, options.tailLines)
    ),
  });

  if (isDone()) {
    return buildResult(false);
  }

  return new Promise<WaitTasksResult>((resolve) => {
    let settled = false;
    const watchers: fs.FSWatcher[] = [];
    let pollTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // Ignore already-closed watchers.
        }
      }
      if (pollTimer) {
        clearInterval(pollTimer);
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
    };

    const finish = (timedOut: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(buildResult(timedOut));
    };

    const refresh = (targetIds: string[] = uniqueIds) => {
      if (settled) {
        return;
      }
      for (const id of targetIds) {
        const current = records.get(id);
        if (current && isTerminalStatus(current.status)) {
          continue;
        }
        const reloaded = tryReloadTask(id, home);
        if (reloaded) {
          records.set(id, reloaded);
        }
      }
      if (isDone()) {
        finish(false);
      }
    };

    for (const id of uniqueIds) {
      const current = records.get(id);
      if (current && isTerminalStatus(current.status)) {
        continue;
      }
      const { taskDir } = getTaskPaths(id, home);
      try {
        const watcher = fs.watch(taskDir, () => refresh([id]));
        watcher.on("error", () => {
          // Fallback interval still refreshes state cleanly.
        });
        watchers.push(watcher);
      } catch {
        // Fallback interval handles environments without fs.watch support.
      }
    }

    pollTimer = setInterval(() => refresh(), pollIntervalMs);
    pollTimer.unref();

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        refresh();
        finish(true);
      }, timeoutMs);
      timeoutTimer.unref();
    }
  });
}
