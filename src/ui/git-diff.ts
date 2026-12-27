import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TaskRecord } from "../types.js";
import { stripGitLocationEnv, validateManagedWorktree } from "../worktree.js";

export const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;
export const MAX_DIFF_BYTES = 128 * 1024;

export interface GitStatusFile {
  status: string;
  path: string;
}

export interface GitDiffFileStat {
  path: string;
  added: number | null;
  deleted: number | null;
}

export interface TaskGitDiffReport {
  available: boolean;
  repo_path: string | null;
  worktree: boolean;
  worktree_verified?: boolean;
  base_commit?: string;
  head_commit?: string;
  has_uncommitted_changes?: boolean;
  status_files: GitStatusFile[];
  diff_stats: GitDiffFileStat[];
  diff_text: string;
  total_diff_bytes: number;
  truncated: boolean;
  error?: string;
}

function runGitReadOnly(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: stripGitLocationEnv(process.env),
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 2 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function isValidCommitRef(ref: string | undefined): ref is string {
  return Boolean(ref && /^[0-9a-f]{7,64}$/i.test(ref));
}

function parseStatusPorcelain(raw: string): GitStatusFile[] {
  if (!raw.trim()) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
  return lines.slice(0, 120).map((line) => ({
    status: line.slice(0, 2).trim() || "?",
    path: line.slice(3).trim(),
  }));
}

function parseNumstat(raw: string): GitDiffFileStat[] {
  if (!raw.trim()) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
  return lines.slice(0, 120).map((line) => {
    const parts = line.split("\t");
    const added = parts[0] === "-" ? null : Number.parseInt(parts[0] ?? "", 10);
    const deleted = parts[1] === "-" ? null : Number.parseInt(parts[1] ?? "", 10);
    return {
      added: Number.isFinite(added) ? added : null,
      deleted: Number.isFinite(deleted) ? deleted : null,
      path: parts.slice(2).join("\t") || "",
    };
  });
}

/**
 * Performs an on-demand, read-only Git status and bounded unified diff inspection
 * against a task's verified managed worktree (or its caller cwd).
 */
export function inspectTaskGitDiff(
  record: TaskRecord,
  options?: { maxDiffBytes?: number }
): TaskGitDiffReport {
  const maxBytes = Math.max(
    4096,
    Math.min(options?.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES, MAX_DIFF_BYTES)
  );
  const baseCommit = record.gitSnapshot?.base_commit;
  const headCommit = record.gitSnapshot?.head_commit;

  let inspectDir: string;
  let worktreeVerified: boolean | undefined;

  if (record.worktree) {
    if (!record.worktreePath || record.worktreePathVerified === false) {
      return {
        available: false,
        repo_path: null,
        worktree: true,
        worktree_verified: false,
        base_commit: baseCommit,
        head_commit: headCommit,
        has_uncommitted_changes: record.gitSnapshot?.has_uncommitted_changes,
        status_files: [],
        diff_stats: [],
        diff_text: "",
        total_diff_bytes: 0,
        truncated: false,
        error: "Managed worktree is missing or failed ownership verification.",
      };
    }
    try {
      const validated = validateManagedWorktree(record.worktreePath, record.cwd);
      if (!validated) {
        return {
          available: false,
          repo_path: null,
          worktree: true,
          worktree_verified: false,
          base_commit: baseCommit,
          head_commit: headCommit,
          has_uncommitted_changes: record.gitSnapshot?.has_uncommitted_changes,
          status_files: [],
          diff_stats: [],
          diff_text: "",
          total_diff_bytes: 0,
          truncated: false,
          error: "Managed worktree failed ownership validation.",
        };
      }
      inspectDir = validated;
      worktreeVerified = true;
    } catch (err) {
      return {
        available: false,
        repo_path: null,
        worktree: true,
        worktree_verified: false,
        base_commit: baseCommit,
        head_commit: headCommit,
        has_uncommitted_changes: record.gitSnapshot?.has_uncommitted_changes,
        status_files: [],
        diff_stats: [],
        diff_text: "",
        total_diff_bytes: 0,
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  } else {
    const resolved = path.resolve(record.cwd);
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) {
      return {
        available: false,
        repo_path: null,
        worktree: false,
        base_commit: baseCommit,
        head_commit: headCommit,
        has_uncommitted_changes: record.gitSnapshot?.has_uncommitted_changes,
        status_files: [],
        diff_stats: [],
        diff_text: "",
        total_diff_bytes: 0,
        truncated: false,
        error: `Working directory no longer exists: ${resolved}`,
      };
    }
    inspectDir = resolved;
  }

  try {
    runGitReadOnly(inspectDir, ["rev-parse", "--show-toplevel"]);
  } catch {
    return {
      available: false,
      repo_path: inspectDir,
      worktree: Boolean(record.worktree),
      ...(worktreeVerified !== undefined ? { worktree_verified: worktreeVerified } : {}),
      base_commit: baseCommit,
      head_commit: headCommit,
      has_uncommitted_changes: record.gitSnapshot?.has_uncommitted_changes,
      status_files: [],
      diff_stats: [],
      diff_text: "",
      total_diff_bytes: 0,
      truncated: false,
      error: "Directory is not a Git repository.",
    };
  }

  try {
    const statusRaw = runGitReadOnly(inspectDir, ["status", "--porcelain=v1", "-uall"]);
    const statusFiles = parseStatusPorcelain(statusRaw);
    const currentHead = runGitReadOnly(inspectDir, ["rev-parse", "--verify", "HEAD"]).trim();

    const compareBase = isValidCommitRef(baseCommit) ? baseCommit : "HEAD";
    const diffTargetArgs =
      compareBase !== "HEAD" && compareBase !== currentHead
        ? [compareBase]
        : ["HEAD"];

    const numstatRaw = runGitReadOnly(inspectDir, ["diff", "--numstat", ...diffTargetArgs]);
    const diffStats = parseNumstat(numstatRaw);

    let diffRaw = "";
    try {
      diffRaw = runGitReadOnly(inspectDir, ["diff", "--no-color", ...diffTargetArgs]);
    } catch (err) {
      const maybeOutput = (err as { stdout?: unknown }).stdout;
      if (typeof maybeOutput === "string") {
        diffRaw = maybeOutput;
      } else {
        throw err;
      }
    }

    const totalDiffBytes = Buffer.byteLength(diffRaw, "utf8");
    const truncated = totalDiffBytes > maxBytes;
    const diffText = truncated
      ? `${Buffer.from(diffRaw, "utf8").subarray(0, maxBytes).toString("utf8")}\n\n… [diff truncated at ${maxBytes} of ${totalDiffBytes} bytes]`
      : diffRaw;

    return {
      available: true,
      repo_path: inspectDir,
      worktree: Boolean(record.worktree),
      ...(worktreeVerified !== undefined ? { worktree_verified: worktreeVerified } : {}),
      base_commit: baseCommit ?? currentHead,
      head_commit: currentHead,
      has_uncommitted_changes: statusFiles.length > 0,
      status_files: statusFiles,
      diff_stats: diffStats,
      diff_text: diffText,
      total_diff_bytes: totalDiffBytes,
      truncated,
    };
  } catch (err) {
    return {
      available: false,
      repo_path: inspectDir,
      worktree: Boolean(record.worktree),
      ...(worktreeVerified !== undefined ? { worktree_verified: worktreeVerified } : {}),
      base_commit: baseCommit,
      head_commit: headCommit,
      has_uncommitted_changes: record.gitSnapshot?.has_uncommitted_changes,
      status_files: [],
      diff_stats: [],
      diff_text: "",
      total_diff_bytes: 0,
      truncated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
