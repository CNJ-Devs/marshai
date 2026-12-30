import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getMarshaiHome } from "../config.js";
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

const LEGION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
// Validate only the discriminator so legacy metadata and extension fields round-trip unchanged.
const LegionRecordSchema = z.object({
  kind: z.enum(["mission", "wargame"]).optional(),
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
  if (!legionId || !LEGION_ID_RE.test(legionId)) {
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
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_ARR, 0, 0, Math.max(1, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function tryRecoverStaleLock(lockPath: string): void {
  try {
    const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return;
    const ageMs = Date.now() - stat.mtimeMs;
    if (ageMs < LOCK_STALE_MS) {
      try {
        const raw = fs.readFileSync(lockPath, "utf8").trim();
        const pid = Number.parseInt(raw, 10);
        if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid) && ageMs > 500) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Lock disappeared or unreadable while checking.
      }
      return;
    }
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore race if another process already unlinked the stale lock.
  }
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function releaseLockFile(lockPath: string, fd: number, lockStat: fs.Stats | null): void {
  try {
    let shouldUnlink = lockStat === null;
    if (lockStat !== null) {
      const currentStat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      shouldUnlink =
        currentStat !== undefined &&
        !currentStat.isSymbolicLink() &&
        currentStat.dev === lockStat.dev &&
        currentStat.ino === lockStat.ino;
    }
    if (shouldUnlink) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Ignore unlink/stat races.
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
}

/** Acquires a cross-process O_CREAT|O_EXCL lockfile around a synchronous legion state section. */
export function withLegionFileLockSync<T>(
  legionId: string,
  fn: () => T,
  marshaiHome = getMarshaiHome()
): T {
  const paths = ensureLegionDir(legionId, marshaiHome);
  assertNotSymlinkIfExists(paths.lockPath, "legion lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd: number | null = null;
  let backoff = 8;

  while (fd === null) {
    try {
      fd = fs.openSync(paths.lockPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
      tryRecoverStaleLock(paths.lockPath);
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring legion state lock for "${legionId}".`);
      }
      sleepSync(backoff);
      backoff = Math.min(50, Math.round(backoff * 1.5));
    }
  }

  let lockStat: fs.Stats | null = null;
  try {
    lockStat = fs.fstatSync(fd);
    fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
    return fn();
  } finally {
    releaseLockFile(paths.lockPath, fd, lockStat);
  }
}

/** Acquires a cross-process O_CREAT|O_EXCL lockfile around an async or sync legion state section. */
export async function withLegionFileLock<T>(
  legionId: string,
  fn: () => Promise<T> | T,
  marshaiHome = getMarshaiHome()
): Promise<T> {
  const paths = ensureLegionDir(legionId, marshaiHome);
  assertNotSymlinkIfExists(paths.lockPath, "legion lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd: number | null = null;
  let backoff = 8;

  while (fd === null) {
    try {
      fd = fs.openSync(paths.lockPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
      tryRecoverStaleLock(paths.lockPath);
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring legion state lock for "${legionId}".`);
      }
      await new Promise((resolve) => setTimeout(resolve, backoff));
      backoff = Math.min(50, Math.round(backoff * 1.5));
    }
  }

  let lockStat: fs.Stats | null = null;
  try {
    lockStat = fs.fstatSync(fd);
    fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
    const result = fn();
    if (isPromiseLike(result)) {
      return await result;
    }
    return result;
  } finally {
    releaseLockFile(paths.lockPath, fd, lockStat);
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
  const paths = ensureLegionDir(record.legionId, marshaiHome);
  writeJsonAtomic(paths.metaPath, record, "legion meta");
}

export function loadLegion(
  legionId: string,
  marshaiHome = getMarshaiHome()
): LegionRecord | null {
  const paths = assertSafeLegionDir(legionId, marshaiHome);
  const record = readJsonSafe<LegionRecord>(paths.metaPath, "legion meta");
  if (!record) return null;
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

export function readLatestBoardSeq(
  legionId: string,
  marshaiHome = getMarshaiHome()
): number {
  const all = readBoardMessages(legionId, undefined, marshaiHome);
  return all.length > 0 ? all[all.length - 1]!.seq : 0;
}

function prepareBoardAppend(fd: number): number {
  const bytes = fs.readFileSync(fd);
  let end = bytes.length;
  while (end > 0) {
    const start = bytes.lastIndexOf("\n", end - 1) + 1;
    const message = parseBoardLine(bytes.toString("utf8", start, end));
    if (end === bytes.length && start < end) {
      // A crash can leave a complete record missing only its delimiter, or split a UTF-8 character.
      if (message === undefined) fs.ftruncateSync(fd, start);
      else fs.writeFileSync(fd, "\n");
    }
    if (typeof message?.seq === "number") return message.seq + 1;
    end = start - 1;
  }
  return 1;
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
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error(`Expected regular file for legion board: ${paths.boardPath}`);
    }
    const entry: LegionBoardMessage = { ...draft, seq: prepareBoardAppend(fd), legionId };
    fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  } finally {
    fs.closeSync(fd);
  }
}
