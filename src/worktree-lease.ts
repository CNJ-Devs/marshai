import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getMarshaiHome } from "./config.js";
import { captureCurrentProcessIdentity, inspectRecordedProcess } from "./liveness.js";
import { readBoundedTextFile, resolveSafeTaskFile } from "./ui/safe-fs.js";
import { canonicalWorktreePath } from "./worktree-paths.js";

const RoleSchema = z.enum(["agent", "human", "promote", "clean"]);
const IdentitySchema = z.object({
  pid: z.number().int().positive(),
  pidStartedAt: z.string().min(1).optional(),
});
const HolderSchema = z.object({
  worktreePath: z.string(),
  role: RoleSchema,
  owner: IdentitySchema,
  child: IdentitySchema.optional(),
  persistent: z.boolean().optional(),
  takeoverTaskId: z.string().min(1).optional(),
  acquiredAt: z.string().datetime().optional(),
}).refine(holder => (!holder.persistent || holder.role === "human") && (!holder.takeoverTaskId || holder.persistent), {
  message: "Only a human worktree lease can be persistent.",
});

export type WorktreeLeaseRole = z.infer<typeof RoleSchema>;
type Holder = z.infer<typeof HolderSchema>;

export interface WorktreeLease {
  readonly worktreePath: string;
  readonly role: WorktreeLeaseRole;
  readonly token: string;
  readonly slot?: number;
  assertHeld(): void;
  trackChild(pid: number, pidStartedAt?: string): void;
  release(): void;
}

export class WorktreeLeaseConflictError extends Error {
  constructor(readonly role: WorktreeLeaseRole, message?: string) {
    super(message ?? `Worktree lease already held by ${role}.`);
    this.name = "WorktreeLeaseConflictError";
  }
}

function leasePaths(worktreePath: string) {
  const root = path.join(path.dirname(path.dirname(worktreePath)), "leases");
  const key = createHash("sha256").update(worktreePath).digest("hex");
  return { root, dir: path.join(root, key), worktreePath };
}
type LeasePaths = ReturnType<typeof leasePaths>;

function canonicalLeaseHome(marshaiHome = getMarshaiHome()): string {
  const resolved = path.resolve(marshaiHome);
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) {
    throw new Error("Missing worktree lease home.");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Refusing symlink or non-directory MARSHAI_HOME.");
  }
  return fs.realpathSync.native(resolved);
}

function canonicalTargetRepoPath(repoRoot: string): string {
  if (!repoRoot || repoRoot.includes("\0") || !path.isAbsolute(repoRoot) || repoRoot.split(/[\\/]/).includes("..")) {
    throw new Error("Invalid target repository path.");
  }
  const resolved = path.resolve(repoRoot);
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Refusing missing, symlink, or non-directory target repository.");
  }
  return fs.realpathSync.native(resolved);
}

function targetRepoLeasePaths(repoRoot: string, marshaiHome = getMarshaiHome()): LeasePaths {
  const home = canonicalLeaseHome(marshaiHome);
  const canonicalRepo = canonicalTargetRepoPath(repoRoot);
  const root = path.join(home, "repo-leases");
  const key = createHash("sha256").update(canonicalRepo).digest("hex");
  return { root, dir: path.join(root, key), worktreePath: canonicalRepo };
}

function safeDirectory(dir: string): boolean {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || fs.realpathSync.native(dir) !== dir) {
    throw new Error("Refusing symlink or non-directory in worktree lease state.");
  }
  return true;
}

function assertClaimFile(file: string): void {
  let stat = fs.lstatSync(file);
  // A concurrent unlink can return a zero-link inode. Recheck the name for ENOENT or a new fingerprint.
  if (stat.nlink === 0) stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync.native(file) !== file) {
    throw new Error("Refusing unsafe worktree lease file.");
  }
}

function readHolder(paths: LeasePaths): { file: string; holder: Holder } | undefined {
  try {
    if (!safeDirectory(paths.root) || !safeDirectory(paths.dir)) return undefined;
    const names = fs.readdirSync(paths.dir);
    if (!names.length) return undefined;
    if (names.length !== 1 || !/^[a-f0-9-]{36}\.json$/.test(names[0])) {
      throw new Error("Invalid worktree lease directory.");
    }
    const file = path.join(paths.dir, names[0]);
    // Registering the child PID, then its fingerprint, can replace the inode during a safe read.
    let data = null;
    for (let attempt = 0; attempt < 3 && !data; attempt++) {
      assertClaimFile(file);
      data = readBoundedTextFile(file, 32 * 1024);
    }
    if (!data || data.truncated) throw new Error("Unreadable worktree lease.");
    let holder: Holder;
    try {
      holder = HolderSchema.parse(JSON.parse(data.text));
    } catch {
      throw new Error("Invalid worktree lease record.");
    }
    if (holder.worktreePath !== paths.worktreePath) throw new Error("Mismatched worktree lease path.");
    return { file, holder };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function isActive(holder: Holder): boolean {
  if (holder.role === "human" && holder.persistent === true) return true;
  // The server owns startup and finalization. An orphaned executor can outlive it.
  return inspectRecordedProcess(holder.owner).status !== "dead" ||
    (!!holder.child && inspectRecordedProcess(holder.child).status !== "dead");
}

export function activeWorktreeLease(
  worktreePath: string,
  marshaiHome = getMarshaiHome()
): WorktreeLeaseRole | undefined {
  const lease = inspectWorktreeLease(worktreePath, marshaiHome);
  return lease.active ? lease.role : undefined;
}

export function inspectWorktreeLease(worktreePath: string, marshaiHome = getMarshaiHome()): {
  active: boolean;
  role?: WorktreeLeaseRole;
  persistent?: boolean;
  token?: string;
  takeoverTaskId?: string;
  acquiredAt?: string;
} {
  const entry = readHolder(leasePaths(canonicalWorktreePath(worktreePath, marshaiHome)));
  if (!entry) return { active: false };
  const { holder, file } = entry;
  return {
    active: isActive(holder), role: holder.role, persistent: holder.persistent === true,
    token: path.basename(file, ".json"), acquiredAt: holder.acquiredAt, takeoverTaskId: holder.takeoverTaskId,
  };
}

export function releaseHumanWorktreeLease(
  worktreePath: string, marshaiHome = getMarshaiHome(), expectedToken?: string
): boolean {
  const paths = leasePaths(canonicalWorktreePath(worktreePath, marshaiHome));
  const entry = readHolder(paths);
  if (entry?.holder.role !== "human" || !entry.holder.persistent ||
      (expectedToken !== undefined && path.basename(entry.file, ".json") !== expectedToken)) return false;
  return removeClaim(paths, entry.file);
}

function removeClaim(paths: LeasePaths, file: string): boolean {
  let removed = false;
  try {
    if (!safeDirectory(paths.root) || !safeDirectory(paths.dir)) return false;
    // A stale observer can only unlink the generation it saw. rmdir cannot remove a new, non-empty lease.
    assertClaimFile(file);
    fs.unlinkSync(file);
    removed = true;
    fs.rmdirSync(paths.dir);
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
  return removed;
}

function publish(paths: LeasePaths, name: string, holder: Holder): void {
  if (!safeDirectory(paths.root)) {
    if (!safeDirectory(path.dirname(paths.root))) throw new Error("Missing worktree lease home.");
    try {
      fs.mkdirSync(paths.root, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (!safeDirectory(paths.root)) throw new Error("Worktree lease root disappeared.");
  }
  const staging = path.join(paths.root, `.${name}.tmp`);
  const stagedFile = path.join(staging, name);
  fs.mkdirSync(staging, { mode: 0o700 });
  let published = false;
  try {
    if (!safeDirectory(staging)) throw new Error("Missing worktree lease staging directory.");
    fs.writeFileSync(stagedFile, JSON.stringify(holder), { flag: "wx", mode: 0o600 });
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = readHolder(paths);
      if (current) {
        if (isActive(current.holder)) throw new WorktreeLeaseConflictError(current.holder.role);
        // A server may register its child and exit between the first read and the PID probe.
        const confirmed = readHolder(paths);
        if (confirmed?.file !== current.file) continue;
        if (isActive(confirmed.holder)) throw new WorktreeLeaseConflictError(confirmed.holder.role);
        removeClaim(paths, current.file);
      }
      try {
        assertClaimFile(stagedFile);
        // Publish a complete record atomically. A competing rename cannot replace a non-empty directory.
        fs.renameSync(staging, paths.dir);
        published = true;
        return;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      }
    }
    throw new Error("Worktree lease changed repeatedly during acquisition.");
  } finally {
    if (!published && safeDirectory(paths.root) && safeDirectory(staging)) {
      fs.rmSync(stagedFile, { force: true });
      fs.rmdirSync(staging);
    }
  }
}

export function acquireWorktreeLease(options: {
  worktreePath: string;
  role: WorktreeLeaseRole;
  marshaiHome?: string;
  allocating?: boolean;
  persistent?: boolean;
  takeoverTaskId?: string;
}): WorktreeLease {
  const home = options.marshaiHome ?? getMarshaiHome();
  const worktreePath = canonicalWorktreePath(options.worktreePath, home, options.allocating);
  const lease = acquireClaim(leasePaths(worktreePath), options.role, options.persistent, options.takeoverTaskId);
  try {
    // A cleaner or allocator may have won and released between path resolution and publication.
    if (canonicalWorktreePath(worktreePath, home, options.allocating) !== worktreePath) {
      throw new Error("Managed worktree changed while acquiring its lease.");
    }
    if (options.role !== "agent") return lease;

    // A second atomic claim avoids a scan-then-assign race between detached supervisors.
    const root = path.join(path.dirname(path.dirname(worktreePath)), "worktree-slots");
    for (let slot = 0; ; slot++) {
      const dir = path.join(root, String(slot));
      try {
        const claim = acquireClaim({ root, dir, worktreePath: dir }, options.role);
        return {
          ...lease, slot,
          assertHeld() { lease.assertHeld(); claim.assertHeld(); },
          trackChild(pid, startedAt) {
            lease.trackChild(pid, startedAt);
            claim.trackChild(pid, startedAt);
          },
          release() {
            try { claim.release(); } finally { lease.release(); }
          },
        };
      } catch (err) {
        if (!(err instanceof WorktreeLeaseConflictError)) throw err;
      }
    }
  } catch (err) {
    lease.release();
    throw err;
  }
}

export function activeTargetRepoLease(
  repoRoot: string,
  marshaiHome = getMarshaiHome()
): WorktreeLeaseRole | undefined {
  const lease = inspectTargetRepoLease(repoRoot, marshaiHome);
  return lease.active ? lease.role : undefined;
}

export function inspectTargetRepoLease(repoRoot: string, marshaiHome = getMarshaiHome()): {
  active: boolean;
  role?: WorktreeLeaseRole;
  token?: string;
  acquiredAt?: string;
} {
  const entry = readHolder(targetRepoLeasePaths(repoRoot, marshaiHome));
  if (!entry) return { active: false };
  const { holder, file } = entry;
  return {
    active: isActive(holder),
    role: holder.role,
    token: path.basename(file, ".json"),
    acquiredAt: holder.acquiredAt,
  };
}

export function acquireTargetRepoLease(options: {
  repoRoot: string;
  marshaiHome?: string;
  role?: WorktreeLeaseRole;
}): WorktreeLease {
  const home = options.marshaiHome ?? getMarshaiHome();
  const role = options.role ?? "promote";
  const paths = targetRepoLeasePaths(options.repoRoot, home);
  let lease: WorktreeLease;
  try {
    lease = acquireClaim(paths, role);
  } catch (err) {
    if (err instanceof WorktreeLeaseConflictError) {
      throw new WorktreeLeaseConflictError(err.role, `Target repository checkout lease already held by ${err.role}.`);
    }
    throw err;
  }
  try {
    if (canonicalTargetRepoPath(options.repoRoot) !== paths.worktreePath) {
      throw new Error("Target repository changed while acquiring its checkout lease.");
    }
    return lease;
  } catch (err) {
    lease.release();
    throw err;
  }
}

export function acquireTrustStoreLock(home: string): WorktreeLease {
  const root = path.join(home, "setup-locks");
  const dir = path.join(root, "trust");
  return acquireClaim({ root, dir, worktreePath: dir }, "human");
}

// Cancellation requests coalesce in a detached supervisor. Only one caller may
// turn that cancellation into a new execution, even in an unmanaged checkout.
export function acquireSteerLock(taskId: string, home: string): Pick<WorktreeLease, "release"> {
  const meta = resolveSafeTaskFile(taskId, "meta.json", home);
  if (!meta) throw new Error(`Missing or unsafe metadata for task "${taskId}".`);
  const root = path.dirname(meta);
  const dir = path.join(root, ".steer");
  try {
    return acquireClaim({ root, dir, worktreePath: dir }, "agent");
  } catch (err) {
    if (err instanceof WorktreeLeaseConflictError) throw new Error(`Task "${taskId}" is already being steered.`);
    throw err;
  }
}

function acquireClaim(
  paths: LeasePaths, role: WorktreeLeaseRole, persistent?: boolean, takeoverTaskId?: string
): WorktreeLease {
  const { worktreePath } = paths;
  const { pid, startedAt } = captureCurrentProcessIdentity();
  const holder = HolderSchema.parse({
    worktreePath, role, persistent, takeoverTaskId,
    owner: { pid, pidStartedAt: startedAt }, acquiredAt: new Date().toISOString(),
  });
  const token = randomUUID();
  const name = `${token}.json`;
  const file = path.join(paths.dir, name);
  publish(paths, name, holder);
  let released = false;
  const assertHeld = () => {
    if (released || readHolder(paths)?.file !== file) throw new Error("Worktree lease is no longer held.");
  };
  return {
    worktreePath,
    role: holder.role,
    token,
    assertHeld,
    trackChild(pid, pidStartedAt) {
      assertHeld();
      const child = IdentitySchema.parse({ pid, pidStartedAt });
      const tmp = path.join(paths.root, `.${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(tmp, JSON.stringify({ ...holder, child }), { flag: "wx", mode: 0o600 });
        assertClaimFile(tmp);
        assertHeld();
        fs.renameSync(tmp, file);
      } finally {
        if (safeDirectory(paths.root)) fs.rmSync(tmp, { force: true });
      }
    },
    release() {
      if (released) return;
      removeClaim(paths, file);
      released = true;
    },
  };
}
