import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "./config.js";

export function getWorktreesRoot(marshaiHome = getMarshaiHome()): string {
  return path.join(marshaiHome, "worktrees");
}

/** Validates a single-segment managed worktree task ID, rejecting traversal and path separators. */
export function assertSafeWorktreeTaskId(taskId: string): string {
  if (
    !taskId ||
    taskId.includes("\0") ||
    taskId === "." ||
    taskId === ".." ||
    taskId.includes("/") ||
    taskId.includes("\\") ||
    path.basename(taskId) !== taskId
  ) {
    throw new Error(`Invalid worktree task ID "${taskId}".`);
  }
  return taskId;
}

/** Verifies the worktrees root is either absent or a real non-symlink directory. */
export function assertSafeWorktreesRoot(marshaiHome = getMarshaiHome()): {
  root: string;
  exists: boolean;
} {
  const home = fs.lstatSync(path.resolve(marshaiHome), { throwIfNoEntry: false });
  if (home && !home.isDirectory()) {
    throw new Error("Refusing symlink or non-directory MARSHAI_HOME.");
  }
  const root = getWorktreesRoot(marshaiHome);
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) {
    return { root, exists: false };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory at worktrees root: ${root}`);
  }
  return { root, exists: true };
}

export function canonicalWorktreePath(target: string, home: string, allocating = false): string {
  if (!path.isAbsolute(target) || target.split(/[\\/]/).includes("..")) {
    throw new Error("Invalid managed worktree path.");
  }
  const { root, exists } = assertSafeWorktreesRoot(home);
  const canonicalRoot = getWorktreesRoot(fs.realpathSync.native(home));
  const resolved = path.resolve(target);
  if (!exists || fs.realpathSync.native(root) !== canonicalRoot ||
      fs.realpathSync.native(path.dirname(resolved)) !== canonicalRoot) {
    throw new Error("Refusing worktree outside MARSHAI_HOME/worktrees.");
  }
  const expected = path.join(canonicalRoot, assertSafeWorktreeTaskId(path.basename(resolved)));
  if (allocating) {
    if (fs.lstatSync(expected, { throwIfNoEntry: false })) {
      throw new Error(`Worktree destination already exists: ${expected}`);
    }
  } else if (fs.realpathSync.native(resolved) !== expected || !fs.statSync(expected).isDirectory()) {
    throw new Error("Refusing symlink or non-directory managed worktree.");
  }
  return expected;
}

function firstChild(root: string, cwd: string): string | undefined {
  const rel = path.relative(root, cwd);
  if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) return undefined;
  return rel.split(path.sep)[0];
}

// A session-only resume, review or Legion handoff can enter a checkout via cwd alone.
export function managedWorktreeForCwd(cwd: string, home: string): string | undefined {
  const logicalRoot = getWorktreesRoot(home);
  if (!fs.existsSync(logicalRoot)) return undefined;
  const root = getWorktreesRoot(fs.realpathSync.native(home));
  const physical = firstChild(root, fs.realpathSync.native(cwd));
  const logical = firstChild(logicalRoot, cwd) ?? firstChild(root, cwd);
  if (logical && logical !== physical) {
    throw new Error("Refusing redirected managed worktree cwd.");
  }
  return physical ? path.join(root, physical) : undefined;
}

export const GIT_LOCATION_ENV_KEYS = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

export function stripGitLocationEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const key of GIT_LOCATION_ENV_KEYS) delete clean[key];
  return clean;
}
