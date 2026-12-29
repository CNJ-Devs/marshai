import fs from "node:fs";
import path from "node:path";
import type { TaskRecord } from "../types.js";
import {
  computeCombinedWorktreeDiff,
  validateManagedWorktree,
  type GitDiffFileStat,
  type GitStatusFile,
} from "../worktree.js";

export { DEFAULT_MAX_DIFF_BYTES, MAX_DIFF_BYTES, type GitDiffFileStat, type GitStatusFile } from "../worktree.js";

export interface TaskGitDiffReport {
  available: boolean;
  repo_path: string | null;
  worktree: boolean;
  worktree_verified?: boolean;
  base_commit?: string;
  head_commit?: string;
  effective_base_commit?: string;
  merge_base_commit?: string;
  base_advanced?: boolean;
  untracked_files?: string[];
  has_uncommitted_changes?: boolean;
  status_files: GitStatusFile[];
  diff_stats: GitDiffFileStat[];
  diff_text: string;
  total_diff_bytes: number;
  truncated: boolean;
  error?: string;
}

export function inspectTaskGitDiff(
  record: TaskRecord,
  options?: { maxDiffBytes?: number; baseRef?: string }
): TaskGitDiffReport {
  const baseCommit = record.gitSnapshot?.base_commit;
  const report: TaskGitDiffReport = {
    available: false,
    repo_path: null,
    worktree: Boolean(record.worktree),
    ...(record.worktree ? { worktree_verified: false } : {}),
    ...record.gitSnapshot,
    status_files: [],
    diff_stats: [],
    diff_text: "",
    total_diff_bytes: 0,
    truncated: false,
  };

  if (record.worktree) {
    if (!record.worktreePath || record.worktreePathVerified === false) {
      return { ...report, error: "Managed worktree is missing or failed ownership verification." };
    }
    const validated = validateManagedWorktree(record.worktreePath, record.cwd);
    if (!validated) {
      return { ...report, error: "Managed worktree failed ownership validation." };
    }
    report.repo_path = validated;
    report.worktree_verified = true;
  } else {
    const resolved = path.resolve(record.cwd);
    if (!fs.lstatSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
      return { ...report, error: `Working directory no longer exists: ${resolved}` };
    }
    report.repo_path = resolved;
  }

  try {
    const diff = computeCombinedWorktreeDiff(report.repo_path, {
      ...options,
      baseCommit: baseCommit && /^[0-9a-f]{7,64}$/i.test(baseCommit) ? baseCommit : undefined,
    });
    return { ...report, ...diff, available: true, base_commit: baseCommit ?? diff.head_commit };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...report, error: /not a git repository/i.test(message) ? "Directory is not a Git repository." : message };
  }
}
