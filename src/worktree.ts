import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "./config.js";

export function getWorktreesRoot(marshaiHome = getMarshaiHome()): string {
  return path.join(marshaiHome, "worktrees");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\r?\n$/, "");
}

export function createManagedWorktree(
  repoDir: string,
  taskId: string,
  marshaiHome = getMarshaiHome()
): { repoRoot: string; worktreePath: string; headCommit: string } {
  if (
    !taskId || taskId === "." || taskId === ".." ||
    path.basename(taskId) !== taskId
  ) {
    throw new Error(`Invalid worktree task ID "${taskId}".`);
  }
  let repoRoot: string;
  try {
    repoRoot = fs.realpathSync(git(repoDir, ["rev-parse", "--show-toplevel"]));
  } catch (cause) {
    throw new Error(
      `Cannot create a worktree: "${repoDir}" is not inside a Git working tree.`,
      { cause }
    );
  }

  let headCommit: string;
  try {
    headCommit = git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  } catch (cause) {
    throw new Error(
      `Cannot create a worktree: Git repository "${repoRoot}" has no HEAD commit.`,
      { cause }
    );
  }

  const root = getWorktreesRoot(marshaiHome);
  fs.mkdirSync(root, { recursive: true });
  const target = path.resolve(root, taskId);
  git(repoRoot, ["worktree", "add", "--detach", target, headCommit]);
  return { repoRoot, worktreePath: fs.realpathSync(target), headCommit };
}

export function validateManagedWorktree(worktreePath: string): string | null {
  try {
    if (
      fs.statSync(worktreePath).isDirectory() &&
      git(worktreePath, ["rev-parse", "--is-inside-work-tree"]) === "true"
    ) {
      return fs.realpathSync(worktreePath);
    }
  } catch {
    // A removed checkout or stale .git link cannot be resumed.
  }
  return null;
}
