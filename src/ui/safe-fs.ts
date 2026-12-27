import fs from "node:fs";
import path from "node:path";
import { getTasksRoot } from "../store.js";

export type SafeTaskFileName =
  | "meta.json"
  | "output.log"
  | "last-message.txt"
  | "prompt.txt";

const ALLOWED_TASK_FILE_NAMES = new Set<string>([
  "meta.json",
  "output.log",
  "last-message.txt",
  "prompt.txt",
]);

/** Validates a single-segment task ID and rejects traversal, separators, and NUL bytes. */
export function assertSafeTaskId(taskId: string): string {
  const trimmed = taskId.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    path.basename(trimmed) !== trimmed ||
    !/^[A-Za-z0-9._-]+$/.test(trimmed)
  ) {
    throw new Error(`Invalid task_id "${taskId}".`);
  }
  return trimmed;
}

function isPathStrictlyInside(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Resolves a task artifact strictly inside `<marshaiHome>/tasks/<taskId>/`,
 * rejecting symlink roots, symlink task dirs, symlink target files, and non-regular files.
 * Never trusts paths stored inside `meta.json`.
 */
export function resolveSafeTaskFile(
  taskId: string,
  fileName: SafeTaskFileName,
  marshaiHome: string
): string | null {
  const safeId = assertSafeTaskId(taskId);
  if (!ALLOWED_TASK_FILE_NAMES.has(fileName)) {
    throw new Error(`Disallowed task artifact name: ${fileName}`);
  }

  const tasksRoot = getTasksRoot(marshaiHome);
  const rootStat = fs.lstatSync(tasksRoot, { throwIfNoEntry: false });
  if (!rootStat) {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory at tasks root: ${tasksRoot}`);
  }
  const canonicalRoot = fs.realpathSync.native(tasksRoot);

  const taskDir = path.join(canonicalRoot, safeId);
  const dirStat = fs.lstatSync(taskDir, { throwIfNoEntry: false });
  if (!dirStat) {
    return null;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory task path for "${safeId}".`);
  }
  const canonicalTaskDir = fs.realpathSync.native(taskDir);
  if (!isPathStrictlyInside(canonicalRoot, canonicalTaskDir)) {
    throw new Error(`Refusing task path outside tasks root for "${safeId}".`);
  }

  const filePath = path.join(canonicalTaskDir, fileName);
  const fileStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!fileStat) {
    return null;
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return null;
  }
  const canonicalFile = fs.realpathSync.native(filePath);
  if (!isPathStrictlyInside(canonicalTaskDir, canonicalFile)) {
    throw new Error(`Refusing file path outside task directory for "${safeId}".`);
  }
  return canonicalFile;
}

/** Returns size & mtimeMs for a regular non-symlink file, or null if missing/unsafe. */
export function statSafeRegularFile(
  filePath: string
): { size: number; mtimeMs: number } | null {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/** Opens a regular non-symlink file safely and reads up to `maxBytes` from the start. */
export function readBoundedTextFile(
  filePath: string,
  maxBytes: number
): { text: string; totalBytes: number; truncated: boolean } | null {
  let fd: number | undefined;
  try {
    const pre = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!pre || pre.isSymbolicLink() || !pre.isFile()) {
      return null;
    }
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== pre.dev || stat.ino !== pre.ino) {
      return null;
    }
    const totalBytes = stat.size;
    if (totalBytes === 0) {
      return { text: "", totalBytes: 0, truncated: false };
    }
    const readLen = Math.min(totalBytes, Math.max(0, maxBytes));
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = fs.readSync(fd, buf, offset, readLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const sliced = buf.subarray(0, offset);
    return {
      text: sliced.toString("utf8"),
      totalBytes,
      truncated: totalBytes > offset,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only descriptor.
      }
    }
  }
}

/** Opens a regular non-symlink file safely and reads a bounded byte range `[offset, offset + length)`. */
export function readFileByteRange(
  filePath: string,
  offset: number,
  length: number
): { buffer: Buffer; fileSize: number; mtimeMs: number } | null {
  let fd: number | undefined;
  try {
    const pre = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!pre || pre.isSymbolicLink() || !pre.isFile()) {
      return null;
    }
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== pre.dev || stat.ino !== pre.ino) {
      return null;
    }
    const fileSize = stat.size;
    const safeOffset = Math.max(0, Math.min(offset, fileSize));
    const safeLength = Math.max(0, Math.min(length, fileSize - safeOffset));
    if (safeLength === 0) {
      return { buffer: Buffer.alloc(0), fileSize, mtimeMs: stat.mtimeMs };
    }
    const buf = Buffer.allocUnsafe(safeLength);
    let readTotal = 0;
    while (readTotal < safeLength) {
      const n = fs.readSync(fd, buf, readTotal, safeLength - readTotal, safeOffset + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }
    return {
      buffer: buf.subarray(0, readTotal),
      fileSize,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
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

/** Checks whether a recorded process ID appears alive on the local host. Returns null if unknown. */
export function isProcessAlive(pid?: number): boolean | null {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      return true;
    }
    if (code === "ESRCH") {
      return false;
    }
    return null;
  }
}
