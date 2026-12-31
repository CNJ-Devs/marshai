import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "./config.js";
import type { HighRiskConfirmationRequest } from "./hosts/primitives.js";
import { acquireTargetRepoLease, acquireWorktreeLease, type WorktreeLease } from "./worktree-lease.js";
import {
  assertSafeBranchName, assertSafeWorktreeTaskId, cleanManagedWorktrees,
  computeCombinedWorktreeDiff, getWorktreesRoot, resolveRepoRoot, stripGitLocationEnv,
  validateManagedWorktree, worktreeGit as git,
  type GitDiffFileStat, type WorktreeCleanReport,
} from "./worktree.js";

export interface WorktreeLocation {
  repoDir: string;
  marshaiHome?: string;
  taskId?: string;
  worktreePath?: string;
}

export interface MergePreviewOptions extends WorktreeLocation {
  targetBranch?: string;
}

export interface MergePreview {
  kind: "merge_preview";
  worktree_path: string;
  repo_root: string;
  target_branch: string;
  target_head: string;
  worktree_head: string;
  merge_base_commit: string;
  diff_stats: GitDiffFileStat[];
  merge_tree_oid: string;
  dirty_files: { repo: string[]; worktree: string[] };
  conflicts: string[];
  already_merged: boolean;
  can_merge: boolean;
  can_pr: boolean;
  preview_hash: string;
}

export type MergeStrategy = "ff" | "merge" | "squash";

export interface PullRequestContext {
  repoRoot: string;
  worktreePath: string;
  targetBranch: string;
  branch: string;
  remote: string;
  headCommit: string;
}

export interface PromoteWorktreeOptions extends MergePreviewOptions {
  mode: "merge" | "pr";
  expectedPreviewHash: string;
  confirm?: boolean;
  confirmFn?: (request: HighRiskConfirmationRequest) => Promise<{ allowed: boolean; source?: string }>;
  strategy?: MergeStrategy;
  cleanup?: boolean;
  postVerify?: (repoRoot: string) => Promise<boolean> | boolean;
  branchName?: string;
  remote?: string;
  openPr?: boolean;
  createPullRequest?: (context: PullRequestContext) => Promise<string | void> | string | void;
}

export type PromoteWorktreeResult = {
  promoted: true;
  head_commit: string;
} & ({
  mode: "merge";
  target_branch: string;
  strategy: MergeStrategy;
  semantic_verification_pending: boolean;
  post_verify_passed?: boolean;
  post_verify_error?: string;
  cleanup?: WorktreeCleanReport;
  cleanup_error?: string;
} | {
  mode: "pr";
  branch: string;
  remote: string;
  pr_url?: string;
  semantic_verification_pending: true;
});

export class WorktreePromotionError extends Error {
  constructor(readonly code: "confirmation_required" | "stale_preview" | "dirty" | "conflict" |
    "already_merged" | "wrong_target" | "invalid_worktree" | "in_progress", message: string) {
    super(message);
    this.name = "WorktreePromotionError";
  }
}

function location(options: WorktreeLocation) {
  const marshaiHome = options.marshaiHome ?? getMarshaiHome();
  const taskId = assertSafeWorktreeTaskId(options.taskId ?? path.basename(options.worktreePath ?? ""));
  const worktreePath = options.worktreePath ?? path.resolve(getWorktreesRoot(marshaiHome), taskId);
  if (path.basename(worktreePath) !== taskId) {
    throw new WorktreePromotionError("invalid_worktree", "Task ID does not match worktree path.");
  }
  return { marshaiHome, taskId, worktreePath };
}

function validatedLocation(options: WorktreeLocation) {
  const { marshaiHome, taskId, worktreePath } = location(options);
  const repoRoot = resolveRepoRoot(options.repoDir);
  const canonical = validateManagedWorktree(worktreePath, repoRoot, marshaiHome);
  if (!canonical) throw new WorktreePromotionError("invalid_worktree", "Unverified managed worktree or wrong repository.");
  return { marshaiHome, taskId, repoRoot, worktreePath: canonical };
}

function commit(cwd: string, ref = "HEAD"): string {
  return git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
}

function currentBranch(cwd: string): string | undefined {
  let ref: string;
  try {
    ref = git(cwd, ["symbolic-ref", "-q", "HEAD"]);
  } catch (err) {
    if ((err as { status?: number }).status === 1) return undefined;
    throw err;
  }
  if (!ref.startsWith("refs/heads/")) throw new Error("HEAD does not point to a local branch.");
  return assertSafeBranchName(ref.slice("refs/heads/".length));
}

function dirtyFiles(cwd: string): string[] {
  const records = git(cwd, [
    "--no-optional-locks", "status", "--porcelain=v1", "-uall", "-z", "--ignore-submodules=none",
  ]).split("\0");
  const files: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    files.push(record.slice(3));
    // Porcelain -z puts the original name of a rename/copy in a second record.
    if (/[RC]/.test(record.slice(0, 2))) i++;
  }
  return files;
}

function mergeTree(repoRoot: string, target: string, head: string) {
  let output: string;
  let conflicted = false;
  try {
    output = git(repoRoot, [
      "--no-optional-locks", "merge-tree", "--write-tree", "--messages", "--name-only", "-z", target, head,
    ]);
  } catch (err) {
    const failure = err as { status?: number; stdout?: string };
    if (failure.status !== 1 || !failure.stdout) throw err;
    conflicted = true;
    output = failure.stdout;
  }
  // The empty record ends the path list. Subsequent records contain localized messages.
  const [mergeTreeOid, ...records] = output.split("\0");
  const end = records.indexOf("");
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(mergeTreeOid) || end < 0 || conflicted !== (end > 0)) {
    throw new Error("Invalid git merge-tree result. Refusing promotion.");
  }
  return { mergeTreeOid, conflicts: records.slice(0, end) };
}

export function previewWorktreeMerge(options: MergePreviewOptions): MergePreview {
  const { repoRoot, worktreePath } = validatedLocation(options);
  const targetBranch = options.targetBranch ?? currentBranch(repoRoot);
  if (targetBranch === undefined) throw new Error("Detached repository HEAD requires an explicit target branch.");
  const targetRef = `refs/heads/${assertSafeBranchName(targetBranch)}`;
  const targetHead = commit(repoRoot, targetRef);
  const dirty_files = { repo: dirtyFiles(repoRoot), worktree: dirtyFiles(worktreePath) };
  const diff = computeCombinedWorktreeDiff(worktreePath, { baseRef: targetRef });
  const worktreeHead = diff.head_commit;
  if (diff.effective_base_commit !== targetHead) {
    throw new WorktreePromotionError("stale_preview", "Target changed during preview.");
  }
  const { mergeTreeOid, conflicts } = mergeTree(repoRoot, targetHead, worktreeHead);
  const preview_hash = createHash("sha256").update(JSON.stringify({
    worktreePath, repoRoot, targetBranch, targetHead, worktreeHead, mergeTreeOid, dirty_files, conflicts,
  })).digest("hex");
  const already_merged = diff.merge_base_commit === worktreeHead;
  const can_pr = !already_merged && !dirty_files.worktree.length;
  const can_merge = can_pr && !dirty_files.repo.length && !conflicts.length;
  return {
    kind: "merge_preview", worktree_path: worktreePath, repo_root: repoRoot,
    target_branch: targetBranch, target_head: targetHead, worktree_head: worktreeHead,
    merge_base_commit: diff.merge_base_commit, diff_stats: diff.diff_stats,
    merge_tree_oid: mergeTreeOid, dirty_files, conflicts, preview_hash,
    already_merged,
    can_merge,
    can_pr,
  };
}

function branchMarker(taskId: string) {
  return `MarshAI promotion for ${taskId}`;
}

function materialize(worktreePath: string, taskId: string, head: string, branchName?: string): string {
  if (commit(worktreePath) !== head) {
    throw new WorktreePromotionError("stale_preview", "Worktree HEAD changed before branch creation.");
  }
  const existing = currentBranch(worktreePath);
  const branch = existing ?? assertSafeBranchName(branchName ?? `marshai/promote-${taskId}`);
  const ref = `refs/heads/${branch}`;
  if (!existing) {
    assertNoOperation(worktreePath);
    // Create only if absent, then attach HEAD at the same commit without checking out any files.
    git(worktreePath, ["check-ref-format", "--branch", branch]);
    git(worktreePath, ["update-ref", "--no-deref", "--create-reflog", "-m", branchMarker(taskId), ref, head, ""]);
    git(worktreePath, ["symbolic-ref", "HEAD", ref]);
  }
  if (commit(worktreePath, ref) !== head || currentBranch(worktreePath) !== branch) {
    throw new WorktreePromotionError("stale_preview", "Worktree branch changed during promotion.");
  }
  return branch;
}

export function materializeWorktreeBranch(options: WorktreeLocation & { branchName?: string }): string {
  const lease = acquireWorktreeLease({ ...location(options), role: "promote" });
  try {
    const { worktreePath, taskId } = validatedLocation(options);
    return materialize(worktreePath, taskId, commit(worktreePath), options.branchName);
  } finally {
    lease.release();
  }
}

const NON_MERGE_OPERATION_MARKERS = [
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
] as const;

const ALL_OPERATION_MARKERS = [
  "MERGE_HEAD",
  ...NON_MERGE_OPERATION_MARKERS,
  "SQUASH_MSG",
] as const;

function hasAnyOperationMarker(gitDir: string, markers: readonly string[]): boolean {
  return markers.some((marker) => Boolean(fs.lstatSync(path.join(gitDir, marker), { throwIfNoEntry: false })));
}

function readSingleGitHeadFile(gitDir: string, name: string): string | null {
  const file = path.join(gitDir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
  if (lines.length !== 1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(lines[0]!)) return null;
  return lines[0]!.toLowerCase();
}

function squashMsgMatchesHead(gitDir: string, head: string): boolean {
  const file = path.join(gitDir, "SQUASH_MSG");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > 1024 * 1024) return false;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^commit ([a-f0-9]{40}|[a-f0-9]{64})$/i.exec(line);
    if (match) return match[1]!.toLowerCase() === head.toLowerCase();
  }
  return false;
}

function assertNoOperation(repoRoot: string): void {
  const gitDir = git(repoRoot, ["rev-parse", "--absolute-git-dir"]);
  for (const marker of ALL_OPERATION_MARKERS) {
    if (fs.lstatSync(path.join(gitDir, marker), { throwIfNoEntry: false })) {
      throw new WorktreePromotionError("in_progress", `Git operation already in progress (${marker}).`);
    }
  }
}

function landMerge(preview: MergePreview, strategy: MergeStrategy, repoLease?: WorktreeLease): string {
  const { repo_root: repo, target_branch: target, target_head: before, worktree_head: head } = preview;
  if (preview.dirty_files.repo.length) throw new WorktreePromotionError("dirty", "Target repository is dirty.");
  if (preview.conflicts.length) throw new WorktreePromotionError("conflict", "Merge conflicts require resolution.");
  if (currentBranch(repo) !== target || commit(repo) !== before) {
    throw new WorktreePromotionError("wrong_target", "Check out the previewed target branch before merging.");
  }
  repoLease?.assertHeld();
  assertNoOperation(repo);
  const args = ["merge", "--no-autostash", "--no-overwrite-ignore", "--no-edit"];
  if (strategy === "squash") args.push("--squash");
  else args.push("--no-squash", "--commit", strategy === "ff" ? "--ff-only" : "--no-ff");
  try {
    git(repo, [...args, head]);
    if (strategy === "squash") git(repo, ["commit", "-m", `Squash worktree ${head} into ${target}`]);
  } catch (err) {
    // A failed commit hook can leave a merge/squash in progress even after a clean merge-tree.
    // Roll back only state strictly owned by this invoking promotion.
    let rollbackHint: string | undefined;
    if (currentBranch(repo) === target && commit(repo) === before) {
      const gitDir = git(repo, ["rev-parse", "--absolute-git-dir"]);
      const hasMergeHead = Boolean(fs.lstatSync(path.join(gitDir, "MERGE_HEAD"), { throwIfNoEntry: false }));
      if (hasMergeHead) {
        if (strategy === "merge" && readSingleGitHeadFile(gitDir, "MERGE_HEAD") === head.toLowerCase()) {
          git(repo, ["merge", "--abort"]);
        }
      } else if (strategy === "squash" && !hasAnyOperationMarker(gitDir, NON_MERGE_OPERATION_MARKERS)) {
        const ownsSquashMsg = squashMsgMatchesHead(gitDir, head);
        const hasUnmerged = Boolean(git(repo, ["ls-files", "-u"]));
        const matchesPreviewTree = !hasUnmerged && git(repo, ["write-tree"]) === preview.merge_tree_oid;
        if (ownsSquashMsg && (hasUnmerged || matchesPreviewTree)) {
          git(repo, ["reset", "--merge", before]);
        } else if (ownsSquashMsg) {
          rollbackHint =
            "Skipped automatic squash rollback to preserve foreign index changes; SQUASH_MSG and staged squash edits remain in the target repository for manual inspection.";
        }
      }
    }
    if (rollbackHint) {
      const baseMessage = err instanceof Error ? err.message : String(err);
      throw new Error(`${baseMessage}\n${rollbackHint}`, { cause: err });
    }
    throw err;
  }
  const landed = commit(repo);
  if (landed === before || git(repo, ["rev-parse", "HEAD^{tree}"]) !== preview.merge_tree_oid) {
    throw new Error("Unexpected merge result. Inspect the target before proceeding.");
  }
  return landed;
}

async function pushBranch(options: PromoteWorktreeOptions, preview: MergePreview): Promise<PromoteWorktreeResult> {
  const { worktree_path: worktreePath, worktree_head: headCommit, target_branch: targetBranch } = preview;
  const remote = options.remote ?? "origin";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote) || remote.includes("..")) {
    throw new Error("Invalid Git remote name.");
  }
  git(worktreePath, ["remote", "get-url", "--push", remote]);
  const branch = materialize(worktreePath, path.basename(worktreePath), headCommit, options.branchName);
  // Pin the source so a concurrent ref update cannot push an unreviewed commit.
  git(worktreePath, ["push", "--no-follow-tags", remote, `${headCommit}:refs/heads/${branch}`]);
  let url: string | void = undefined;
  if (options.createPullRequest) {
    url = await options.createPullRequest({
      repoRoot: preview.repo_root, worktreePath, branch, remote, headCommit, targetBranch,
    });
  } else if (options.openPr) {
    url = execFileSync("gh", ["pr", "create", "--base", targetBranch, "--head", branch, "--fill"], {
      cwd: worktreePath, env: stripGitLocationEnv(process.env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }
  return {
    promoted: true, mode: "pr", branch, remote, head_commit: headCommit,
    ...(url ? { pr_url: url } : {}), semantic_verification_pending: true,
  };
}

function cleanupMerged(
  preview: MergePreview, marshaiHome: string, strategy: MergeStrategy, landed: string, lease: WorktreeLease,
  repoLease: WorktreeLease
) {
  const { repo_root: repo, worktree_path: wt, worktree_head: head } = preview;
  lease.assertHeld();
  repoLease.assertHeld();
  if (validateManagedWorktree(wt, repo, marshaiHome) !== wt ||
      commit(repo, `refs/heads/${preview.target_branch}`) !== landed) {
    throw new Error("Checkout or target changed after merge. Skipping cleanup.");
  }
  const taskId = path.basename(wt);
  let branch = currentBranch(wt);
  // A detached squash source needs a reachability anchor for the ordinary safe cleaner.
  if (!branch && strategy === "squash" && commit(wt) === head && !dirtyFiles(wt).length) {
    branch = materialize(wt, taskId, head);
  }
  const ref = branch && `refs/heads/${branch}`;
  const temporary = ref && git(repo, ["reflog", "show", "--format=%gs", ref]).split("\n").at(-1) === branchMarker(taskId);
  lease.release();
  const report = cleanManagedWorktrees({ taskIds: [taskId], marshaiHome, expectedHeadCommit: head });
  if (report.removed_count && temporary && ref && commit(repo, ref) === head &&
      !git(repo, ["for-each-ref", "--format=%(worktreepath)", ref])) {
    git(repo, ["update-ref", "--no-deref", "-d", ref, head]);
  }
  return report;
}

export async function promoteWorktree(input: PromoteWorktreeOptions): Promise<PromoteWorktreeResult> {
  const where = location(input);
  const options = { ...input, ...where };
  const lease = acquireWorktreeLease({ ...where, role: "promote" });
  let repoLease: WorktreeLease | undefined;
  let completed = false;
  let primaryError = false;
  try {
    const { mode, expectedPreviewHash, strategy = "merge" } = options;
    if (mode !== "merge" && mode !== "pr") throw new Error("Expected mode merge or pr.");
    if (!["ff", "merge", "squash"].includes(strategy)) throw new Error("Invalid merge strategy.");
    if (options.confirm !== true) {
      const approval = await options.confirmFn?.({
        mode: "fail-closed", action: "promote worktree",
        message: `Promote ${where.taskId} via ${mode}?`,
        detail: [
          `Repository ${options.repoDir}, target ${options.targetBranch ?? "current branch"}`,
          mode === "pr" ? `push to ${options.remote ?? "origin"} (${options.branchName ?? "worktree branch"})`
            : `strategy ${strategy}, cleanup ${!!options.cleanup}`,
          `preview ${expectedPreviewHash}`,
        ].join(", "),
      });
      if (approval?.allowed !== true || approval.source === "skipped") {
        throw new WorktreePromotionError("confirmation_required", "Explicit confirmation required (--yes).");
      }
    }
    lease.assertHeld();
    if (mode === "merge") {
      const { repoRoot } = validatedLocation(options);
      repoLease = acquireTargetRepoLease({ repoRoot, marshaiHome: where.marshaiHome });
    }
    const preview = previewWorktreeMerge(options);
    if (repoLease) {
      repoLease.assertHeld();
      if (preview.repo_root !== repoLease.worktreePath) {
        throw new WorktreePromotionError("stale_preview", "Target repository changed during promotion.");
      }
    }
    if (expectedPreviewHash !== preview.preview_hash) {
      throw new WorktreePromotionError("stale_preview", "Stale preview_hash. Preview the worktree again.");
    }
    if (preview.dirty_files.worktree.length) {
      throw new WorktreePromotionError("dirty", "Worktree is dirty. Commit all edits before promotion.");
    }
    if (preview.already_merged) throw new WorktreePromotionError("already_merged", "Worktree is already merged.");
    if (mode === "pr") {
      const prResult = await pushBranch(options, preview);
      completed = true;
      return prResult;
    }

    const head_commit = landMerge(preview, strategy, repoLease);
    completed = true;
    const result: PromoteWorktreeResult = {
      promoted: true, mode, head_commit, target_branch: preview.target_branch, strategy,
      semantic_verification_pending: true,
    };
    if (options.postVerify) {
      try {
        result.post_verify_passed = (await options.postVerify(preview.repo_root)) === true;
      } catch (err) {
        result.post_verify_passed = false;
        result.post_verify_error = err instanceof Error ? err.message : String(err);
      }
      result.semantic_verification_pending = !result.post_verify_passed;
    }
    if (options.cleanup && result.post_verify_passed !== false) {
      try {
        result.cleanup = cleanupMerged(preview, where.marshaiHome, strategy, head_commit, lease, repoLease!);
      } catch (err) {
        result.cleanup_error = err instanceof Error ? err.message : String(err);
      }
    }
    return result;
  } catch (err) {
    primaryError = true;
    throw err;
  } finally {
    const releaseBestEffort = (target: WorktreeLease | undefined, label: string) => {
      if (!target) return;
      try {
        target.release();
      } catch (releaseErr) {
        const msg = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
        console.error(`[marshai-promote] failed to release ${label} lease: ${msg}`);
        if (!completed && !primaryError) {
          throw releaseErr;
        }
      }
    };
    try {
      releaseBestEffort(repoLease, "target repository");
    } finally {
      releaseBestEffort(lease, "worktree");
    }
  }
}
