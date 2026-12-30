import crypto from "node:crypto";
import type {
  CreateTaskOptions,
  TaskStore,
} from "@modelcontextprotocol/sdk/experimental/tasks";
import type { Request, RequestId, Result, Task } from "@modelcontextprotocol/sdk/types.js";

const DEFAULT_TASK_TTL_MS = 60 * 60 * 1000; // 1 hour
const MIN_TASK_TTL_MS = 1_000;
const MAX_TASK_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_POLL_INTERVAL_MS = 250;
const MAX_STORED_TASKS = 500;
const LIST_PAGE_SIZE = 20;

export class McpTaskCapacityError extends Error {
  constructor() {
    super(`MCP task capacity reached (${MAX_STORED_TASKS} active tasks). Retry after a task finishes or expires.`);
  }
}

interface StoredMcpTask {
  task: Task;
  request: Request;
  requestId: RequestId;
  sessionId?: string;
  augmented: boolean;
  result?: Result;
  cancelHandler?: () => Promise<void> | void;
  cleanupTimer?: NodeJS.Timeout;
  expiresAt?: number;
}

function isTerminalMcpStatus(status: Task["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function clampTtl(requested: number | null | undefined): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return DEFAULT_TASK_TTL_MS;
  }
  return Math.max(MIN_TASK_TTL_MS, Math.min(MAX_TASK_TTL_MS, Math.round(requested)));
}

function requestHasTaskParam(request: Request): boolean {
  const params = request.params;
  if (!params || typeof params !== "object") return false;
  const candidate = (params as Record<string, unknown>).task;
  return Boolean(candidate && typeof candidate === "object");
}

/**
 * Bounded, unref'd MCP Tasks store bridging standard MCP Tasks (`tasks/get`, `tasks/result`,
 * `tasks/list`, `tasks/cancel`) to MarshAI's `TaskRunner` with zero impact on non-Tasks callers:
 * - Non-task-augmented calls (`params.task` absent) are flagged `augmented: false`, hidden from
 *   `tasks/list`, exempt from TTL & overflow eviction while in flight, and deleted immediately
 *   upon `getTaskResult()` (or `deleteTask()` on throw).
 * - Task-augmented calls (`params.task` present) support real cancellation forwarding into
 *   `runner.cancel()` and automatic `.unref()` TTL eviction so Node exits cleanly.
 */
export class MarshaiMcpTaskStore implements TaskStore {
  private readonly entries = new Map<string, StoredMcpTask>();

  private lookup(taskId: string, sessionId?: string): StoredMcpTask | undefined {
    const stored = this.entries.get(taskId);
    if (
      stored &&
      sessionId !== undefined &&
      stored.sessionId !== undefined &&
      stored.sessionId !== sessionId
    ) {
      return undefined;
    }
    return stored;
  }

  private scheduleCleanup(stored: StoredMcpTask): void {
    if (!stored.augmented) return;
    if (stored.cleanupTimer) {
      clearTimeout(stored.cleanupTimer);
      stored.cleanupTimer = undefined;
    }
    const ttl = stored.task.ttl;
    if (typeof ttl !== "number" || ttl <= 0) return;
    stored.expiresAt = Date.now() + ttl;
    const timer = setTimeout(() => {
      this.entries.delete(stored.task.taskId);
    }, ttl);
    timer.unref?.();
    stored.cleanupTimer = timer;
  }

  private ensureTaskCapacity(): void {
    if (this.entries.size < MAX_STORED_TASKS) return;
    const now = Date.now();
    let augmentedCount = 0;
    let terminalId: string | undefined;
    for (const [id, entry] of this.entries) {
      if (!entry.augmented) continue;
      // Cleanup timers may still be queued when a burst of requests reaches the cap.
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.deleteTask(id);
        continue;
      }
      augmentedCount++;
      if (isTerminalMcpStatus(entry.task.status)) terminalId ??= id;
    }
    if (augmentedCount < MAX_STORED_TASKS) return;
    if (!terminalId) throw new McpTaskCapacityError();
    this.deleteTask(terminalId);
  }

  isTaskAugmented(taskId: string): boolean {
    return this.entries.get(taskId)?.augmented === true;
  }

  deleteTask(taskId: string): void {
    const stored = this.entries.get(taskId);
    if (!stored) return;
    if (stored.cleanupTimer) clearTimeout(stored.cleanupTimer);
    this.entries.delete(taskId);
  }

  registerCancelHandler(taskId: string, handler: () => Promise<void> | void): void {
    const stored = this.entries.get(taskId);
    if (!stored) return;
    if (stored.task.status === "cancelled") {
      void Promise.resolve(handler()).catch(() => undefined);
      return;
    }
    stored.cancelHandler = handler;
  }

  /**
   * Stores a terminal `completed` or `failed` result only if the task still exists and has not
   * already reached a terminal state (e.g. cancelled via `tasks/cancel`). Returns true when stored.
   */
  async completeIfNonTerminal(
    taskId: string,
    status: "completed" | "failed",
    result: Result,
    sessionId?: string
  ): Promise<boolean> {
    const stored = this.lookup(taskId, sessionId);
    if (!stored || isTerminalMcpStatus(stored.task.status)) {
      return false;
    }
    await this.storeTaskResult(taskId, status, result, sessionId);
    return true;
  }

  /**
   * Transitions a non-terminal task to `cancelled` with an explicit outcome payload (e.g. when
   * cancelled externally via `marshai_cancel` or the MarshAI Dashboard). Returns true when updated.
   */
  async cancelIfNonTerminal(
    taskId: string,
    statusMessage: string,
    result: Result,
    sessionId?: string
  ): Promise<boolean> {
    const stored = this.lookup(taskId, sessionId);
    if (!stored || isTerminalMcpStatus(stored.task.status)) {
      return false;
    }
    stored.result = result;
    stored.cancelHandler = undefined;
    stored.task.status = "cancelled";
    stored.task.statusMessage = statusMessage;
    stored.task.lastUpdatedAt = new Date().toISOString();
    this.scheduleCleanup(stored);
    return true;
  }

  async createTask(
    taskParams: CreateTaskOptions,
    requestId: RequestId,
    request: Request,
    sessionId?: string
  ): Promise<Task> {
    const augmented = requestHasTaskParam(request);
    if (augmented) {
      this.ensureTaskCapacity();
    }
    const taskId = `mcp_${crypto.randomBytes(12).toString("hex")}`;
    const actualTtl = augmented ? clampTtl(taskParams.ttl) : null;
    const createdAt = new Date().toISOString();
    const task: Task = {
      taskId,
      status: "working",
      ttl: actualTtl,
      createdAt,
      lastUpdatedAt: createdAt,
      pollInterval: taskParams.pollInterval ?? DEFAULT_POLL_INTERVAL_MS,
    };

    const stored: StoredMcpTask = {
      task,
      request,
      requestId,
      sessionId,
      augmented,
    };
    this.entries.set(taskId, stored);
    if (augmented) {
      this.scheduleCleanup(stored);
    }
    return { ...task };
  }

  async getTask(taskId: string, sessionId?: string): Promise<Task | null> {
    const stored = this.lookup(taskId, sessionId);
    return stored ? { ...stored.task } : null;
  }

  async storeTaskResult(
    taskId: string,
    status: "completed" | "failed",
    result: Result,
    sessionId?: string
  ): Promise<void> {
    const stored = this.lookup(taskId, sessionId);
    if (!stored) {
      throw new Error(`Task with ID ${taskId} not found`);
    }
    if (isTerminalMcpStatus(stored.task.status)) {
      throw new Error(
        `Cannot store result for task ${taskId} in terminal status '${stored.task.status}'.`
      );
    }
    stored.result = result;
    stored.task.status = status;
    stored.task.lastUpdatedAt = new Date().toISOString();
    stored.cancelHandler = undefined;
    this.scheduleCleanup(stored);
  }

  async getTaskResult(taskId: string, sessionId?: string): Promise<Result> {
    const stored = this.lookup(taskId, sessionId);
    if (!stored) {
      throw new Error(`Task with ID ${taskId} not found`);
    }
    if (!stored.result) {
      throw new Error(`Task ${taskId} has no result stored`);
    }
    const result = stored.result;
    // Evict ephemeral non-augmented entries immediately after returning to handleAutomaticTaskPolling.
    if (!stored.augmented) {
      if (stored.cleanupTimer) clearTimeout(stored.cleanupTimer);
      this.entries.delete(taskId);
    }
    return result;
  }

  async updateTaskStatus(
    taskId: string,
    status: Task["status"],
    statusMessage?: string,
    sessionId?: string
  ): Promise<void> {
    const stored = this.lookup(taskId, sessionId);
    if (!stored) {
      throw new Error(`Task with ID ${taskId} not found`);
    }
    if (isTerminalMcpStatus(stored.task.status)) {
      throw new Error(
        `Cannot update task ${taskId} from terminal status '${stored.task.status}' to '${status}'.`
      );
    }
    stored.task.status = status;
    if (statusMessage !== undefined) {
      stored.task.statusMessage = statusMessage;
    }
    stored.task.lastUpdatedAt = new Date().toISOString();

    if (status === "cancelled") {
      if (!stored.result) {
        stored.result = {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "cancelled",
                  message: statusMessage ?? "Task cancelled by client.",
                },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
      const handler = stored.cancelHandler;
      stored.cancelHandler = undefined;
      if (handler) {
        void Promise.resolve(handler()).catch(() => undefined);
      }
    }

    if (isTerminalMcpStatus(status)) {
      this.scheduleCleanup(stored);
    }
  }

  async listTasks(
    cursor?: string,
    sessionId?: string
  ): Promise<{ tasks: Task[]; nextCursor?: string }> {
    // Only expose real task-augmented entries in tasks/list (hide ephemeral non-augmented calls).
    const allIds = [...this.entries.entries()]
      .filter(([, entry]) => entry.augmented && this.lookup(entry.task.taskId, sessionId) !== undefined)
      .map(([id]) => id);

    let startIndex = 0;
    if (cursor) {
      const idx = allIds.indexOf(cursor);
      if (idx < 0) {
        throw new Error(`Invalid cursor: ${cursor}`);
      }
      startIndex = idx + 1;
    }
    const pageIds = allIds.slice(startIndex, startIndex + LIST_PAGE_SIZE);
    const tasks = pageIds.map((id) => ({ ...this.entries.get(id)!.task }));
    const nextCursor =
      startIndex + LIST_PAGE_SIZE < allIds.length ? pageIds[pageIds.length - 1] : undefined;
    return { tasks, nextCursor };
  }

  cleanup(): void {
    for (const stored of this.entries.values()) {
      if (stored.cleanupTimer) {
        clearTimeout(stored.cleanupTimer);
      }
    }
    this.entries.clear();
  }
}
