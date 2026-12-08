import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "./config.js";

export const GIT_LOCATION_ENV_KEYS = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

export function stripGitLocationEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const key of GIT_LOCATION_ENV_KEYS) delete clean[key];
  return clean;
}

export function getWorktreesRoot(marshaiHome = getMarshaiHome()): string {
  return path.join(marshaiHome, "worktrees");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd, env: stripGitLocationEnv(process.env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\r?\n$/, "");
}

export function createManagedWorktree(
  repoDir: string,
  taskId: string,
  marshaiHome = getMarshaiHome()
): { repoRoot: string; worktreePath: string; headCommit: string } {
  if (!taskId || taskId === "." || taskId === ".." || path.basename(taskId) !== taskId) {
    throw new Error(`Invalid worktree task ID "${taskId}".`);
  }
  let repoRoot: string;
  try {
    repoRoot = fs.realpathSync.native(git(repoDir, ["rev-parse", "--show-toplevel"]));
  } catch (cause) {
    throw new Error(`Cannot create a worktree: "${repoDir}" is not inside a Git working tree.`, { cause });
  }

  let headCommit: string;
  try {
    headCommit = git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  } catch (cause) {
    throw new Error(`Cannot create a worktree: Git repository "${repoRoot}" has no HEAD commit.`, { cause });
  }

  const root = getWorktreesRoot(marshaiHome);
  fs.mkdirSync(root, { recursive: true });
  const target = path.resolve(root, taskId);
  if (fs.lstatSync(target, { throwIfNoEntry: false })) {
    throw new Error(`Worktree destination already exists: ${target}`);
  }
  try {
    git(repoRoot, ["worktree", "add", "--detach", target, headCommit]);
    return { repoRoot, worktreePath: fs.realpathSync.native(target), headCommit };
  } catch (err) {
    try { removeManagedWorktree(repoRoot, target); } catch { /* Keep the allocation error. */ }
    throw err;
  }
}

export function removeManagedWorktree(repoRoot: string, worktreePath: string): void {
  try { git(repoRoot, ["worktree", "remove", "--force", worktreePath]); }
  catch { /* Remove remaining files even when Git cannot unregister the checkout. */ }
  fs.rmSync(worktreePath, { recursive: true, force: true });
}

export function validateManagedWorktree(worktreePath: string, callerCwd?: string): string | null {
  try {
    if (!fs.lstatSync(worktreePath).isDirectory()) return null;
    const canonical = fs.realpathSync.native(worktreePath);
    const top = (dir: string) => fs.realpathSync.native(git(dir, ["rev-parse", "--show-toplevel"]));
    if (top(canonical) !== canonical) return null;
    if (callerCwd !== undefined) {
      const common = (dir: string) =>
        fs.realpathSync.native(git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
      if (top(callerCwd) === canonical || common(callerCwd) !== common(canonical)) return null;
    }
    return canonical;
  } catch {
    return null;
  }
}
