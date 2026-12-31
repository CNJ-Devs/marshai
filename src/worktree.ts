import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "./config.js";
import { listTasksDetailed, type CorruptTaskEntry } from "./store.js";
import type { GitSnapshot, TaskRecord, TaskStatus } from "./types.js";
import { readFileByteRange } from "./ui/safe-fs.js";
import { warmUpWorktree } from "./worktree-setup.js";
import {
  acquireWorktreeLease, activeWorktreeLease, inspectWorktreeLease, WorktreeLeaseConflictError, type WorktreeLease,
} from "./worktree-lease.js";
import { assertSafeWorktreeTaskId, assertSafeWorktreesRoot, canonicalWorktreePath, getWorktreesRoot, stripGitLocationEnv } from "./worktree-paths.js";

export { assertSafeWorktreeTaskId, assertSafeWorktreesRoot, getWorktreesRoot };

export { GIT_LOCATION_ENV_KEYS, stripGitLocationEnv } from "./worktree-paths.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd, env: stripGitLocationEnv(process.env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\r?\n$/, "");
}

export { git as worktreeGit };

export interface GitStatusFile {
  status: string;
  path: string;
}

export interface GitDiffFileStat {
  path: string;
  added: number | null;
  deleted: number | null;
}

function parseStatusPorcelain(raw: string, limit = 120): GitStatusFile[] {
  if (!raw.trim()) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
  return lines.slice(0, limit).map((line) => ({
    status: line.slice(0, 2).trim() || "?",
    path: line.slice(3).trim(),
  }));
}

function parseNumstat(raw: string, limit = 120): GitDiffFileStat[] {
  if (!raw.trim()) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n").filter(Boolean);
  return lines.slice(0, limit).map((line) => {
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

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  // Walk back at most 3 continuation bytes (0b10xxxxxx) so UTF-8 code points are never split.
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString("utf8"),
    truncated: true,
  };
}

export const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;
export const MAX_DIFF_BYTES = 128 * 1024;
const MAX_UNTRACKED_FILES = 120;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 2 * 1024 * 1024;

export interface CombinedWorktreeDiffOptions {
  baseCommit?: string;
  baseRef?: string;
  maxDiffBytes?: number;
  /** Skip patch output and retain all tracked stats within the Git read budget for aggregation. */
  statsOnly?: boolean;
  /** Bind dirty content before preview truncation. A null digest means the read budget was incomplete. */
  fingerprint?: boolean;
  env?: NodeJS.ProcessEnv;
}

export class NoCommonMergeBaseError extends Error {}

function resolveDiffBase(read: (...args: string[]) => string, cwd: string, ref?: string) {
  const head = read("rev-parse", "--verify", "HEAD").trim();
  if (ref === undefined) return { head, base: head, mergeBase: head };

  let base: string;
  try {
    base = read("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
  } catch (cause) {
    throw new Error(`Failed to resolve Git base ref "${ref}" in "${cwd}".`, { cause });
  }
  try {
    const mergeBase = base === head ? head : read("merge-base", base, head).trim();
    return { head, base, mergeBase };
  } catch (cause) {
    if ((cause as { status?: number }).status !== 1) throw cause;
    throw new NoCommonMergeBaseError(`No common merge-base was found for ${base} and ${head}.`, { cause });
  }
}

function untrackedPatch(name: string, content: Buffer, executable: boolean) {
  const quote = (file: string) => /["\\\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file;
  const from = quote(`a/${name}`);
  const to = quote(`b/${name}`);
  let patch = `diff --git ${from} ${to}\nnew file mode ${executable ? "100755" : "100644"}\n`;
  if (content.includes(0) || !isUtf8(content)) {
    return {
      stat: { path: name, added: null, deleted: null },
      patch: patch + `Binary files /dev/null and ${to} differ\n`,
    };
  }
  let added = 0;
  if (content.length) {
    const text = content.toString("utf8");
    const lines = text.replace(/\n$/, "").split("\n");
    added = lines.length;
    patch += `--- /dev/null\n+++ ${to}\n@@ -0,0 +1${added === 1 ? "" : "," + added} @@\n+${lines.join("\n+")}\n`;
    if (!text.endsWith("\n")) patch += "\\ No newline at end of file\n";
  }
  return { stat: { path: name, added, deleted: 0 }, patch };
}

export function computeCombinedWorktreeDiff(worktreeDir: string, options: CombinedWorktreeDiffOptions = {}) {
  const cwd = fs.realpathSync.native(worktreeDir);
  const env = stripGitLocationEnv(options.env ?? process.env);
  let incomplete = false;
  const read = (...args: string[]): string => {
    try {
      return execFileSync("git", ["--no-optional-locks", ...args], {
        cwd, env, encoding: "utf8", timeout: 5000, maxBuffer: 2 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const failure = err as NodeJS.ErrnoException & { stdout?: string };
      if (failure.code !== "ENOBUFS" || !failure.stdout) throw err;
      incomplete = true;
      return failure.stdout;
    }
  };

  const { head, base, mergeBase } = resolveDiffBase(read, worktreeDir, options.baseRef ?? options.baseCommit);
  const limitFiles = options.statsOnly || options.fingerprint ? Infinity : undefined;
  const porcelain = read("status", "--porcelain=v1", "-uall");
  const status = parseStatusPorcelain(porcelain, limitFiles);
  const diffArgs = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  const stats = parseNumstat(read(...diffArgs, "--numstat", mergeBase, "--"), limitFiles);
  let patch = options.statsOnly ? "" : read(...diffArgs, mergeBase, "--");
  const fingerprint = options.fingerprint ? createHash("sha256").update(porcelain).update("\0") : undefined;
  if (fingerprint && status.length) {
    // The visible patch omits binary contents and can be clipped before the last dirty file.
    fingerprint.update(read(...diffArgs, "--binary", "HEAD", "--"));
  }

  const raw = read("ls-files", "--others", "--exclude-standard", "-z");
  const names = raw.slice(0, raw.lastIndexOf("\0") + 1).split("\0", MAX_UNTRACKED_FILES + 1).filter(Boolean);
  if (names.length > MAX_UNTRACKED_FILES) incomplete = true;
  const prefix = names.length ? read("rev-parse", "--show-prefix").replace(/\n$/, "") : "";
  const untracked: string[] = [];
  let remaining = MAX_UNTRACKED_TOTAL_BYTES;
  for (const name of names.slice(0, MAX_UNTRACKED_FILES)) {
    const file = path.resolve(cwd, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || !isSameOrSubpath(cwd, file) || fs.realpathSync.native(file) !== file ||
          stat.size > Math.min(MAX_UNTRACKED_FILE_BYTES, remaining)) {
        incomplete = true;
        continue;
      }
      const data = readFileByteRange(file, 0, stat.size);
      if (!data || data.buffer.length !== data.fileSize || fs.realpathSync.native(file) !== file) {
        incomplete = true;
        continue;
      }
      remaining -= data.fileSize;
      const executable = Boolean(stat.mode & 0o111);
      fingerprint?.update(`\0${name}\0${executable}\0${data.fileSize}\0`).update(data.buffer);
      const entry = untrackedPatch(prefix + name, data.buffer, executable);
      untracked.push(entry.stat.path);
      stats.push(entry.stat);
      if (!options.statsOnly) patch += entry.patch;
    } catch {
      // A concurrently edited or removed file must not invalidate the tracked diff.
      incomplete = true;
    }
  }

  const requested = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const limit = Number.isFinite(requested)
    ? Math.max(0, Math.min(Math.floor(requested), MAX_DIFF_BYTES))
    : DEFAULT_MAX_DIFF_BYTES;
  const bounded = truncateUtf8Bytes(patch, limit);
  return {
    head_commit: head,
    effective_base_commit: base,
    merge_base_commit: mergeBase,
    base_advanced: base !== mergeBase,
    has_uncommitted_changes: status.length > 0,
    status_files: status,
    diff_stats: stats,
    untracked_files: untracked,
    diff_text: bounded.text,
    total_diff_bytes: Buffer.byteLength(patch),
    truncated: incomplete || bounded.truncated,
    ...(fingerprint && { worktree_digest: incomplete ? null : fingerprint.digest("hex") }),
  };
}

const SAFE_BRANCH_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,119}$/;

export function assertSafeBranchName(branchName: string): string {
  if (
    !branchName ||
    !SAFE_BRANCH_NAME_RE.test(branchName) ||
    branchName.includes("..") ||
    branchName.endsWith("/") ||
    branchName.endsWith(".lock")
  ) {
    throw new Error(`Invalid worktree branch name "${branchName}".`);
  }
  return branchName;
}

export function resolveRepoRoot(repoDir: string): string {
  try {
    return fs.realpathSync.native(git(repoDir, ["rev-parse", "--show-toplevel"]));
  } catch (cause) {
    throw new Error(`Cannot create a worktree: "${repoDir}" is not inside a Git working tree.`, { cause });
  }
}

export interface CreatedWorktreeBranch {
  ref: string;
  initialHead: string;
}

/** Deletes a newly created branch ref only when it is unchanged and unreferenced by any worktree. */
export function removeCreatedWorktreeBranchIfUnchanged(
  repoRoot: string,
  createdBranch: CreatedWorktreeBranch
): boolean {
  const { ref, initialHead } = createdBranch;
  if (!ref.startsWith("refs/heads/") || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(initialHead)) {
    return false;
  }
  const records = tryGit(repoRoot, [
    "for-each-ref",
    "--format=%(refname)\t%(objectname)\t%(symref)\t%(worktreepath)",
    ref,
  ]);
  if (!records) return false;
  const match = records
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .find((parts) => parts[0] === ref);
  if (!match) return false;
  const [, objectName, symref, ...worktreeParts] = match;
  const worktreePath = worktreeParts.join("\t");
  if (
    !objectName ||
    symref ||
    worktreePath ||
    objectName.toLowerCase() !== initialHead.toLowerCase()
  ) {
    return false;
  }
  return tryGit(repoRoot, ["update-ref", "--no-deref", "-d", ref, initialHead]) !== null;
}

export function createManagedWorktree(...args: Parameters<typeof createLeasedWorktree>) {
  const { checkout, lease } = createLeasedWorktree(...args);
  lease.release();
  return checkout;
}

export function createLeasedWorktree(
  repoDir: string,
  taskId: string,
  marshaiHome = getMarshaiHome(),
  options?: { branchName?: string; baseRef?: string }
) {
  assertSafeWorktreeTaskId(taskId);
  const branchName = options?.branchName ? assertSafeBranchName(options.branchName) : undefined;
  const repoRoot = resolveRepoRoot(repoDir);
  let headCommit: string;
  try {
    const ref = options?.baseRef ?? "HEAD";
    if (!ref.trim()) throw new Error("Empty base ref.");
    headCommit = git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  } catch (cause) {
    if (options?.baseRef !== undefined) {
      throw new Error(`Failed to resolve Git base ref "${options.baseRef}" in "${repoRoot}".`, { cause });
    }
    throw new Error(`Cannot create a worktree: Git repository "${repoRoot}" has no HEAD commit.`, { cause });
  }

  const { root } = assertSafeWorktreesRoot(marshaiHome);
  fs.mkdirSync(root, { recursive: true });
  const lease = acquireWorktreeLease({
    worktreePath: path.resolve(root, taskId), role: "agent", marshaiHome, allocating: true,
  });
  const target = lease.worktreePath;
  let createdBranch: CreatedWorktreeBranch | undefined;
  const rollback = () => {
    lease.assertHeld();
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      removeCheckout(repoRoot, canonicalWorktreePath(target, marshaiHome));
    }
    if (createdBranch) {
      removeCreatedWorktreeBranchIfUnchanged(repoRoot, createdBranch);
    }
  };
  try {
    if (branchName) {
      git(repoRoot, ["worktree", "add", "-b", branchName, target, headCommit]);
      createdBranch = { ref: `refs/heads/${branchName}`, initialHead: headCommit };
    } else {
      git(repoRoot, ["worktree", "add", "--detach", target, headCommit]);
    }
    const checkout = {
      repoRoot,
      worktreePath: canonicalWorktreePath(target, marshaiHome),
      headCommit,
      ...(branchName ? { branchName } : {}),
      ...(createdBranch ? { createdBranch } : {}),
    };
    const warmUp = (env: NodeJS.ProcessEnv, signal?: AbortSignal) =>
      warmUpWorktree(repoRoot, lease, marshaiHome, taskId, env, signal);
    return { checkout, lease, rollback, warmUp };
  } catch (err) {
    try { rollback(); } catch { /* Keep the allocation error. */ }
    lease.release();
    throw err;
  }
}

function hasIndexLock(worktreePath: string, gitDir?: string): boolean {
  // Git can discover an enclosing repository if a local .git directory is incomplete.
  const local = path.join(worktreePath, ".git");
  if (fs.lstatSync(local, { throwIfNoEntry: false })?.isDirectory() &&
      fs.lstatSync(path.join(local, "index.lock"), { throwIfNoEntry: false })) return true;
  const dir = gitDir ?? tryGit(worktreePath, ["rev-parse", "--absolute-git-dir"]);
  return Boolean(dir && fs.lstatSync(path.join(dir, "index.lock"), { throwIfNoEntry: false }));
}

function assertIndexUnlocked(worktreePath: string): void {
  if (hasIndexLock(worktreePath)) throw new Error("Refusing to remove a worktree with a Git index.lock.");
}

function removeCheckout(repoRoot: string | null, worktreePath: string, force = true): void {
  assertIndexUnlocked(worktreePath);
  if (repoRoot) {
    if (!force) {
      git(repoRoot, ["worktree", "remove", worktreePath]);
      return;
    }
    try {
      git(repoRoot, ["worktree", "remove", "--force", worktreePath]);
      return;
    } catch {
      if (!fs.existsSync(worktreePath)) return;
      assertIndexUnlocked(worktreePath);
    }
  } else if (!force) {
    throw new Error(`Refusing non-forced worktree removal without a verified Git repository root: ${worktreePath}`);
  }
  fs.rmSync(worktreePath, { recursive: true, force: true });
}

export function removeManagedWorktree(repoRoot: string, worktreePath: string, marshaiHome = getMarshaiHome()): void {
  removeManagedWorktreeSafe(worktreePath, repoRoot, marshaiHome);
}

export function removeManagedWorktreeSafe(
  worktreePath: string,
  callerCwd: string,
  marshaiHome = getMarshaiHome(),
  options?: { beforeRemove?: (canonicalWorktreePath: string) => boolean }
): boolean {
  if (!assertSafeWorktreesRoot(marshaiHome).exists ||
      !fs.lstatSync(worktreePath, { throwIfNoEntry: false })) return false;
  const lease = acquireWorktreeLease({ worktreePath, role: "clean", marshaiHome });
  try {
    const safeMode = Boolean(options?.beforeRemove);
    if (options?.beforeRemove && !options.beforeRemove(lease.worktreePath)) {
      return false;
    }
    lease.assertHeld();
    const repoRoot = tryGit(callerCwd, ["rev-parse", "--show-toplevel"]);
    removeCheckout(repoRoot, lease.worktreePath, !safeMode);
    return true;
  } finally {
    lease.release();
  }
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

export interface ExecutionBaseline {
  baselineWorktreeRoot: string | null;
  baseCommit?: string;
}

/** Resumes retain the creation commit even after the executor advances HEAD. */
export function captureExecutionBaseline(
  targetDir: string,
  managedWorktreePath?: string,
  originalBaseCommit?: string
): ExecutionBaseline {
  let baselineWorktreeRoot: string | null = null;
  if (managedWorktreePath) {
    const stat = fs.lstatSync(managedWorktreePath, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
      try {
        baselineWorktreeRoot = fs.realpathSync.native(managedWorktreePath);
      } catch {
        baselineWorktreeRoot = null;
      }
    }
  }
  const baseCommit = originalBaseCommit ?? tryGit(targetDir, ["rev-parse", "--verify", "HEAD"]) ?? undefined;
  return { baselineWorktreeRoot, baseCommit };
}

/** Verifies managed worktree ownership and captures objective post-execution Git commit/dirty facts. */
export function finalizeExecutionSnapshot(params: {
  callerCwd: string;
  worktree?: boolean;
  worktreePath?: string | null;
  baseline: ExecutionBaseline;
}): { worktreePathVerified?: boolean; gitSnapshot?: GitSnapshot } {
  if (params.worktree) {
    if (!params.worktreePath || !params.baseline.baselineWorktreeRoot) {
      return { worktreePathVerified: false };
    }
    const stat = fs.lstatSync(params.worktreePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      return { worktreePathVerified: false };
    }
    if (
      validateManagedWorktree(params.worktreePath, params.callerCwd) !==
      params.baseline.baselineWorktreeRoot
    ) {
      return { worktreePathVerified: false };
    }
  }

  const inspectDir = params.worktree ? params.worktreePath! : params.callerCwd;
  const repoTop = tryGit(inspectDir, ["rev-parse", "--show-toplevel"]);
  if (!repoTop) {
    return params.worktree ? { worktreePathVerified: true } : {};
  }

  const headCommit =
    tryGit(inspectDir, ["rev-parse", "--verify", "HEAD"]) ?? undefined;
  const statusOut = tryGit(inspectDir, ["--no-optional-locks", "status", "--porcelain", "-uall"]);
  const hasUncommitted =
    statusOut !== null ? statusOut.length > 0 : undefined;

  const gitSnapshot: GitSnapshot = {
    ...(params.baseline.baseCommit
      ? { base_commit: params.baseline.baseCommit }
      : {}),
    ...(headCommit ? { head_commit: headCommit } : {}),
    ...(hasUncommitted !== undefined
      ? { has_uncommitted_changes: hasUncommitted }
      : {}),
  };

  return {
    ...(params.worktree ? { worktreePathVerified: true } : {}),
    gitSnapshot,
  };
}

export function validateManagedWorktree(worktreePath: string, callerCwd?: string, marshaiHome?: string): string | null {
  try {
    if (!fs.lstatSync(worktreePath).isDirectory()) return null;
    const canonical = marshaiHome === undefined
      ? fs.realpathSync.native(worktreePath)
      : canonicalWorktreePath(worktreePath, marshaiHome);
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

export type ManagedWorktreeKind = "worktree" | "orphan_dir" | "symlink" | "non_directory";

export type ManagedWorktreeBlockReason =
  | "symlink"
  | "non_directory"
  | "locked"
  | "submodules"
  | "leased"
  | "index_locked"
  | "task_running"
  | "dirty"
  | "unmerged_commits"
  | "corrupt_task_meta"
  | "unverified_git"
  | "orphan_dir";

export interface ManagedWorktreeEntry {
  task_id: string;
  path: string;
  kind: ManagedWorktreeKind;
  repo_root: string | null;
  task_status: TaskStatus | "missing" | "corrupt";
  active_task_ids: string[];
  head_commit: string | null;
  base_commit: string | null;
  dirty: boolean | null;
  unmerged_commits: boolean | null;
  locked: boolean | null;
  updated_at: string;
  age_ms: number;
  safe_to_clean: boolean;
  blocked_reasons: ManagedWorktreeBlockReason[];
}

export type WorktreeCleanActionStatus =
  | "removed"
  | "would_remove"
  | "skipped"
  | "not_found"
  | "error";

export interface WorktreeCleanResultItem {
  task_id: string;
  path: string | null;
  status: WorktreeCleanActionStatus;
  reasons?: string[];
  message?: string;
}

export interface WorktreeCleanReport {
  ok: boolean;
  dry_run: boolean;
  force: boolean;
  worktrees_root: string;
  removed_count: number;
  would_remove_count: number;
  skipped_count: number;
  error_count: number;
  results: WorktreeCleanResultItem[];
  error?: string;
}

const DURATION_UNITS_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Parses a compact duration string like "24h" or "7d" into milliseconds. */
export function parseDurationMs(raw: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(raw.trim());
  if (!match) {
    throw new Error(
      `Invalid duration "${raw}". Expected a non-negative integer with unit ms, s, m, h, or d (e.g. 24h, 7d).`
    );
  }
  const amount = Number(match[1]);
  const unitMs = DURATION_UNITS_MS[match[2]!]!;
  const ms = amount * unitMs;
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new Error(`Duration "${raw}" is out of safe integer range.`);
  }
  return ms;
}

function safeCanonicalExistingPath(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function canonicalizeParentPreservingLeaf(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  try {
    return path.join(fs.realpathSync.native(parent), base);
  } catch {
    return resolved;
  }
}

function resolveRepoRootFromCommonDir(commonDir: string): string {
  const canonicalCommon = safeCanonicalExistingPath(commonDir);
  if (path.basename(canonicalCommon) === ".git") {
    return path.dirname(canonicalCommon);
  }
  return canonicalCommon;
}

interface TaskLookupIndex {
  taskById: Map<string, TaskRecord>;
  corruptById: Map<string, CorruptTaskEntry>;
  tasksByParentId: Map<string, TaskRecord[]>;
  tasksByCanonicalWtPath: Map<string, TaskRecord[]>;
  tasksWithCwd: Array<{ leafCanonicalCwd: string; rawResolvedCwd: string; task: TaskRecord }>;
}

function isSameOrSubpath(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readLiveCommonDirHead(commonDir: string): string | null {
  try {
    const canonicalCommon = safeCanonicalExistingPath(commonDir);
    const raw = fs.readFileSync(path.join(canonicalCommon, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(raw)) {
      return raw;
    }
    if (raw.startsWith("ref:")) {
      const refRel = raw.slice(4).trim();
      if (!refRel || path.isAbsolute(refRel)) {
        return null;
      }
      const refAbs = path.resolve(canonicalCommon, refRel);
      if (!isSameOrSubpath(canonicalCommon, refAbs) || !fs.existsSync(refAbs)) {
        return null;
      }
      const refVal = fs.readFileSync(refAbs, "utf8").trim();
      if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(refVal)) {
        return refVal;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function buildTaskLookupIndex(marshaiHome: string): TaskLookupIndex {
  const { tasks, corrupt } = listTasksDetailed(Number.MAX_SAFE_INTEGER, marshaiHome);
  const taskById = new Map<string, TaskRecord>();
  const corruptById = new Map<string, CorruptTaskEntry>();
  const tasksByParentId = new Map<string, TaskRecord[]>();
  const tasksByCanonicalWtPath = new Map<string, TaskRecord[]>();
  const tasksWithCwd: Array<{ leafCanonicalCwd: string; rawResolvedCwd: string; task: TaskRecord }> = [];

  for (const c of corrupt) {
    corruptById.set(c.taskId, c);
  }
  for (const task of tasks) {
    taskById.set(task.taskId, task);
    if (task.parentTaskId) {
      const siblings = tasksByParentId.get(task.parentTaskId) ?? [];
      siblings.push(task);
      tasksByParentId.set(task.parentTaskId, siblings);
    }
    if (task.worktreePath) {
      const canonical = canonicalizeParentPreservingLeaf(task.worktreePath);
      const list = tasksByCanonicalWtPath.get(canonical) ?? [];
      list.push(task);
      tasksByCanonicalWtPath.set(canonical, list);
    }
    if (task.cwd) {
      tasksWithCwd.push({
        leafCanonicalCwd: canonicalizeParentPreservingLeaf(task.cwd),
        rawResolvedCwd: path.resolve(task.cwd),
        task,
      });
    }
  }

  return { taskById, corruptById, tasksByParentId, tasksByCanonicalWtPath, tasksWithCwd };
}

function collectAssociatedTasks(
  entryName: string,
  entryPath: string,
  leafCanonicalEntryPath: string,
  idx: TaskLookupIndex
): TaskRecord[] {
  const byId = new Map<string, TaskRecord>();
  const add = (task?: TaskRecord) => {
    if (task) byId.set(task.taskId, task);
  };
  add(idx.taskById.get(entryName));
  for (const child of idx.tasksByParentId.get(entryName) ?? []) {
    add(child);
  }
  const resolvedEntry = path.resolve(entryPath);
  for (const matched of idx.tasksByCanonicalWtPath.get(resolvedEntry) ?? []) {
    add(matched);
  }
  for (const matched of idx.tasksByCanonicalWtPath.get(leafCanonicalEntryPath) ?? []) {
    add(matched);
  }
  for (const entry of idx.tasksWithCwd) {
    if (
      isSameOrSubpath(leafCanonicalEntryPath, entry.leafCanonicalCwd) ||
      isSameOrSubpath(resolvedEntry, entry.rawResolvedCwd)
    ) {
      add(entry.task);
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function inspectWorktreeGitState(canonicalEntry: string): {
  kind: "worktree" | "orphan_dir";
  repoRoot: string | null;
  headCommit: string | null;
  dirty: boolean | null;
  unmergedCommits: boolean | null;
  locked: boolean | null;
  hasSubmodules: boolean;
  indexLocked: boolean;
} {
  // Batch top-level, git-dir, common-dir, and HEAD into one git rev-parse invocation.
  const revParseOut = tryGit(canonicalEntry, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
    "--verify",
    "HEAD",
  ]);
  let top: string | null = null;
  let gitDir: string | null = null;
  let commonDir: string | null = null;
  let headCommit: string | null = null;

  if (revParseOut !== null) {
    const lines = revParseOut.split(/\r?\n/);
    if (lines.length === 4) {
      [top, gitDir, commonDir, headCommit] = lines as [string, string, string, string];
    }
  } else {
    top = tryGit(canonicalEntry, ["rev-parse", "--show-toplevel"]);
    gitDir = tryGit(canonicalEntry, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    commonDir = tryGit(canonicalEntry, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  }

  if (
    top === null ||
    gitDir === null ||
    commonDir === null ||
    safeCanonicalExistingPath(top) !== canonicalEntry ||
    safeCanonicalExistingPath(gitDir) === safeCanonicalExistingPath(commonDir)
  ) {
    return {
      kind: "orphan_dir",
      repoRoot: null,
      headCommit: null,
      dirty: null,
      unmergedCommits: null,
      locked: null,
      hasSubmodules: false,
      indexLocked: hasIndexLock(canonicalEntry, gitDir ?? undefined),
    };
  }

  const repoRoot = resolveRepoRootFromCommonDir(commonDir);
  if (headCommit === null) {
    headCommit = tryGit(canonicalEntry, ["rev-parse", "--verify", "HEAD"]);
  }
  const locked = fs.existsSync(path.join(safeCanonicalExistingPath(gitDir), "locked"));
  let hasSubmodules = false;
  if (fs.existsSync(path.join(canonicalEntry, ".gitmodules"))) {
    const lsFiles = tryGit(canonicalEntry, ["--no-optional-locks", "ls-files", "-s", "-z"]);
    if (lsFiles === null) {
      hasSubmodules = true;
    } else {
      for (const rec of lsFiles.split("\0")) {
        if (!rec.startsWith("160000 ")) continue;
        const tabIdx = rec.indexOf("\t");
        if (tabIdx === -1) continue;
        const subRelPath = rec.slice(tabIdx + 1);
        const subAbs = path.resolve(canonicalEntry, subRelPath);
        if (!isSameOrSubpath(canonicalEntry, subAbs)) {
          hasSubmodules = true;
          break;
        }
        const subStat = fs.lstatSync(subAbs, { throwIfNoEntry: false });
        if (!subStat) continue;
        if (
          subStat.isSymbolicLink() ||
          !subStat.isDirectory() ||
          fs.existsSync(path.join(subAbs, ".git"))
        ) {
          hasSubmodules = true;
          break;
        }
        try {
          if (fs.readdirSync(subAbs).length > 0) {
            hasSubmodules = true;
            break;
          }
        } catch {
          hasSubmodules = true;
          break;
        }
      }
    }
  }
  const statusOut = tryGit(canonicalEntry, [
    "--no-optional-locks",
    "status",
    "--porcelain",
    "-uall",
    "--ignore-submodules=none",
  ]);
  const dirty = statusOut !== null ? statusOut.length > 0 : null;

  let unmergedCommits: boolean | null = null;
  if (headCommit && readLiveCommonDirHead(commonDir) === headCommit) {
    unmergedCommits = false;
  } else if (headCommit && fs.existsSync(repoRoot)) {
    const revListOut = tryGit(repoRoot, [
      "rev-list",
      "--count",
      headCommit,
      "--not",
      "HEAD",
      "--branches",
      "--tags",
      "--remotes",
    ]);
    if (revListOut !== null && /^\d+$/.test(revListOut)) {
      unmergedCommits = Number(revListOut) > 0;
    }
  }

  return {
    kind: "worktree",
    repoRoot,
    headCommit,
    dirty,
    unmergedCommits,
    locked,
    hasSubmodules,
    indexLocked: hasIndexLock(canonicalEntry, gitDir),
  };
}

function computeLatestActivityMs(dirMtimeMs: number, tasks: TaskRecord[]): number {
  let latest = Number.isFinite(dirMtimeMs) ? dirMtimeMs : 0;
  for (const task of tasks) {
    const parsed = Date.parse(task.completedAt ?? task.updatedAt ?? task.createdAt);
    if (Number.isFinite(parsed) && parsed > latest) {
      latest = parsed;
    }
  }
  return latest;
}

/** Lists all managed worktree entries under MARSHAI_HOME/worktrees with safety & Git diagnostics. */
export function listManagedWorktrees(
  marshaiHome = getMarshaiHome(),
  options?: { nowMs?: number; filterTaskIds?: ReadonlySet<string> }
): ManagedWorktreeEntry[] {
  const { root, exists } = assertSafeWorktreesRoot(marshaiHome);
  if (!exists) {
    return [];
  }

  const nowMs = options?.nowMs ?? Date.now();
  const idx = buildTaskLookupIndex(marshaiHome);
  const filter = options?.filterTaskIds;
  const names = fs
    .readdirSync(root)
    .filter((name) => !filter || filter.has(name))
    .sort((a, b) => a.localeCompare(b));
  const entries: ManagedWorktreeEntry[] = [];

  for (const entryName of names) {
    const entryPath = path.join(root, entryName);
    const lstat = fs.lstatSync(entryPath);
    const leafCanonicalEntryPath = canonicalizeParentPreservingLeaf(entryPath);
    const associated = collectAssociatedTasks(entryName, entryPath, leafCanonicalEntryPath, idx);
    const owning = idx.taskById.get(entryName);
    const corrupt = idx.corruptById.get(entryName);

    const activeTaskIds = associated
      .filter((t) => t.status === "running")
      .map((t) => t.taskId)
      .sort((a, b) => a.localeCompare(b));

    let taskStatus: TaskStatus | "missing" | "corrupt" = "missing";
    if (corrupt) {
      taskStatus = "corrupt";
    } else if (owning) {
      taskStatus = owning.status;
    } else if (activeTaskIds.length > 0) {
      taskStatus = "running";
    } else if (associated[0]) {
      taskStatus = associated[0].status;
    }

    const latestMs = computeLatestActivityMs(lstat.mtimeMs, associated);
    const updatedAt = new Date(latestMs).toISOString();
    const ageMs = Math.max(0, nowMs - latestMs);
    const baseCommit =
      owning?.gitSnapshot?.base_commit ??
      associated.find((t) => t.gitSnapshot?.base_commit)?.gitSnapshot?.base_commit ??
      null;

    if (lstat.isSymbolicLink()) {
      entries.push({
        task_id: entryName,
        path: entryPath,
        kind: "symlink",
        repo_root: null,
        task_status: taskStatus,
        active_task_ids: activeTaskIds,
        head_commit: null,
        base_commit: baseCommit,
        dirty: null,
        unmerged_commits: null,
        locked: null,
        updated_at: updatedAt,
        age_ms: ageMs,
        safe_to_clean: false,
        blocked_reasons: ["symlink"],
      });
      continue;
    }

    if (!lstat.isDirectory()) {
      entries.push({
        task_id: entryName,
        path: entryPath,
        kind: "non_directory",
        repo_root: null,
        task_status: taskStatus,
        active_task_ids: activeTaskIds,
        head_commit: null,
        base_commit: baseCommit,
        dirty: null,
        unmerged_commits: null,
        locked: null,
        updated_at: updatedAt,
        age_ms: ageMs,
        safe_to_clean: false,
        blocked_reasons: ["non_directory"],
      });
      continue;
    }

    const canonicalEntryPath = safeCanonicalExistingPath(entryPath);
    const inspected = inspectWorktreeGitState(canonicalEntryPath);
    const blockedReasons: ManagedWorktreeBlockReason[] = [];
    if (activeWorktreeLease(canonicalEntryPath, marshaiHome)) blockedReasons.push("leased");
    if (inspected.indexLocked) blockedReasons.push("index_locked");
    if (inspected.kind === "orphan_dir") {
      blockedReasons.push("orphan_dir");
    }
    if (activeTaskIds.length > 0) {
      blockedReasons.push("task_running");
    }
    if (taskStatus === "corrupt") {
      blockedReasons.push("corrupt_task_meta");
    }
    if (inspected.kind === "worktree") {
      if (inspected.locked === true) {
        blockedReasons.push("locked");
      }
      if (inspected.hasSubmodules) {
        blockedReasons.push("submodules");
      }
      if (inspected.dirty === true) {
        blockedReasons.push("dirty");
      }
      if (inspected.unmergedCommits === true) {
        blockedReasons.push("unmerged_commits");
      }
      if (inspected.dirty === null || inspected.unmergedCommits === null) {
        blockedReasons.push("unverified_git");
      }
    }

    entries.push({
      task_id: entryName,
      path: entryPath,
      kind: inspected.kind,
      repo_root: inspected.repoRoot ?? owning?.cwd ?? null,
      task_status: taskStatus,
      active_task_ids: activeTaskIds,
      head_commit: inspected.headCommit,
      base_commit: baseCommit,
      dirty: inspected.dirty,
      unmerged_commits: inspected.unmergedCommits,
      locked: inspected.locked,
      updated_at: updatedAt,
      age_ms: ageMs,
      safe_to_clean: blockedReasons.length === 0,
      blocked_reasons: blockedReasons,
    });
  }

  return entries.sort((a, b) => {
    const cmp = b.updated_at.localeCompare(a.updated_at);
    return cmp !== 0 ? cmp : a.task_id.localeCompare(b.task_id);
  });
}

function emptyCleanReport(params: {
  ok: boolean;
  dryRun: boolean;
  force: boolean;
  worktreesRoot: string;
  error?: string;
  results?: WorktreeCleanResultItem[];
}): WorktreeCleanReport {
  return {
    ok: params.ok,
    dry_run: params.dryRun,
    force: params.force,
    worktrees_root: params.worktreesRoot,
    removed_count: 0,
    would_remove_count: 0,
    skipped_count: 0,
    error_count: params.error ? 1 : 0,
    results: params.results ?? [],
    ...(params.error ? { error: params.error } : {}),
  };
}

/** Safely cleans selected or stale managed worktrees with fail-closed symlink & unmerged guards. */
export function cleanManagedWorktrees(options: {
  taskIds?: string[];
  expectedHeadCommit?: string;
  all?: boolean;
  olderThanMs?: number;
  dryRun?: boolean;
  force?: boolean;
  marshaiHome?: string;
  nowMs?: number;
}): WorktreeCleanReport {
  const marshaiHome = options.marshaiHome ?? getMarshaiHome();
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const explicitIds = [...new Set((options.taskIds ?? []).filter((s) => s.length > 0))];
  const hasExplicitIds = explicitIds.length > 0;
  const hasBatchSelector = Boolean(options.all) || options.olderThanMs !== undefined;
  const worktreesRoot = getWorktreesRoot(marshaiHome);

  if (!hasExplicitIds && !hasBatchSelector) {
    return emptyCleanReport({
      ok: false,
      dryRun,
      force,
      worktreesRoot,
      error: "Specify at least one <task_id>, --all, or --older-than <duration>.",
    });
  }

  let allEntries: ManagedWorktreeEntry[];
  try {
    for (const id of explicitIds) {
      assertSafeWorktreeTaskId(id);
    }
    assertSafeWorktreesRoot(marshaiHome);
    allEntries = listManagedWorktrees(marshaiHome, {
      nowMs: options.nowMs,
      ...(hasExplicitIds ? { filterTaskIds: new Set(explicitIds) } : {}),
    });
  } catch (err) {
    return emptyCleanReport({
      ok: false,
      dryRun,
      force,
      worktreesRoot,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const byId = new Map(allEntries.map((e) => [e.task_id, e]));

  const selected: Array<{ id: string; entry?: ManagedWorktreeEntry }> = [];
  if (hasExplicitIds) {
    for (const id of explicitIds) {
      const entry = byId.get(id);
      if (
        entry &&
        options.olderThanMs !== undefined &&
        entry.age_ms < options.olderThanMs
      ) {
        continue;
      }
      selected.push({ id, entry });
    }
  } else {
    for (const entry of allEntries) {
      if (options.olderThanMs !== undefined && entry.age_ms < options.olderThanMs) {
        continue;
      }
      selected.push({ id: entry.task_id, entry });
    }
  }

  // Reject the whole selection before deleting siblings when a human is still editing.
  if (!dryRun) {
    for (const { entry } of selected) {
      if (!entry?.blocked_reasons.includes("leased")) continue;
      const lease = inspectWorktreeLease(entry.path, marshaiHome);
      if (lease.role === "human" && lease.persistent) throw new WorktreeLeaseConflictError("human");
    }
  }

  const results: WorktreeCleanResultItem[] = [];
  let removedCount = 0;
  let wouldRemoveCount = 0;
  let skippedCount = 0;
  let notFoundCount = 0;
  let errorCount = 0;

  for (const item of selected) {
    const entry = item.entry;
    if (!entry) {
      notFoundCount += 1;
      results.push({
        task_id: item.id,
        path: null,
        status: "not_found",
        message: `Managed worktree "${item.id}" not found.`,
      });
      continue;
    }

    const recordNonDirOrEscape = (reason: "symlink" | "non_directory", msg: string) => {
      if (!force && !hasExplicitIds) {
        skippedCount += 1;
        results.push({
          task_id: entry.task_id,
          path: entry.path,
          status: "skipped",
          reasons: [reason],
        });
      } else {
        errorCount += 1;
        results.push({
          task_id: entry.task_id,
          path: entry.path,
          status: "error",
          reasons: [reason],
          message: msg,
        });
      }
    };

    if (entry.kind === "symlink" || entry.kind === "non_directory") {
      recordNonDirOrEscape(entry.kind, `Refusing to remove ${entry.kind} at ${entry.path}`);
      continue;
    }

    if ((!force && !entry.safe_to_clean) ||
        entry.blocked_reasons.includes("leased") || entry.blocked_reasons.includes("index_locked")) {
      skippedCount += 1;
      results.push({
        task_id: entry.task_id,
        path: entry.path,
        status: "skipped",
        reasons: entry.blocked_reasons,
      });
      continue;
    }

    if (
      force &&
      entry.kind === "worktree" &&
      entry.blocked_reasons.includes("locked") &&
      entry.repo_root &&
      fs.existsSync(entry.repo_root)
    ) {
      errorCount += 1;
      results.push({
        task_id: entry.task_id,
        path: entry.path,
        status: "error",
        reasons: ["locked"],
        message: `Worktree "${entry.task_id}" is locked in Git; unlock it with "git worktree unlock" before removing.`,
      });
      continue;
    }

    if (dryRun) {
      wouldRemoveCount += 1;
      results.push({
        task_id: entry.task_id,
        path: entry.path,
        status: "would_remove",
        ...(entry.blocked_reasons.length > 0 ? { reasons: entry.blocked_reasons } : {}),
      });
      continue;
    }

    let lease: WorktreeLease | undefined;
    try {
      const { exists } = assertSafeWorktreesRoot(marshaiHome);
      if (!exists) {
        notFoundCount += 1;
        results.push({
          task_id: entry.task_id,
          path: null,
          status: "not_found",
          message: `Worktrees root vanished before removal.`,
        });
        continue;
      }
      const entryLstat = fs.lstatSync(entry.path, { throwIfNoEntry: false });
      if (!entryLstat) {
        notFoundCount += 1;
        results.push({
          task_id: entry.task_id,
          path: null,
          status: "not_found",
          message: `Managed worktree "${entry.task_id}" no longer exists.`,
        });
        continue;
      }
      if (entryLstat.isSymbolicLink() || !entryLstat.isDirectory()) {
        const reason = entryLstat.isSymbolicLink() ? "symlink" : "non_directory";
        recordNonDirOrEscape(reason, `Refusing to remove ${reason} at ${entry.path}`);
        continue;
      }

      const canonicalRoot = fs.realpathSync.native(worktreesRoot);
      const canonicalTarget = fs.realpathSync.native(entry.path);
      if (path.dirname(canonicalTarget) !== canonicalRoot) {
        recordNonDirOrEscape("symlink", `Refusing path escaping worktrees root: ${entry.path}`);
        continue;
      }

      lease = acquireWorktreeLease({ worktreePath: canonicalTarget, role: "clean", marshaiHome });
      if (!force) {
        const freshIdx = buildTaskLookupIndex(marshaiHome);
        const freshAssociated = collectAssociatedTasks(
          entry.task_id,
          entry.path,
          canonicalizeParentPreservingLeaf(entry.path),
          freshIdx
        );
        const rechecked = inspectWorktreeGitState(canonicalTarget);
        const freshReasons: ManagedWorktreeBlockReason[] = [];
        if (options.expectedHeadCommit && rechecked.headCommit !== options.expectedHeadCommit) {
          freshReasons.push("unverified_git");
        }
        if (rechecked.kind !== "worktree") {
          freshReasons.push("orphan_dir");
        }
        if (freshAssociated.some((t) => t.status === "running")) {
          freshReasons.push("task_running");
        }
        if (freshIdx.corruptById.has(entry.task_id)) {
          freshReasons.push("corrupt_task_meta");
        }
        if (rechecked.kind === "worktree") {
          if (rechecked.locked === true) freshReasons.push("locked");
          if (rechecked.hasSubmodules) freshReasons.push("submodules");
          if (rechecked.dirty === true) freshReasons.push("dirty");
          if (rechecked.unmergedCommits === true) freshReasons.push("unmerged_commits");
          if (rechecked.dirty === null || rechecked.unmergedCommits === null) {
            freshReasons.push("unverified_git");
          }
        }
        if (freshReasons.length > 0) {
          skippedCount += 1;
          results.push({
            task_id: entry.task_id,
            path: entry.path,
            status: "skipped",
            reasons: freshReasons,
          });
          continue;
        }
      }

      lease.assertHeld();
      assertIndexUnlocked(canonicalTarget);
      if (entry.kind === "worktree" && entry.repo_root && fs.existsSync(entry.repo_root)) {
        git(
          entry.repo_root,
          force
            ? ["worktree", "remove", "--force", canonicalTarget]
            : ["worktree", "remove", canonicalTarget]
        );
      } else {
        fs.rmSync(canonicalTarget, { recursive: true, force: true });
      }
      removedCount += 1;
      results.push({
        task_id: entry.task_id,
        path: entry.path,
        status: "removed",
      });
    } catch (err) {
      if (err instanceof WorktreeLeaseConflictError && err.role === "human" &&
          inspectWorktreeLease(entry.path, marshaiHome).persistent) throw err;
      errorCount += 1;
      results.push({
        task_id: entry.task_id,
        path: entry.path,
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      lease?.release();
    }
  }

  const ok = hasExplicitIds
    ? errorCount === 0 && skippedCount === 0 && notFoundCount === 0
    : errorCount === 0;

  return {
    ok,
    dry_run: dryRun,
    force,
    worktrees_root: worktreesRoot,
    removed_count: removedCount,
    would_remove_count: wouldRemoveCount,
    skipped_count: skippedCount,
    error_count: errorCount,
    results,
  };
}
