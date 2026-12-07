import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "./config.js";
import type { TaskPaths, TaskRecord } from "./types.js";

/** Returns the directory where task metadata and logs are stored. */
export function getTasksRoot(marshaiHome = getMarshaiHome()): string {
  return path.join(marshaiHome, "tasks");
}

/** Generates a sortable unique task identifier. */
export function createTaskId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const suffix = crypto.randomBytes(3).toString("hex");
  return `tsk_${stamp}_${suffix}`;
}

/** Computes file paths for a task directory. */
export function getTaskPaths(
  taskId: string,
  marshaiHome = getMarshaiHome()
): TaskPaths {
  const taskDir = path.join(getTasksRoot(marshaiHome), taskId);
  return {
    taskDir,
    metaPath: path.join(taskDir, "meta.json"),
    logPath: path.join(taskDir, "output.log"),
    outputPath: path.join(taskDir, "last-message.txt"),
  };
}

/** Creates the task directory on disk and returns its paths. */
export function createTaskDir(
  taskId: string,
  marshaiHome = getMarshaiHome()
): TaskPaths {
  const paths = getTaskPaths(taskId, marshaiHome);
  fs.mkdirSync(paths.taskDir, { recursive: true });
  return paths;
}

/** Writes task metadata atomically via a temporary file rename. */
export function saveTask(
  record: TaskRecord,
  marshaiHome = getMarshaiHome()
): void {
  const paths = createTaskDir(record.taskId, marshaiHome);
  const tmpPath = `${paths.metaPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, paths.metaPath);
}

/** Loads a single task record by ID, or returns null if not found. */
export function loadTask(
  taskId: string,
  marshaiHome = getMarshaiHome()
): TaskRecord | null {
  const { metaPath } = getTaskPaths(taskId, marshaiHome);
  if (!fs.existsSync(metaPath)) {
    return null;
  }
  const raw = fs.readFileSync(metaPath, "utf8");
  return JSON.parse(raw) as TaskRecord;
}

/** Lists recent tasks ordered from newest to oldest. */
export function listTasks(
  limit = 20,
  marshaiHome = getMarshaiHome()
): TaskRecord[] {
  const root = getTasksRoot(marshaiHome);
  if (!fs.existsSync(root)) {
    return [];
  }
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const records: TaskRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const record = loadTask(entry.name, marshaiHome);
    if (record) {
      records.push(record);
    }
  }
  records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return records.slice(0, Math.max(0, limit));
}

/** Reads the last N lines of a task log file safely. */
export function readLogTail(logPath: string, lines = 40): string {
  if (!fs.existsSync(logPath) || lines <= 0) {
    return "";
  }
  const content = fs.readFileSync(logPath, "utf8");
  if (!content) {
    return "";
  }
  const split = content.replace(/\r\n/g, "\n").split("\n");
  if (split.at(-1) === "") {
    split.pop();
  }
  return split.slice(-lines).join("\n");
}
