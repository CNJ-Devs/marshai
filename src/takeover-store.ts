import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getMarshaiHome } from "./config.js";
import { assertSafeTaskId, readBoundedTextFile } from "./ui/safe-fs.js";
import { inspectWorktreeLease } from "./worktree-lease.js";
import { assertSafeWorktreesRoot, getWorktreesRoot } from "./worktree-paths.js";

const MAX_RECORD_BYTES = 64 * 1024;
export const InterventionTier = z.enum(["inline_reply", "lightweight_auth_trust", "deep_takeover"]);
const Takeover = z.object({
  taskId: z.string().min(1),
  status: z.enum(["waiting_for_human", "resumed"]),
  tier: InterventionTier,
  reason: z.string().min(1).max(4096),
  reasonCode: z.enum(["blocked", "confirmation_required", "needs_auth", "workspace_trust", "human_takeover"]),
  cwd: z.string().min(1),
  worktreePath: z.string().min(1).optional(),
  leaseToken: z.string().uuid().optional(),
  remediation: z.object({
    message: z.string().min(1),
    command: z.string().optional(),
    openLinkUrl: z.string().optional(),
  }).strict(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict().refine(record =>
  !!record.leaseToken === (record.tier === "deep_takeover" && !!record.worktreePath)
);

export type HumanTakeoverRecord = z.infer<typeof Takeover>;
export type HumanInterventionTier = z.infer<typeof InterventionTier>;

function takeoverRoot(home: string, create = false): string | undefined {
  const stat = fs.lstatSync(path.resolve(home), { throwIfNoEntry: false });
  if (!stat && !create) return undefined;
  if (!stat?.isDirectory()) throw new Error("Refusing missing or unsafe MARSHAI_HOME.");
  const root = path.join(fs.realpathSync.native(home), "takeovers");
  if (create) {
    try {
      fs.mkdirSync(root, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  const entry = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!entry && !create) return undefined;
  if (!entry?.isDirectory() || fs.realpathSync.native(root) !== root) {
    throw new Error("Refusing symlink or non-directory at takeovers root.");
  }
  return root;
}

function safeFile(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync.native(file) !== file) {
    throw new Error("Refusing unsafe takeover file.");
  }
  return true;
}

export function getHumanTakeover(taskId: string, marshaiHome = getMarshaiHome()): HumanTakeoverRecord | null {
  const id = assertSafeTaskId(taskId);
  const root = takeoverRoot(marshaiHome);
  if (!root) return null;
  const file = path.join(root, `${id}.json`);
  if (!safeFile(file)) return null;
  const data = readBoundedTextFile(file, MAX_RECORD_BYTES);
  if (!data || data.truncated) throw new Error("Unreadable or oversized takeover record.");
  const record = Takeover.parse(JSON.parse(data.text));
  if (record.taskId !== id) throw new Error("Mismatched takeover task ID.");
  if (record.worktreePath) {
    if (path.dirname(record.worktreePath) !== getWorktreesRoot(path.dirname(root)) ||
        path.resolve(record.worktreePath) !== record.worktreePath) {
      throw new Error("The task checkout changed or is outside the managed worktrees root.");
    }
    if (record.leaseToken) {
      const lease = assertSafeWorktreesRoot(marshaiHome).exists &&
        fs.lstatSync(record.worktreePath, { throwIfNoEntry: false })
        ? inspectWorktreeLease(record.worktreePath, marshaiHome) : undefined;
      const held = lease?.persistent && lease.token === record.leaseToken && lease.takeoverTaskId === id;
      // The claim is authoritative across direct releases and crashes between the two writes.
      if (held && record.status === "resumed") {
        return {
          ...record, status: "waiting_for_human",
          remediation: {
            message: "The managed checkout is still reserved. Retry resume to finish the handoff.",
            command: `marshai takeover resume ${id}`,
          },
        };
      }
      if (!held && record.status === "waiting_for_human") return null;
    }
  }
  return record;
}

export function listHumanTakeovers(marshaiHome = getMarshaiHome()): HumanTakeoverRecord[] {
  const root = takeoverRoot(marshaiHome);
  if (!root) return [];
  return fs.readdirSync(root).filter(name => name.endsWith(".json"))
    .map(name => getHumanTakeover(name.slice(0, -5), marshaiHome))
    .filter((record): record is HumanTakeoverRecord => record?.status === "waiting_for_human")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function saveHumanTakeover(record: HumanTakeoverRecord, home: string): void {
  const id = assertSafeTaskId(record.taskId);
  const data = JSON.stringify(Takeover.parse(record)) + "\n";
  if (Buffer.byteLength(data) > MAX_RECORD_BYTES) throw new Error("Oversized takeover record.");
  const root = takeoverRoot(home, true)!;
  const file = path.join(root, `${id}.json`);
  safeFile(file);
  const tmp = path.join(root, `.${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    if (takeoverRoot(home) !== root || !safeFile(tmp)) throw new Error("Takeover directory changed during write.");
    safeFile(file);
    fs.renameSync(tmp, file);
  } finally {
    if (takeoverRoot(home) === root && safeFile(tmp)) fs.unlinkSync(tmp);
  }
}
