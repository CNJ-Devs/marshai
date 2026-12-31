import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CommanderAttributionSchema, LegionIdSchema, updateCommanderIndex } from "./commanders.js";
import { AdapterKindSchema, getMarshaiHome } from "./config.js";
import { StructuredTaskResultSchema } from "./schema.js";
import { assertSafeTaskId, resolveSafeTaskFile } from "./ui/safe-fs.js";
import type { TaskPaths, TaskRecord } from "./types.js";

export { StructuredTaskResultSchema };

const SessionOwnerSchema = z.object({
  accountScope: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  executionMode: z.literal("session").optional(),
  binding: z.object({
    agentId: z.string().min(1),
    transport: z.enum(["acp-v1", "claude-stream-json", "codex-app-server", "oneshot"]),
    source: z.enum(["profile", "launch", "acpBridge"]),
    sessionId: z.string().min(1),
    scope: z.string().min(1),
  }).optional(),
  command: z.string().min(1),
  env: z.record(z.string(), z.string()),
});

const GitSnapshotSchema = z.object({
  base_commit: z.string().optional(),
  head_commit: z.string().optional(),
  has_uncommitted_changes: z.boolean().optional(),
});

const TaskOwnership = z.object({
  commander: CommanderAttributionSchema.optional(),
  legionId: LegionIdSchema.optional(),
});

export const TaskRecordSchema = TaskOwnership.extend({
  taskId: z.string().min(1),
  kind: z.enum(["run", "resume", "review"]),
  executor: z.string().min(1),
  adapter: AdapterKindSchema,
  model: z.string().optional(),
  effort: z
    .enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
    .optional(),
  cwd: z.string().min(1),
  status: z.enum(["running", "completed", "failed", "cancelled", "timed_out"]),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().optional(),
  durationMs: z.number().optional(),
  exitCode: z.number().int().nullable().optional(),
  sessionId: z.string().optional(),
  sessionOwner: SessionOwnerSchema.optional(),
  parentTaskId: z.string().optional(),
  worktree: z.boolean().optional(),
  worktreePath: z.string().nullable().optional(),
  worktreePathVerified: z.boolean().optional(),
  worktreeSetup: z.object({
    status: z.enum(["untrusted", "completed"]),
    warning: z.string().optional(),
  }).optional(),
  gitSnapshot: GitSnapshotSchema.optional(),
  logPath: z.string().min(1),
  outputPath: z.string().min(1),
  result: StructuredTaskResultSchema.optional(),
  rawLastMessage: z.string().optional(),
  error: z.string().optional(),
  tokensUsed: z.number().optional(),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
  useOutputSchema: z.boolean().optional(),
  promptPreview: z.string().optional(),
  pid: z.number().int().positive().optional(),
  pidStartedAt: z.string().min(1).optional(),
  ownerPid: z.number().int().positive().optional(),
  ownerPidStartedAt: z.string().min(1).optional(),
  detached: z.boolean().optional(),
  recoverable: z.boolean().optional(),
});

export interface CorruptTaskEntry {
  taskId: string;
  metaPath: string;
  error: string;
}

/** Raised when a persisted task's meta.json fails JSON parsing or schema validation. */
export class CorruptTaskMetadataError extends Error {
  readonly taskId: string;
  readonly metaPath: string;
  readonly causeMessage: string;

  constructor(taskId: string, metaPath: string, causeMessage: string) {
    super(
      `Task metadata for "${taskId}" is corrupt (${metaPath}): ${causeMessage}`
    );
    this.name = "CorruptTaskMetadataError";
    this.taskId = taskId;
    this.metaPath = metaPath;
    this.causeMessage = causeMessage;
  }
}

export function getTasksRoot(marshaiHome = getMarshaiHome()): string {
  const home = fs.lstatSync(path.resolve(marshaiHome), { throwIfNoEntry: false });
  if (home && !home.isDirectory()) throw new Error("Refusing unsafe MARSHAI_HOME.");
  return path.join(marshaiHome, "tasks");
}

export function createTaskId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const suffix = crypto.randomBytes(3).toString("hex");
  return `tsk_${stamp}_${suffix}`;
}

export function getTaskPaths(
  taskId: string,
  marshaiHome = getMarshaiHome()
): TaskPaths {
  const taskDir = path.join(getTasksRoot(marshaiHome), assertSafeTaskId(taskId));
  return {
    taskDir,
    metaPath: path.join(taskDir, "meta.json"),
    logPath: path.join(taskDir, "output.log"),
    outputPath: path.join(taskDir, "last-message.txt"),
  };
}

export function getPromptPath(
  taskId: string,
  marshaiHome = getMarshaiHome()
): string {
  return path.join(getTaskPaths(taskId, marshaiHome).taskDir, "prompt.txt");
}

/** Extracts a concise single-line title preview from a raw task prompt. */
export function derivePromptPreview(prompt: string, maxLen = 160): string {
  const lines = prompt.replace(/\r\n/g, "\n").split("\n");
  let chosen = "";
  for (const rawLine of lines) {
    const cleaned = rawLine
      .trim()
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s+/, "")
      .replace(/^[-*]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    // Skip pure divider lines or generic MarshAI boilerplate headers.
    if (/^[-=*_`]{3,}$/.test(cleaned)) continue;
    if (/^\[MarshAI Executor Context:/i.test(cleaned)) continue;
    chosen = cleaned;
    break;
  }
  if (!chosen) return "";
  return chosen.length > maxLen ? `${chosen.slice(0, maxLen - 1).trimEnd()}…` : chosen;
}

/** Writes the task's unwrapped prompt atomically inside its task directory. */
export function saveTaskPrompt(
  taskId: string,
  prompt: string,
  marshaiHome = getMarshaiHome()
): void {
  const paths = createTaskDir(taskId, marshaiHome);
  const promptPath = path.join(paths.taskDir, "prompt.txt");
  const tmpPath = `${promptPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, prompt, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmpPath, promptPath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup after failed write or rename.
      }
    }
  }
}

export function createTaskDir(
  taskId: string,
  marshaiHome = getMarshaiHome()
): TaskPaths {
  const paths = getTaskPaths(taskId, marshaiHome);
  for (const dir of [path.dirname(paths.taskDir), paths.taskDir]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Refusing unsafe task directory: ${dir}`);
  }
  return paths;
}

/** Writes task metadata atomically via a temporary file rename. */
export function saveTask(
  record: TaskRecord,
  marshaiHome = getMarshaiHome()
): void {
  TaskOwnership.parse(record);
  const paths = createTaskDir(record.taskId, marshaiHome);
  const tmpPath = `${paths.metaPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmpPath, paths.metaPath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup after failed write or rename.
      }
    }
  }
  updateCommanderIndex(marshaiHome, "tasks", record.taskId, loadTask);
}

export function discardUnstartedTask(paths: TaskPaths): void {
  const home = path.dirname(path.dirname(paths.taskDir));
  const taskId = path.basename(paths.taskDir);
  if (getTaskPaths(taskId, home).taskDir !== paths.taskDir) throw new Error("Invalid task directory.");
  const published = resolveSafeTaskFile(taskId, "meta.json", home);
  fs.rmSync(paths.taskDir, { recursive: true, force: true });
  if (published) updateCommanderIndex(home, "tasks", taskId, loadTask);
}

/** Loads and validates a single task record by ID, or returns null if absent. */
export function loadTask(
  taskId: string,
  marshaiHome = getMarshaiHome()
): TaskRecord | null {
  const metaPath = resolveSafeTaskFile(taskId, "meta.json", marshaiHome);
  if (!metaPath) return null;
  const raw = fs.readFileSync(metaPath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new CorruptTaskMetadataError(
      taskId,
      metaPath,
      err instanceof Error ? err.message : "Invalid JSON"
    );
  }

  const validated = TaskRecordSchema.safeParse(parsedJson);
  if (!validated.success) {
    const summary = validated.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    throw new CorruptTaskMetadataError(taskId, metaPath, summary);
  }

  if (validated.data.taskId !== taskId) {
    throw new CorruptTaskMetadataError(taskId, metaPath, "Mismatched task ID");
  }
  const { logPath, outputPath } = getTaskPaths(taskId, marshaiHome);
  return { ...validated.data, logPath, outputPath };
}

function readAllTaskRecords(marshaiHome = getMarshaiHome()): {
  records: TaskRecord[];
  corrupt: CorruptTaskEntry[];
} {
  const root = getTasksRoot(marshaiHome);
  if (!fs.existsSync(root)) {
    return { records: [], corrupt: [] };
  }
  if (!fs.lstatSync(root).isDirectory()) throw new Error("Refusing unsafe tasks root.");
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const records: TaskRecord[] = [];
  const corrupt: CorruptTaskEntry[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    try {
      const record = loadTask(entry.name, marshaiHome);
      if (record) {
        records.push(record);
      }
    } catch (err) {
      if (err instanceof CorruptTaskMetadataError) {
        console.error(`[marshai] skipping corrupt task: ${err.message}`);
        corrupt.push({
          taskId: err.taskId,
          metaPath: err.metaPath,
          error: err.causeMessage,
        });
      } else {
        throw err;
      }
    }
  }

  records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { records, corrupt };
}

/** Lists valid recent tasks and reports any skipped corrupt task entries. */
export function listTasksDetailed(
  limit = 20,
  marshaiHome = getMarshaiHome()
): { tasks: TaskRecord[]; corrupt: CorruptTaskEntry[] } {
  const { records, corrupt } = readAllTaskRecords(marshaiHome);
  return {
    tasks: records.slice(0, Math.max(0, limit)),
    corrupt,
  };
}

export type TaskStatusCounts = Record<"all" | TaskRecord["status"], number>;

export interface TaskInventory {
  /** All valid persisted tasks ordered newest-first without a display cap. */
  tasks: TaskRecord[];
  /** All tasks whose effective status is `"running"`, ordered newest-first without a display cap. */
  runningTasks: TaskRecord[];
  /** Uncapped per-status counts across every valid persisted task. */
  statusCounts: TaskStatusCounts;
  /** Corrupt task entries skipped during the single scan. */
  corrupt: CorruptTaskEntry[];
}

/**
 * Scans all persisted tasks in a single pass without truncating to a display slice,
 * returning uncapped status counts, all active/running tasks, and the full newest-first list.
 */
export function listTaskInventory(
  marshaiHome = getMarshaiHome(),
  options?: { reconcileRunning?: (record: TaskRecord) => TaskRecord }
): TaskInventory {
  const { records, corrupt } = readAllTaskRecords(marshaiHome);
  const statusCounts: TaskStatusCounts = {
    all: records.length,
    running: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    timed_out: 0,
  };
  const runningTasks: TaskRecord[] = [];
  const tasks: TaskRecord[] = new Array(records.length);

  for (let i = 0; i < records.length; i += 1) {
    const raw = records[i]!;
    const effective =
      raw.status === "running" && options?.reconcileRunning
        ? options.reconcileRunning(raw)
        : raw;
    tasks[i] = effective;
    statusCounts[effective.status] += 1;
    if (effective.status === "running") {
      runningTasks.push(effective);
    }
  }

  return { tasks, runningTasks, statusCounts, corrupt };
}

/** Lists recent valid tasks ordered from newest to oldest. */
export function listTasks(
  limit = 20,
  marshaiHome = getMarshaiHome()
): TaskRecord[] {
  return listTasksDetailed(limit, marshaiHome).tasks;
}

const LOG_TAIL_MAX_BYTES = 512 * 1024;
const LOG_TAIL_CHUNK_BYTES = 16 * 1024;

export function readLogTail(logPath: string, lines = 40): string {
  if (lines <= 0) return "";
  let fd: number | undefined;
  try {
    const pre = fs.lstatSync(logPath, { throwIfNoEntry: false });
    if (!pre?.isFile()) return "";
    fd = fs.openSync(
      logPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== pre.dev || stat.ino !== pre.ino) return "";

    const chunks: Buffer[] = [];
    const floor = Math.max(0, stat.size - LOG_TAIL_MAX_BYTES);
    let end = stat.size;
    while (end > floor && lines > 0) {
      const start = Math.max(floor, end - LOG_TAIL_CHUNK_BYTES);
      const chunk = Buffer.allocUnsafe(end - start);
      let offset = 0;
      while (offset < chunk.length) {
        const n = fs.readSync(fd, chunk, offset, chunk.length - offset, start + offset);
        if (!n) return "";
        offset += n;
      }

      // A final LF terminates the last line without starting another one.
      let from = 0;
      for (let i = chunk.length - 1; i >= 0; i--) {
        if (chunk[i] === 0x0a && start + i !== stat.size - 1 && --lines === 0) {
          from = i + 1;
          break;
        }
      }
      chunks.push(chunk.subarray(from));
      end = start;
    }
    const tail = Buffer.concat(chunks.reverse());
    let first = 0;
    // An oversized line can cross the byte budget in the middle of a UTF-8 character.
    if (end > 0 && lines > 0) {
      while (first < tail.length && (tail[first] & 0xc0) === 0x80) first++;
    }
    return tail.toString("utf8", first).replace(/\r\n/g, "\n").replace(/\n$/, "");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return "";
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
