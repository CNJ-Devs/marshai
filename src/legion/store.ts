import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CommanderAttributionSchema, LegionIdSchema, updateCommanderIndex } from "../commanders.js";
import { getMarshaiHome } from "../config.js";
import { captureCurrentProcessIdentity, probeLocalProcess } from "../liveness.js";
import { TaskRecordSchema } from "../store.js";
import { readBoundedTextFile, resolveSafeTaskFile, statSafeRegularFile } from "../ui/safe-fs.js";
import { DagRecordSchema, validateDag } from "./dag.js";
import { WargameVerdictSchema } from "./judge.js";
import { WargameRecordSchema } from "./wargame.js";
import type {
  LegionBoardMessage,
  LegionDagRecord,
  LegionMember,
  LegionPlan,
  LegionRecord,
  LegionView,
  WargameRecord,
  WargameVerdict,
} from "./types.js";

export const LegionOutcomeSchema = z.enum(["completed", "partial", "cancelled"]);

// Leave legacy extension fields untouched when validating ownership, kind and outcome.
const LegionRecordSchema = z.object({
  commander: CommanderAttributionSchema.optional(),
  kind: z.enum(["mission", "wargame"]).optional(),
  outcome: LegionOutcomeSchema.optional(),
});
const MAX_ACTIVITY_META_BYTES = 64 * 1024;
const ActivityMetaSchema = TaskRecordSchema.pick({
  taskId: true,
  status: true,
  updatedAt: true,
  pid: true,
});

export function readTaskActivity(
  taskId: string,
  silentSinceMs: number,
  marshaiHome = getMarshaiHome()
) {
  let log: ReturnType<typeof statSafeRegularFile> = null;
  try {
    const home = path.resolve(marshaiHome);
    if (!fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) return { log };
    const logPath = resolveSafeTaskFile(taskId, "output.log", home);
    log = logPath ? statSafeRegularFile(logPath) : null;
    if (log && log.mtimeMs > silentSinceMs) return { log };

    const metaPath = resolveSafeTaskFile(taskId, "meta.json", home);
    const raw = metaPath && readBoundedTextFile(metaPath, MAX_ACTIVITY_META_BYTES);
    if (raw && !raw.truncated) {
      const meta = ActivityMetaSchema.safeParse(JSON.parse(raw.text));
      if (meta.success && meta.data.taskId === taskId) {
        return {
          log,
          updatedAt: meta.data.updatedAt,
          pid: meta.data.status === "running" ? meta.data.pid : undefined,
        };
      }
    }
  } catch {
    // Missing, unsafe or partially written metadata must never discard a safe log timestamp.
  }
  return { log };
}

export interface LegionPaths {
  legionDir: string;
  metaPath: string;
  membersPath: string;
  planPath: string;
  dagPath: string;
  wargamePath: string;
  judgeGenerationPath: string;
  verdictPath: string;
  viewPath: string;
  boardPath: string;
  lockPath: string;
}

export function createLegionId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const suffix = crypto.randomBytes(3).toString("hex");
  return `lgn_${stamp}_${suffix}`;
}

export function assertSafeLegionId(legionId: string): string {
  if (!legionId || !LegionIdSchema.safeParse(legionId).success) {
    throw new Error(`Invalid legion_id "${legionId}".`);
  }
  return legionId;
}

export function getLegionsRoot(marshaiHome = getMarshaiHome()): string {
  assertSafeDir(path.resolve(marshaiHome), "MARSHAI_HOME");
  return path.join(marshaiHome, "legions");
}

function assertNotSymlinkIfExists(targetPath: string, label: string): void {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing symlink for ${label}: ${targetPath}`);
  }
}

function assertSafeDir(dirPath: string, label: string): void {
  assertNotSymlinkIfExists(dirPath, label);
  const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error(`Expected directory for ${label}: ${dirPath}`);
  }
}

function isContained(rootDir: string, candidate: string): boolean {
  const rel = path.relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function getLegionPaths(
  legionId: string,
  marshaiHome = getMarshaiHome()
): LegionPaths {
  const safeId = assertSafeLegionId(legionId);
  const root = path.resolve(getLegionsRoot(marshaiHome));
  const legionDir = path.resolve(root, safeId);
  if (!isContained(root, legionDir)) {
    throw new Error(`Legion path escapes MARSHAI_HOME: ${legionId}`);
  }
  return {
    legionDir,
    metaPath: path.join(legionDir, "meta.json"),
    membersPath: path.join(legionDir, "members.json"),
    planPath: path.join(legionDir, "plan.json"),
    dagPath: path.join(legionDir, "dag.json"),
    wargamePath: path.join(legionDir, "wargame.json"),
    judgeGenerationPath: path.join(legionDir, ".judge-generation"),
    verdictPath: path.join(legionDir, "verdict.json"),
    viewPath: path.join(legionDir, "view.json"),
    boardPath: path.join(legionDir, "board.jsonl"),
    lockPath: path.join(legionDir, ".lock"),
  };
}

export function assertSafeLegionDir(
  legionId: string,
  marshaiHome = getMarshaiHome()
): LegionPaths {
  const root = getLegionsRoot(marshaiHome);
  assertSafeDir(root, "legions root");
  const paths = getLegionPaths(legionId, marshaiHome);
  assertSafeDir(paths.legionDir, `legion directory "${legionId}"`);
  if (fs.existsSync(root) && fs.existsSync(paths.legionDir)) {
    const realRoot = fs.realpathSync.native(root);
    const realDir = fs.realpathSync.native(paths.legionDir);
    if (!isContained(realRoot, realDir) || realRoot === realDir) {
      throw new Error(`Legion directory escapes MARSHAI_HOME: ${legionId}`);
    }
  }
  return paths;
}

function ensureLegionDir(legionId: string, marshaiHome = getMarshaiHome()): LegionPaths {
  const root = getLegionsRoot(marshaiHome);
  assertSafeDir(root, "legions root");
  fs.mkdirSync(root, { recursive: true });
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  fs.mkdirSync(paths.legionDir, { recursive: true });
  return paths;
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_ZOMBIE_PROBE_INTERVAL_MS = 500;
const LOCK_TOKEN_RE = /^(\d+)-[0-9a-f-]+$/;
const PENDING_LOCK_DIR_RE = /^\.lock\.(\d+-[0-9a-f-]+)\.tmp$/;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_ARR, 0, 0, Math.max(1, ms));
}

function sameFile(current: fs.Stats | undefined, expected: fs.Stats): boolean {
  return current !== undefined && current.ino === expected.ino && current.dev === expected.dev;
}

function assertSafeLockDir(dirPath: string): fs.Stats | undefined {
  const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing symlink for legion lock: ${dirPath}`);
  }
  if (stat && !stat.isDirectory()) {
    throw new Error(`Expected directory for legion lock: ${dirPath}`);
  }
  return stat;
}

function assertSafeLockTokenFile(filePath: string): fs.Stats | undefined {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing symlink for legion lock token: ${filePath}`);
  }
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error(`Refusing unsafe legion lock token: ${filePath}`);
  }
  return stat;
}

function readLockTokenStartedAt(tokenPath: string, expectedStat: fs.Stats): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      tokenPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !sameFile(stat, expectedStat)) return undefined;
    const raw = fs.readFileSync(fd, "utf8").trim();
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { startedAt?: unknown };
    return typeof parsed.startedAt === "string" && parsed.startedAt.trim()
      ? parsed.startedAt.trim()
      : undefined;
  } catch {
    return undefined;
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

function isLockOwnerDead(
  pid: number,
  startedAt: string | undefined,
  ageMs: number,
  lastZombieProbe: Map<string, number>,
  probeKey: string
): boolean {
  if (pid === process.pid) {
    if (startedAt) {
      const self = captureCurrentProcessIdentity();
      if (self.startedAt && self.startedAt !== startedAt) {
        return true;
      }
    }
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return ageMs >= LOCK_STALE_MS;
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return true;
    if (code !== "EPERM" || !startedAt) return false;
  }
  const now = Date.now();
  const lastProbe = lastZombieProbe.get(probeKey);
  const shouldProbe =
    startedAt !== undefined
      ? lastProbe === undefined || now - lastProbe >= LOCK_ZOMBIE_PROBE_INTERVAL_MS
      : ageMs >= LOCK_ZOMBIE_PROBE_INTERVAL_MS &&
        (lastProbe === undefined || now - lastProbe >= LOCK_ZOMBIE_PROBE_INTERVAL_MS);
  if (!shouldProbe) {
    return false;
  }
  lastZombieProbe.set(probeKey, now);
  const probed = probeLocalProcess(pid, startedAt);
  if (!probed.alive) return true;
  if (startedAt && probed.startedAt && probed.startedAt !== startedAt) {
    return true;
  }
  return false;
}

// Each claimant publishes a non-empty directory atomically. A delayed stale-owner cleanup can
// only unlink its observed token, and rmdir cannot remove a successor's non-empty lock.
function releaseLegionLockClaim(
  legionDir: string,
  legionDirStat: fs.Stats,
  claimDir: string,
  token: string
): void {
  if (!sameFile(fs.lstatSync(legionDir, { throwIfNoEntry: false }), legionDirStat)) {
    return;
  }
  const dirStat = fs.lstatSync(claimDir, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  const ownerPath = path.join(claimDir, token);
  const ownerStat = fs.lstatSync(ownerPath, { throwIfNoEntry: false });
  if (ownerStat && !ownerStat.isSymbolicLink() && ownerStat.isFile() && ownerStat.nlink === 1) {
    fs.rmSync(ownerPath, { force: true });
  }
  try {
    fs.rmdirSync(claimDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "";
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code)) {
      throw err;
    }
  }
}

function sweepOrphanedPendingLocks(
  legionDir: string,
  legionDirStat: fs.Stats,
  ownPendingDir: string,
  lastZombieProbe: Map<string, number>
): void {
  try {
    if (!sameFile(fs.lstatSync(legionDir, { throwIfNoEntry: false }), legionDirStat)) {
      return;
    }
    const entries = fs.readdirSync(legionDir, { withFileTypes: true });
    for (const entry of entries) {
      const match = PENDING_LOCK_DIR_RE.exec(entry.name);
      if (!match) continue;
      const dirPath = path.join(legionDir, entry.name);
      if (dirPath === ownPendingDir) continue;
      const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      const dirAgeMs = Math.max(0, Date.now() - stat.mtimeMs);
      if (dirAgeMs < LOCK_STALE_MS) continue;

      let inner: string[];
      try {
        inner = fs.readdirSync(dirPath);
      } catch {
        continue;
      }
      if (inner.length === 0) {
        try {
          fs.rmdirSync(dirPath);
        } catch {
          // Ignore concurrent races.
        }
        continue;
      }
      const token = match[1]!;
      if (inner.length !== 1 || inner[0] !== token) continue;
      const tokenPath = path.join(dirPath, token);
      const tokenStat = fs.lstatSync(tokenPath, { throwIfNoEntry: false });
      if (!tokenStat || tokenStat.isSymbolicLink() || !tokenStat.isFile() || tokenStat.nlink !== 1) {
        continue;
      }
      const effectiveAgeMs = Math.max(0, Date.now() - Math.min(stat.mtimeMs, tokenStat.mtimeMs));
      if (effectiveAgeMs < LOCK_STALE_MS) continue;
      const pid = Number.parseInt(token.split("-", 1)[0]!, 10);
      const startedAt = readLockTokenStartedAt(tokenPath, tokenStat);
      if (isLockOwnerDead(pid, startedAt, effectiveAgeMs, lastZombieProbe, `pending:${token}`)) {
        releaseLegionLockClaim(legionDir, legionDirStat, dirPath, token);
      }
    }
  } catch {
    // Orphan sweep is best-effort and must never disrupt lock acquisition.
  }
}

function tryRecoverLegacyFileLock(
  lockPath: string,
  stat: fs.Stats,
  lastZombieProbe: Map<string, number>
): void {
  if (stat.nlink !== 1) {
    throw new Error(`Refusing unsafe legacy legion lock: ${lockPath}`);
  }
  const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
  let raw = "";
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      lockPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const openedStat = fs.fstatSync(fd);
    if (!openedStat.isFile() || !sameFile(openedStat, stat)) return;
    raw = fs.readFileSync(fd, "utf8").trim();
  } catch {
    return;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  let canUnlink = false;
  if (/^\d+$/.test(raw)) {
    const pid = Number.parseInt(raw, 10);
    canUnlink = isLockOwnerDead(pid, undefined, ageMs, lastZombieProbe, `legacy:${stat.dev}:${stat.ino}:${pid}`);
  } else if (ageMs >= LOCK_STALE_MS) {
    canUnlink = true;
  }
  if (!canUnlink) return;

  try {
    const current = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (current && !current.isSymbolicLink() && current.isFile() && sameFile(current, stat)) {
      fs.unlinkSync(lockPath);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "";
    // EISDIR/EPERM can occur if another process already migrated .lock to a directory.
    if (!["ENOENT", "EISDIR", "EPERM"].includes(code)) {
      throw err;
    }
  }
}

function tryRecoverStaleLegionLock(
  legionDir: string,
  legionDirStat: fs.Stats,
  lockPath: string,
  ownPendingDir: string,
  lastZombieProbe: Map<string, number>
): void {
  if (!sameFile(fs.lstatSync(legionDir, { throwIfNoEntry: false }), legionDirStat)) {
    throw new Error(`Legion directory changed while acquiring lock: ${legionDir}`);
  }
  sweepOrphanedPendingLocks(legionDir, legionDirStat, ownPendingDir, lastZombieProbe);
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink for legion lock: ${lockPath}`);
  }
  if (stat.isFile()) {
    tryRecoverLegacyFileLock(lockPath, stat, lastZombieProbe);
    return;
  }
  if (!stat.isDirectory()) {
    throw new Error(`Refusing unsafe legion lock: ${lockPath}`);
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw err;
  }

  if (entries.length === 0) {
    try {
      fs.rmdirSync(lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "";
      if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(code)) throw err;
    }
    return;
  }

  for (const entry of entries) {
    if (!LOCK_TOKEN_RE.test(entry)) {
      throw new Error(`Refusing unsafe legion lock: ${lockPath}`);
    }
    assertSafeLockTokenFile(path.join(lockPath, entry));
  }

  const token = entries[0]!;
  const match = LOCK_TOKEN_RE.exec(token)!;
  const tokenPath = path.join(lockPath, token);
  const tokenStat = assertSafeLockTokenFile(tokenPath);
  if (!tokenStat) return;

  const pid = Number.parseInt(match[1]!, 10);
  const startedAt = readLockTokenStartedAt(tokenPath, tokenStat);
  const ageMs = Math.max(0, Date.now() - Math.min(stat.mtimeMs, tokenStat.mtimeMs));
  if (!isLockOwnerDead(pid, startedAt, ageMs, lastZombieProbe, `token:${token}`)) {
    return;
  }
  releaseLegionLockClaim(legionDir, legionDirStat, lockPath, token);
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

interface LegionLockContext {
  legionDir: string;
  legionDirStat: fs.Stats;
  lockPath: string;
  token: string;
  pendingDir: string;
  lastZombieProbe: Map<string, number>;
}

function prepareLegionLock(legionId: string, marshaiHome: string): LegionLockContext {
  const paths = ensureLegionDir(legionId, marshaiHome);
  const legionDirStat = fs.lstatSync(paths.legionDir);
  if (!legionDirStat.isDirectory() || legionDirStat.isSymbolicLink()) {
    throw new Error(`Expected directory for legion "${legionId}": ${paths.legionDir}`);
  }
  assertNotSymlinkIfExists(paths.lockPath, "legion lock");
  const self = captureCurrentProcessIdentity();
  const token = `${self.pid}-${crypto.randomUUID()}`;
  const pendingDir = path.join(paths.legionDir, `.lock.${token}.tmp`);
  fs.mkdirSync(pendingDir, { mode: 0o700 });
  try {
    const payload = JSON.stringify({
      pid: self.pid,
      ...(self.startedAt ? { startedAt: self.startedAt } : {}),
      at: Date.now(),
    });
    fs.writeFileSync(path.join(pendingDir, token), payload, { flag: "wx", mode: 0o600 });
  } catch (err) {
    try {
      releaseLegionLockClaim(paths.legionDir, legionDirStat, pendingDir, token);
    } catch (releaseErr) {
      console.error(
        `[marshai] failed to clean up pending legion lock for "${legionId}": ${
          releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
        }`
      );
    }
    throw err;
  }
  return {
    legionDir: paths.legionDir,
    legionDirStat,
    lockPath: paths.lockPath,
    token,
    pendingDir,
    lastZombieProbe: new Map(),
  };
}

function tryAcquireLegionLockOnce(ctx: LegionLockContext): boolean {
  if (!sameFile(fs.lstatSync(ctx.legionDir, { throwIfNoEntry: false }), ctx.legionDirStat)) {
    throw new Error(`Legion directory changed while acquiring lock: ${ctx.legionDir}`);
  }
  const existing = fs.lstatSync(ctx.lockPath, { throwIfNoEntry: false });
  if (existing) {
    tryRecoverStaleLegionLock(
      ctx.legionDir,
      ctx.legionDirStat,
      ctx.lockPath,
      ctx.pendingDir,
      ctx.lastZombieProbe
    );
    const afterRecovery = fs.lstatSync(ctx.lockPath, { throwIfNoEntry: false });
    if (afterRecovery) {
      return false;
    }
  }
  try {
    fs.renameSync(ctx.pendingDir, ctx.lockPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "";
    if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") {
      return false;
    }
    if (code === "EPERM" && fs.lstatSync(ctx.lockPath, { throwIfNoEntry: false })) {
      return false;
    }
    throw err;
  }
}

function assertLegionLockHeld(ctx: LegionLockContext): void {
  if (!sameFile(fs.lstatSync(ctx.legionDir, { throwIfNoEntry: false }), ctx.legionDirStat)) {
    throw new Error(`Legion directory changed while holding lock: ${ctx.legionDir}`);
  }
  if (!assertSafeLockDir(ctx.lockPath) || !assertSafeLockTokenFile(path.join(ctx.lockPath, ctx.token))) {
    throw new Error(`Legion state lock ownership lost: ${ctx.lockPath}`);
  }
}

function releaseLegionLockBestEffort(legionId: string, ctx: LegionLockContext, acquired: boolean): void {
  try {
    releaseLegionLockClaim(
      ctx.legionDir,
      ctx.legionDirStat,
      acquired ? ctx.lockPath : ctx.pendingDir,
      ctx.token
    );
  } catch (err) {
    console.error(
      `[marshai] failed to release legion state lock for "${legionId}": ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

export interface LegionLockOptions {
  waitMs?: number;
}

/** Acquires a cross-process atomic directory+token lock around a synchronous legion state section. */
export function withLegionFileLockSync<T>(
  legionId: string,
  fn: () => T,
  marshaiHome = getMarshaiHome(),
  options?: LegionLockOptions
): T {
  const ctx = prepareLegionLock(legionId, marshaiHome);
  const waitMs = Math.max(0, options?.waitMs ?? LOCK_WAIT_MS);
  const deadline = Date.now() + waitMs;
  let acquired = false;
  let backoff = 8;

  try {
    while (!acquired) {
      acquired = tryAcquireLegionLockOnce(ctx);
      if (acquired) break;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring legion state lock for "${legionId}".`);
      }
      sleepSync(backoff);
      backoff = Math.min(50, Math.round(backoff * 1.5));
    }
    assertLegionLockHeld(ctx);
    sweepOrphanedPendingLocks(ctx.legionDir, ctx.legionDirStat, ctx.pendingDir, ctx.lastZombieProbe);
    return fn();
  } finally {
    releaseLegionLockBestEffort(legionId, ctx, acquired);
  }
}

/** Acquires a cross-process atomic directory+token lock around an async or sync legion state section. */
export async function withLegionFileLock<T>(
  legionId: string,
  fn: () => Promise<T> | T,
  marshaiHome = getMarshaiHome(),
  options?: LegionLockOptions
): Promise<T> {
  const ctx = prepareLegionLock(legionId, marshaiHome);
  const waitMs = Math.max(0, options?.waitMs ?? LOCK_WAIT_MS);
  const deadline = Date.now() + waitMs;
  let acquired = false;
  let backoff = 8;

  try {
    while (!acquired) {
      acquired = tryAcquireLegionLockOnce(ctx);
      if (acquired) break;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring legion state lock for "${legionId}".`);
      }
      await new Promise((resolve) => setTimeout(resolve, backoff));
      backoff = Math.min(50, Math.round(backoff * 1.5));
    }
    assertLegionLockHeld(ctx);
    sweepOrphanedPendingLocks(ctx.legionDir, ctx.legionDirStat, ctx.pendingDir, ctx.lastZombieProbe);
    const result = fn();
    if (isPromiseLike(result)) {
      return await result;
    }
    return result;
  } finally {
    releaseLegionLockBestEffort(legionId, ctx, acquired);
  }
}

function writeJsonAtomic(filePath: string, value: unknown, label: string): void {
  assertNotSymlinkIfExists(filePath, label);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  const fd = fs.openSync(tmpPath, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

function readJsonSafe<T>(filePath: string, label: string, parse?: (value: unknown) => T): T | null {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) throw new Error(`Refusing symlink for ${label}: ${filePath}`);
  if (!stat.isFile()) {
    throw new Error(`Expected regular file for ${label}: ${filePath}`);
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Expected regular file for ${label}: ${filePath}`);
    const value = JSON.parse(fs.readFileSync(fd, "utf8"));
    return parse ? parse(value) : value as T;
  } finally {
    fs.closeSync(fd);
  }
}

export function saveLegion(
  record: LegionRecord,
  marshaiHome = getMarshaiHome()
): void {
  LegionRecordSchema.parse(record);
  const paths = ensureLegionDir(record.legionId, marshaiHome);
  writeJsonAtomic(paths.metaPath, record, "legion meta");
  updateCommanderIndex(marshaiHome, "legions", record.legionId, loadLegion);
}

export function loadLegion(
  legionId: string,
  marshaiHome = getMarshaiHome()
): LegionRecord | null {
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  const record = readJsonSafe<LegionRecord>(paths.metaPath, "legion meta");
  if (!record) return null;
  if (record.legionId !== legionId) throw new Error("Mismatched legion ID.");
  const { kind = "mission" } = LegionRecordSchema.parse(record);
  return { ...record, kind };
}

export function listLegions(
  limit = 50,
  marshaiHome = getMarshaiHome(),
  kind?: LegionRecord["kind"]
): LegionRecord[] {
  const root = getLegionsRoot(marshaiHome);
  assertSafeDir(root, "legions root");
  if (!fs.existsSync(root)) {
    return [];
  }
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const results: LegionRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    try {
      const rec = loadLegion(entry.name, marshaiHome);
      if (rec && (!kind || rec.kind === kind)) results.push(rec);
    } catch {
      // Skip invalid or unreadable legion directories.
    }
  }
  results.sort((a, b) => {
    if (a.status !== b.status) return a.status === "active" ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  return results.slice(0, Math.max(0, limit));
}

export function saveMembers(
  legionId: string,
  members: LegionMember[],
  marshaiHome = getMarshaiHome()
): void {
  const paths = ensureLegionDir(legionId, marshaiHome);
  writeJsonAtomic(paths.membersPath, members, "legion members");
}

export function loadMembers(
  legionId: string,
  marshaiHome = getMarshaiHome()
): LegionMember[] {
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  return readJsonSafe<LegionMember[]>(paths.membersPath, "legion members") ?? [];
}

export function savePlan(
  legionId: string,
  plan: LegionPlan,
  marshaiHome = getMarshaiHome()
): void {
  const paths = ensureLegionDir(legionId, marshaiHome);
  writeJsonAtomic(paths.planPath, plan, "legion plan");
}

export function loadPlan(
  legionId: string,
  marshaiHome = getMarshaiHome()
): LegionPlan | null {
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  return readJsonSafe<LegionPlan>(paths.planPath, "legion plan");
}

export function saveDag(
  legionId: string,
  dag: LegionDagRecord,
  marshaiHome = getMarshaiHome()
): void {
  if (dag.legionId !== legionId) throw new Error("Mismatched DAG legion ID.");
  const record = DagRecordSchema.parse(dag);
  validateDag(record.nodes);
  const paths = ensureLegionDir(legionId, marshaiHome);
  writeJsonAtomic(paths.dagPath, record, "legion DAG");
}

export function loadDag(
  legionId: string,
  marshaiHome = getMarshaiHome()
): LegionDagRecord | null {
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  const dag = readJsonSafe(paths.dagPath, "legion DAG", value => DagRecordSchema.parse(value));
  if (dag && dag.legionId !== legionId) throw new Error("Mismatched DAG legion ID.");
  return dag;
}

export function saveWargame(
  legionId: string, wargame: WargameRecord, marshaiHome = getMarshaiHome()
): void {
  if (wargame.legionId !== legionId) throw new Error("Mismatched Wargame legion ID.");
  const record = WargameRecordSchema.parse(wargame);
  const paths = ensureLegionDir(legionId, marshaiHome);
  writeJsonAtomic(paths.wargamePath, record, "legion Wargame");
}

export function loadWargame(legionId: string, marshaiHome = getMarshaiHome()): WargameRecord | null {
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  const record = readJsonSafe(paths.wargamePath, "legion Wargame", value => WargameRecordSchema.parse(value));
  if (record && record.legionId !== legionId) throw new Error("Mismatched Wargame legion ID.");
  return record;
}

// The dashboard exposes wargame.json and verdict.json verbatim, including during a re-judge.
const JudgeGenerations = z.object({
  issued: z.number().int().nonnegative().safe(),
  closedThrough: z.number().int().nonnegative().safe(),
  verdictId: z.string().optional(),
}).refine(state => state.closedThrough <= state.issued);

export function loadJudgeGenerations(legionId: string, marshaiHome = getMarshaiHome()): z.infer<typeof JudgeGenerations> {
  const { judgeGenerationPath } = assertSafeLegionDir(legionId, marshaiHome);
  return readJsonSafe(judgeGenerationPath, "Wargame judge generations", value => JudgeGenerations.parse(value))
    ?? { issued: 0, closedThrough: 0 };
}

export function saveJudgeGenerations(
  legionId: string, state: z.infer<typeof JudgeGenerations>, marshaiHome = getMarshaiHome()
): void {
  const { judgeGenerationPath } = assertSafeLegionDir(legionId, marshaiHome);
  writeJsonAtomic(judgeGenerationPath, JudgeGenerations.parse(state), "Wargame judge generations");
}

export function saveWargameVerdict(
  legionId: string, verdict: WargameVerdict, marshaiHome = getMarshaiHome()
): void {
  if (verdict.legion_id !== legionId) throw new Error("Mismatched verdict legion ID.");
  const record = WargameVerdictSchema.parse(verdict);
  const paths = ensureLegionDir(legionId, marshaiHome);
  writeJsonAtomic(paths.verdictPath, record, "Wargame verdict");
}

export function loadWargameVerdict(legionId: string, marshaiHome = getMarshaiHome()): WargameVerdict | null {
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  const verdict = readJsonSafe(paths.verdictPath, "Wargame verdict", value => WargameVerdictSchema.parse(value));
  if (verdict && verdict.legion_id !== legionId) throw new Error("Mismatched verdict legion ID.");
  return verdict;
}

export function saveView(
  legionId: string,
  view: LegionView,
  marshaiHome = getMarshaiHome()
): void {
  const paths = ensureLegionDir(legionId, marshaiHome);
  writeJsonAtomic(paths.viewPath, view, "legion view");
}

export function loadView(
  legionId: string,
  marshaiHome = getMarshaiHome()
): LegionView | null {
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  return readJsonSafe<LegionView>(paths.viewPath, "legion view");
}

function assertBoardFileIfExists(boardPath: string): fs.Stats | undefined {
  const stat = fs.lstatSync(boardPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`Refusing symlink for legion board: ${boardPath}`);
  if (stat && !stat.isFile()) throw new Error(`Expected regular file for legion board: ${boardPath}`);
  return stat;
}

function parseBoardLine(rawLine: string): LegionBoardMessage | undefined {
  const line = rawLine.trim();
  if (!line) return;
  try {
    return JSON.parse(line);
  } catch {
    return;
  }
}

interface BoardFilter {
  channel?: string;
  sinceSeq?: number;
  author?: string;
}

export function matchesBoardMessage(message: LegionBoardMessage, filter: BoardFilter): boolean {
  return (filter.sinceSeq === undefined || message.seq > filter.sinceSeq) &&
    (!filter.channel || message.channel === filter.channel) &&
    (!filter.author || message.author === filter.author);
}

export function readBoardMessages(
  legionId: string,
  options?: BoardFilter & { limit?: number },
  marshaiHome = getMarshaiHome()
): LegionBoardMessage[] {
  const limit = options?.limit;
  if (limit && Number.isSafeInteger(limit) && limit > 0) {
    return withBoardReader(legionId, marshaiHome, (fd, stat) => {
      const recent: LegionBoardMessage[] = [];
      for (const line of reverseBoardLines(fd, stat.size)) {
        const parsed = parseBoardLine(line.text);
        if (typeof parsed?.seq !== "number") continue;
        if (options.sinceSeq !== undefined && parsed.seq <= options.sinceSeq) break;
        if (!matchesBoardMessage(parsed, options)) continue;
        recent.push(parsed);
        if (recent.length === limit) break;
      }
      return recent.reverse();
    }) ?? [];
  }
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  if (!assertBoardFileIfExists(paths.boardPath)) return [];
  const content = fs.readFileSync(paths.boardPath, "utf8");
  if (!content) return [];

  const messages: LegionBoardMessage[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const parsed = parseBoardLine(rawLine);
    if (typeof parsed?.seq !== "number") continue;
    if (options && !matchesBoardMessage(parsed, options)) continue;
    messages.push(parsed);
  }

  if (options?.limit !== undefined && options.limit >= 0) {
    return messages.slice(-options.limit);
  }
  return messages;
}

const BOARD_BLOCK_BYTES = 64 * 1024;

class ShortBoardRead extends Error {}

function readBoardBlock(fd: number, start: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const n = fs.readSync(fd, bytes, offset, length - offset, start + offset);
    if (!n) throw new ShortBoardRead("Legion board changed while reading.");
    offset += n;
  }
  return bytes;
}

function withBoardReader<T>(
  legionId: string, home: string, read: (fd: number, stat: fs.Stats, boardPath: string) => T
): T | undefined {
  const { boardPath } = assertSafeLegionDir(legionId, home);
  const before = assertBoardFileIfExists(boardPath);
  if (!before) return;
  const fd = fs.openSync(boardPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) {
      throw new Error("Legion board changed while opening.");
    }
    try {
      return read(fd, stat, boardPath);
    } catch (error) {
      // Readers run without the writer lock. A concurrent tail repair may have shortened the file.
      if (!(error instanceof ShortBoardRead)) throw error;
      return read(fd, fs.fstatSync(fd), boardPath);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function* reverseBoardLines(fd: number, size: number) {
  let parts: Buffer[] = [];
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - BOARD_BLOCK_BYTES);
    const block = readBoardBlock(fd, start, end - start);
    for (let right = block.length; right > 0;) {
      const lf = block.lastIndexOf(0x0a, right - 1);
      parts.push(block.subarray(lf + 1, right));
      if (lf >= 0 || start === 0) {
        const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts.reverse());
        yield { start: start + lf + 1, text: bytes.toString("utf8") };
        parts = [];
      }
      right = lf;
    }
    end = start;
  }
}

function lastBoardSeq(fd: number, size: number, repair: boolean): number {
  for (const line of reverseBoardLines(fd, size)) {
    const message = parseBoardLine(line.text);
    if (repair && line.start < size) {
      // Only the unterminated suffix may be repaired. Keep even malformed older rows byte-for-byte.
      if (message === undefined) fs.ftruncateSync(fd, line.start);
      else fs.writeFileSync(fd, "\n");
    }
    repair = false;
    if (typeof message?.seq === "number") return message.seq;
  }
  return 0;
}

export function readLatestBoardSeq(
  legionId: string,
  marshaiHome = getMarshaiHome()
): number {
  return withBoardReader(legionId, marshaiHome, (fd, stat) => lastBoardSeq(fd, stat.size, false)) ?? 0;
}

function scanBoard(fd: number, start: number, size: number, visit: (message: LegionBoardMessage) => void) {
  let parts: Buffer[] = [];
  const accept = (bytes: Buffer) => {
    const message = parseBoardLine(bytes.toString("utf8"));
    if (typeof message?.seq === "number") visit(message);
  };
  for (let pos = start; pos < size; pos += BOARD_BLOCK_BYTES) {
    const block = readBoardBlock(fd, pos, Math.min(BOARD_BLOCK_BYTES, size - pos));
    let left = 0;
    while (left < block.length) {
      const lf = block.indexOf(0x0a, left);
      if (lf < 0) {
        parts.push(block.subarray(left));
        break;
      }
      const tail = block.subarray(left, lf);
      accept(parts.length ? Buffer.concat([...parts, tail]) : tail);
      parts = [];
      left = lf + 1;
    }
  }
  if (parts.length) accept(Buffer.concat(parts));
}

// The append-only prefix is reusable only at a complete line boundary. Probe both ends
// on growth so replacement, truncation and tail repair can fall back to a cold scan.
function boardBoundary(fd: number, size: number): Buffer {
  if (size <= 2048) return readBoardBlock(fd, 0, size);
  return Buffer.concat([readBoardBlock(fd, 0, 1024), readBoardBlock(fd, size - 1024, 1024)]);
}

export function createBoardIndex<T>(empty: () => T) {
  const cache = new Map<string, { stat: fs.Stats; boundary: Buffer; context: string; state: T }>();
  return (legionId: string, home: string, context: string, add: (state: T, message: LegionBoardMessage) => void): T =>
    withBoardReader(legionId, home, (fd, stat, boardPath) => {
      const prev = cache.get(boardPath);
      cache.delete(boardPath);
      const sameFile = prev && prev.context === context && prev.stat.dev === stat.dev &&
        prev.stat.ino === stat.ino && prev.stat.birthtimeMs === stat.birthtimeMs;
      if (sameFile && stat.size === prev.stat.size && stat.mtimeMs === prev.stat.mtimeMs &&
          stat.ctimeMs === prev.stat.ctimeMs) {
        cache.set(boardPath, prev);
        return prev.state;
      }
      const growing = sameFile && stat.size > prev.stat.size &&
        boardBoundary(fd, prev.stat.size).equals(prev.boundary);
      const state = growing ? prev.state : empty();
      scanBoard(fd, growing ? prev.stat.size : 0, stat.size, message => add(state, message));
      const boundary = boardBoundary(fd, stat.size);
      const after = fs.fstatSync(fd);
      if (boundary.at(-1) === 0x0a && stat.size === after.size && stat.ctimeMs === after.ctimeMs) {
        if (cache.size >= 100) cache.delete(cache.keys().next().value!);
        cache.set(boardPath, { stat, boundary, context, state });
      }
      return state;
    }) ?? empty();
}

/** Callers hold the legion lock across tail repair, sequence allocation and append. */
export function appendBoardMessage(
  legionId: string,
  draft: Omit<LegionBoardMessage, "seq" | "legionId">,
  marshaiHome = getMarshaiHome()
): LegionBoardMessage {
  const paths = ensureLegionDir(legionId, marshaiHome);
  assertBoardFileIfExists(paths.boardPath);
  const flags =
    fs.constants.O_RDWR |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(paths.boardPath, flags, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Expected regular file for legion board: ${paths.boardPath}`);
    }
    const entry: LegionBoardMessage = { ...draft, seq: lastBoardSeq(fd, stat.size, true) + 1, legionId };
    fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  } finally {
    fs.closeSync(fd);
  }
}
