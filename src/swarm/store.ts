import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "../config.js";
import type {
  SwarmBoardMessage,
  SwarmMember,
  SwarmPlan,
  SwarmRecord,
  SwarmView,
} from "./types.js";

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export interface SwarmPaths {
  swarmDir: string;
  metaPath: string;
  membersPath: string;
  planPath: string;
  viewPath: string;
  boardPath: string;
}

export function createSwarmId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const suffix = crypto.randomBytes(3).toString("hex");
  return `swm_${stamp}_${suffix}`;
}

export function assertSafeSwarmId(swarmId: string): string {
  if (!swarmId || !SWARM_ID_RE.test(swarmId)) {
    throw new Error(`Invalid swarm_id "${swarmId}".`);
  }
  return swarmId;
}

export function getSwarmsRoot(marshaiHome = getMarshaiHome()): string {
  return path.join(marshaiHome, "swarms");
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

export function getSwarmPaths(
  swarmId: string,
  marshaiHome = getMarshaiHome()
): SwarmPaths {
  const safeId = assertSafeSwarmId(swarmId);
  const root = path.resolve(getSwarmsRoot(marshaiHome));
  const swarmDir = path.resolve(root, safeId);
  if (!isContained(root, swarmDir)) {
    throw new Error(`Swarm path escapes MARSHAI_HOME: ${swarmId}`);
  }
  return {
    swarmDir,
    metaPath: path.join(swarmDir, "meta.json"),
    membersPath: path.join(swarmDir, "members.json"),
    planPath: path.join(swarmDir, "plan.json"),
    viewPath: path.join(swarmDir, "view.json"),
    boardPath: path.join(swarmDir, "board.jsonl"),
  };
}

export function assertSafeSwarmDir(
  swarmId: string,
  marshaiHome = getMarshaiHome()
): SwarmPaths {
  const root = getSwarmsRoot(marshaiHome);
  assertSafeDir(root, "swarms root");
  const paths = getSwarmPaths(swarmId, marshaiHome);
  assertSafeDir(paths.swarmDir, `swarm directory "${swarmId}"`);
  if (fs.existsSync(root) && fs.existsSync(paths.swarmDir)) {
    const realRoot = fs.realpathSync.native(root);
    const realDir = fs.realpathSync.native(paths.swarmDir);
    if (!isContained(realRoot, realDir) || realRoot === realDir) {
      throw new Error(`Swarm directory escapes MARSHAI_HOME: ${swarmId}`);
    }
  }
  return paths;
}

function ensureSwarmDir(swarmId: string, marshaiHome = getMarshaiHome()): SwarmPaths {
  const root = getSwarmsRoot(marshaiHome);
  assertSafeDir(root, "swarms root");
  fs.mkdirSync(root, { recursive: true });
  const paths = assertSafeSwarmDir(swarmId, marshaiHome);
  fs.mkdirSync(paths.swarmDir, { recursive: true });
  return paths;
}

function writeJsonAtomic(filePath: string, value: unknown, label: string): void {
  assertNotSymlinkIfExists(filePath, label);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string, label: string): T | null {
  assertNotSymlinkIfExists(filePath, label);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Expected regular file for ${label}: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

export function saveSwarm(
  record: SwarmRecord,
  marshaiHome = getMarshaiHome()
): void {
  const paths = ensureSwarmDir(record.swarmId, marshaiHome);
  writeJsonAtomic(paths.metaPath, record, "swarm meta");
}

export function loadSwarm(
  swarmId: string,
  marshaiHome = getMarshaiHome()
): SwarmRecord | null {
  const paths = assertSafeSwarmDir(swarmId, marshaiHome);
  return readJsonSafe<SwarmRecord>(paths.metaPath, "swarm meta");
}

export function listSwarms(
  limit = 50,
  marshaiHome = getMarshaiHome()
): SwarmRecord[] {
  const root = getSwarmsRoot(marshaiHome);
  assertSafeDir(root, "swarms root");
  if (!fs.existsSync(root)) {
    return [];
  }
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const results: SwarmRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    try {
      const rec = loadSwarm(entry.name, marshaiHome);
      if (rec) results.push(rec);
    } catch {
      // Skip invalid or unreadable swarm directories.
    }
  }
  results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return results.slice(0, Math.max(0, limit));
}

export function saveMembers(
  swarmId: string,
  members: SwarmMember[],
  marshaiHome = getMarshaiHome()
): void {
  const paths = ensureSwarmDir(swarmId, marshaiHome);
  writeJsonAtomic(paths.membersPath, members, "swarm members");
}

export function loadMembers(
  swarmId: string,
  marshaiHome = getMarshaiHome()
): SwarmMember[] {
  const paths = assertSafeSwarmDir(swarmId, marshaiHome);
  return readJsonSafe<SwarmMember[]>(paths.membersPath, "swarm members") ?? [];
}

export function savePlan(
  swarmId: string,
  plan: SwarmPlan,
  marshaiHome = getMarshaiHome()
): void {
  const paths = ensureSwarmDir(swarmId, marshaiHome);
  writeJsonAtomic(paths.planPath, plan, "swarm plan");
}

export function loadPlan(
  swarmId: string,
  marshaiHome = getMarshaiHome()
): SwarmPlan | null {
  const paths = assertSafeSwarmDir(swarmId, marshaiHome);
  return readJsonSafe<SwarmPlan>(paths.planPath, "swarm plan");
}

export function saveView(
  swarmId: string,
  view: SwarmView,
  marshaiHome = getMarshaiHome()
): void {
  const paths = ensureSwarmDir(swarmId, marshaiHome);
  writeJsonAtomic(paths.viewPath, view, "swarm view");
}

export function loadView(
  swarmId: string,
  marshaiHome = getMarshaiHome()
): SwarmView | null {
  const paths = assertSafeSwarmDir(swarmId, marshaiHome);
  return readJsonSafe<SwarmView>(paths.viewPath, "swarm view");
}

export function readBoardMessages(
  swarmId: string,
  options?: {
    channel?: string;
    sinceSeq?: number;
    author?: string;
    limit?: number;
  },
  marshaiHome = getMarshaiHome()
): SwarmBoardMessage[] {
  const paths = assertSafeSwarmDir(swarmId, marshaiHome);
  assertNotSymlinkIfExists(paths.boardPath, "swarm board");
  if (!fs.existsSync(paths.boardPath)) {
    return [];
  }
  const stat = fs.lstatSync(paths.boardPath);
  if (!stat.isFile()) {
    throw new Error(`Expected regular file for swarm board: ${paths.boardPath}`);
  }
  const content = fs.readFileSync(paths.boardPath, "utf8");
  if (!content) return [];

  const messages: SwarmBoardMessage[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as SwarmBoardMessage;
      if (typeof parsed.seq !== "number") continue;
      if (options?.sinceSeq !== undefined && parsed.seq <= options.sinceSeq) {
        continue;
      }
      if (options?.channel && parsed.channel !== options.channel) {
        continue;
      }
      if (options?.author && parsed.author !== options.author) {
        continue;
      }
      messages.push(parsed);
    } catch {
      // Skip partial/corrupt trailing line safely.
    }
  }

  if (options?.limit !== undefined && options.limit >= 0) {
    return messages.slice(-options.limit);
  }
  return messages;
}

export function readLatestBoardSeq(
  swarmId: string,
  marshaiHome = getMarshaiHome()
): number {
  const all = readBoardMessages(swarmId, undefined, marshaiHome);
  return all.length > 0 ? all[all.length - 1]!.seq : 0;
}

export function appendBoardMessage(
  swarmId: string,
  draft: Omit<SwarmBoardMessage, "seq" | "swarmId">,
  marshaiHome = getMarshaiHome()
): SwarmBoardMessage {
  const paths = ensureSwarmDir(swarmId, marshaiHome);
  assertNotSymlinkIfExists(paths.boardPath, "swarm board");
  const nextSeq = readLatestBoardSeq(swarmId, marshaiHome) + 1;
  const entry: SwarmBoardMessage = {
    ...draft,
    seq: nextSeq,
    swarmId,
  };
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(paths.boardPath, flags, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error(`Expected regular file for swarm board: ${paths.boardPath}`);
    }
    fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return entry;
}
