import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { LegionRecord } from "./legion/types.js";
import type { TaskRecord } from "./types.js";

export const CommanderAttributionSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  host: z.string().optional(),
  clientName: z.string().optional(),
  label: z.string().optional(),
  pid: z.number().int().positive().optional(),
}).strict();
export type CommanderAttribution = z.infer<typeof CommanderAttributionSchema>;

export function createCommanderSession(resolve: () => { host: string; clientName?: string }) {
  let current: CommanderAttribution | undefined;
  return () => {
    // Client information is available only after MCP initialization. A PID can host multiple sessions.
    if (!current) {
      const { host, clientName } = resolve();
      const id = randomUUID();
      current = { id, host, clientName, pid: process.pid, label: `${clientName || host} · ${id.slice(0, 8)}` };
    }
    return current;
  };
}

export const LegionIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const TaskIdSchema = z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]+$/);
const Group = z.object({
  commander: CommanderAttributionSchema.optional(),
  legionIds: z.array(LegionIdSchema),
  standaloneTaskIds: z.array(TaskIdSchema),
  attentionTaskIds: z.array(TaskIdSchema),
});
type Group = z.infer<typeof Group>;
const Index = z.object({
  version: z.literal(1),
  commanders: z.array(Group),
  stamps: z.record(z.string(), z.string()),
});
type Index = z.infer<typeof Index>;
type Source = "legions" | "tasks";
type RecordLoader = (id: string, home: string) => TaskRecord | LegionRecord | null;

function directory(dir: string) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Refusing unsafe directory: ${dir}`);
  return stat;
}

function regular(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`Refusing unsafe file: ${file}`);
  return stat;
}

function sameFile(current: fs.Stats | undefined, expected: fs.Stats): boolean {
  return current?.ino === expected.ino && current.dev === expected.dev;
}

// Each claimant publishes a non-empty directory atomically. A delayed stale-owner cleanup can
// only unlink its observed token, and rmdir cannot remove a successor's non-empty lock.
function releaseClaim(dir: string, token: string) {
  if (!directory(dir)) return;
  const owner = path.join(dir, token);
  if (regular(owner)) fs.rmSync(owner, { force: true });
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
}

function recoverClaim(lock: string) {
  try {
    const held = directory(lock);
    if (!held) return;
    const [token] = fs.readdirSync(lock);
    if (!token) {
      fs.rmdirSync(lock);
      return;
    }
    const match = /^(\d+)-[0-9a-f-]+$/.exec(token);
    if (!match) throw new Error("Refusing unsafe Commander lock.");
    if (!regular(path.join(lock, token)) || Date.now() - held.mtimeMs < 30_000) return;
    try {
      process.kill(Number(match[1]), 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") releaseClaim(lock, token);
    }
  } catch (err) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
}

class MissingCommanderHomeError extends Error {
  constructor(home: string) {
    super(`Commander home directory does not exist: ${home}`);
    this.name = "MissingCommanderHomeError";
  }
}

function withIndexLock<T>(home: string, fn: (file: string, publish: (index: Index) => void) => T): T {
  const homeStat = directory(home);
  if (!homeStat) throw new MissingCommanderHomeError(home);
  const root = path.join(home, "commanders");
  directory(root);
  try {
    fs.mkdirSync(root, { mode: 0o700 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new MissingCommanderHomeError(home);
    if (code !== "EEXIST") throw err;
  }
  const dir = directory(root);
  if (!dir) {
    if (!directory(home)) throw new MissingCommanderHomeError(home);
    throw new Error("Commander directory changed.");
  }
  const unchanged = () => sameFile(directory(home), homeStat) && sameFile(directory(root), dir);
  const lock = path.join(root, ".lock");
  const file = path.join(root, "index.json");
  const token = `${process.pid}-${randomUUID()}`;
  const pending = path.join(root, `.${token}.tmp`);
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  try {
    fs.mkdirSync(pending, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && !directory(home)) {
      throw new MissingCommanderHomeError(home);
    }
    throw err;
  }
  let acquired = false;
  try {
    fs.writeFileSync(path.join(pending, token), "", { flag: "wx", mode: 0o600 });
    for (let attempt = 0; !acquired; attempt++) {
      if (attempt >= 50) throw new Error("Commander index busy.");
      if (!unchanged()) {
        if (!directory(home)) throw new MissingCommanderHomeError(home);
        throw new Error("Commander directory changed.");
      }
      if (directory(lock)) {
        recoverClaim(lock);
        if (directory(lock)) Atomics.wait(sleep, 0, 0, 10);
        continue;
      }
      try {
        fs.renameSync(pending, lock);
        acquired = true;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      }
    }
    const check = () => {
      if (!unchanged() || !directory(lock) || !regular(path.join(lock, token))) {
        throw new Error("Commander index lock changed.");
      }
      regular(file);
    };
    check();
    return fn(file, index => {
      check();
      writeIndex(file, index, check);
    });
  } finally {
    if (unchanged()) releaseClaim(acquired ? lock : pending, token);
  }
}

function readFile(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe Commander file.");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function digest(index: Index) {
  return createHash("sha256").update(JSON.stringify(index)).digest("hex");
}

function readIndex(file: string): Index | undefined {
  if (regular(file)) {
    const raw = readFile(file);
    try {
      const parsed = JSON.parse(raw);
      const index = Index.parse(parsed);
      if (parsed.checksum === digest(index)) return index;
    } catch {
      // A malformed cache has no bearing on the underlying records.
    }
  }
}

function writeIndex(file: string, index: Index, check: () => void) {
  const tmp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ ...index, checksum: digest(index) }) + "\n");
    check();
    if (!sameFile(regular(tmp), fs.fstatSync(fd))) throw new Error("Commander temporary file changed.");
    fs.renameSync(tmp, file);
  } finally {
    try {
      check();
      if (sameFile(regular(tmp), fs.fstatSync(fd))) fs.unlinkSync(tmp);
    } finally {
      fs.closeSync(fd);
    }
  }
}

function stamp(home: string, source: Source, id: string) {
  const dir = path.join(home, source, id);
  if (!directory(path.dirname(dir)) || !directory(dir)) return;
  const stat = regular(path.join(dir, "meta.json"));
  if (stat) return `${stat.dev}:${stat.ino}:${stat.ctimeMs}:${stat.size}`;
}

function addRecord(groups: Map<string, Group>, record: TaskRecord | LegionRecord) {
  if ("taskId" in record && record.legionId) return;
  const key = record.commander?.id ?? "";
  let group = groups.get(key);
  if (!group) {
    group = {
      commander: record.commander && CommanderAttributionSchema.parse(record.commander),
      legionIds: [], standaloneTaskIds: [], attentionTaskIds: [],
    };
    groups.set(key, group);
  }
  if ("taskId" in record) {
    group.standaloneTaskIds.push(record.taskId);
    // Successful structured results cannot contain a pending prompt. Explicit takeovers are live state.
    if (record.status !== "completed" || record.error || record.result?.blockers.length ||
        (record.result ? record.result.status !== "completed" : record.rawLastMessage)) {
      group.attentionTaskIds.push(record.taskId);
    }
  } else {
    group.legionIds.push(record.legionId);
  }
}

// Re-read under the lock. Another process can replace the same meta.json before this writer arrives.
export function updateCommanderIndex(home: string, source: Source, id: string, load: RecordLoader) {
  try {
    (source === "tasks" ? TaskIdSchema : LegionIdSchema).parse(id);
    withIndexLock(path.resolve(home), (file, publish) => {
      const index: Index = readIndex(file) ?? { version: 1, commanders: [], stamps: {} };
      const groups = new Map<string, Group>();
      for (const group of index.commanders) {
        if (source === "tasks") {
          group.standaloneTaskIds = group.standaloneTaskIds.filter(value => value !== id);
          group.attentionTaskIds = group.attentionTaskIds.filter(value => value !== id);
        } else {
          group.legionIds = group.legionIds.filter(value => value !== id);
        }
        if (group.standaloneTaskIds.length || group.legionIds.length) groups.set(group.commander?.id ?? "", group);
      }
      const key = `${source}/${id}`;
      const version = stamp(home, source, id);
      const record = version && load(id, home);
      if (record) {
        index.stamps[key] = version;
        addRecord(groups, record);
      } else {
        delete index.stamps[key];
      }
      index.commanders = [...groups.values()];
      publish(index);
    });
  } catch {
    // Metadata has already committed. The next reader repairs any missed cache update.
  }
}

export function loadCommanderIndex(home: string, loaders: Record<Source, RecordLoader>): Index {
  home = path.resolve(home);
  if (!directory(home)) return { version: 1, commanders: [], stamps: {} };
  try {
    return withIndexLock(home, (file, publish) => {
      const cached = readIndex(file);
      const stamps: Record<string, string> = {};
      const sources = ["legions", "tasks"] as const;
      for (const source of sources) {
        const root = path.join(home, source);
        if (!directory(root)) continue;
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          const id = entry.name;
          if (!entry.isDirectory() || !(source === "tasks" ? TaskIdSchema : LegionIdSchema).safeParse(id).success) continue;
          const version = stamp(home, source, id);
          if (version) stamps[`${source}/${id}`] = version;
        }
      }
      // Directory mtimes alone miss in-place edits and atomic replacements inside existing records.
      const keys = Object.keys(stamps);
      if (cached && keys.length === Object.keys(cached.stamps).length &&
          keys.every(k => cached.stamps[k] === stamps[k])) return cached;
      const groups = new Map<string, Group>();
      for (const key of keys) {
        const [source, id] = key.split("/");
        try {
          const record = loaders[source as Source](id, home);
          if (record) addRecord(groups, record);
        } catch {
          // An unreadable record cannot establish ownership.
          delete stamps[key];
        }
      }
      const index: Index = { version: 1, commanders: [...groups.values()], stamps };
      publish(index);
      return index;
    });
  } catch (err) {
    if (err instanceof MissingCommanderHomeError) return { version: 1, commanders: [], stamps: {} };
    throw err;
  }
}
