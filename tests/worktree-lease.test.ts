import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as liveness from "../src/liveness.js";
import {
  acquireWorktreeLease,
  activeWorktreeLease,
  WorktreeLeaseConflictError,
  type WorktreeLeaseRole,
} from "../src/worktree-lease.js";

let home: string;
let worktreePath: string;
let root: string;
const acquire = (role: WorktreeLeaseRole = "agent", target = worktreePath) =>
  acquireWorktreeLease({ worktreePath: target, role, marshaiHome: home });

function claimFile(): string {
  const [key] = fs.readdirSync(root);
  const dir = path.join(root, key);
  return path.join(dir, fs.readdirSync(dir)[0]);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-lease-"));
  worktreePath = path.join(home, "worktrees", "task");
  fs.mkdirSync(worktreePath, { recursive: true });
  root = path.join(home, "leases");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("WorktreeLease", () => {
  it.each(["agent", "human", "promote", "clean"] as const)("excludes every other role while %s holds the checkout", (role) => {
    const lease = acquire(role);
    const canonical = fs.realpathSync.native(worktreePath);
    expect(lease.worktreePath).toBe(canonical);
    expect(activeWorktreeLease(canonical, home)).toBe(role);
    fs.utimesSync(claimFile(), new Date(0), new Date(0));
    for (const contender of ["agent", "human", "promote", "clean"] as const) {
      expect(() => acquire(contender, `${canonical}/.`)).toThrow(WorktreeLeaseConflictError);
    }
    expect(fs.readdirSync(root)).toHaveLength(1);
    const other = path.join(home, "worktrees", "another");
    fs.mkdirSync(other);
    acquire("agent", other).release();
    lease.release();
    const replacement = acquire("human");
    lease.release();
    expect(() => lease.trackChild(process.pid)).toThrow();
    expect(activeWorktreeLease(canonical, home)).toBe("human");
    replacement.release();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("requires positive evidence of death or PID reuse and protects a surviving child", () => {
    const original = liveness.inspectRecordedProcess;
    const lease = acquire();
    const file = claimFile();
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.owner.pidStartedAt = "original";
    fs.writeFileSync(file, JSON.stringify(data));
    let startedAt: string | undefined;
    vi.spyOn(liveness, "inspectRecordedProcess").mockImplementation((input) =>
      original({ ...input, probeFn: () => ({ alive: true, state: "running", startedAt, canSignal: false }) })
    );
    expect(() => acquire()).toThrow(WorktreeLeaseConflictError);
    startedAt = "original";
    expect(() => acquire()).toThrow(WorktreeLeaseConflictError);
    startedAt = "reused";
    const next = acquire("promote");
    vi.restoreAllMocks();
    lease.release();
    expect(activeWorktreeLease(worktreePath, home)).toBe("promote");
    next.release();

    const orphan = acquire();
    orphan.trackChild(process.pid, liveness.captureCurrentProcessIdentity().startedAt);
    const withChild = JSON.parse(fs.readFileSync(claimFile(), "utf8"));
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.status).toBe(0);
    withChild.owner = { pid: dead.pid };
    fs.writeFileSync(claimFile(), JSON.stringify(withChild));
    expect(() => acquire("clean")).toThrow(WorktreeLeaseConflictError);
    orphan.release();
  });

  it("reports a normal conflict if a child fingerprint is published during a bounded read", () => {
    const owner = acquire();
    const file = fs.realpathSync.native(claimFile());
    const open = fs.openSync;
    let updated = false;
    vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      if (!updated && target === file) {
        updated = true;
        owner.trackChild(process.pid);
      }
      return open(target, flags, mode);
    });
    expect(() => acquire()).toThrow(WorktreeLeaseConflictError);
    expect(updated).toBe(true);
    expect(activeWorktreeLease(worktreePath, home)).toBe("agent");
  });

  it("rechecks a child registered between the initial read and observed server death", () => {
    const owner = acquire();
    const dead = spawnSync(process.execPath, ["-e", ""]);
    const file = claimFile();
    const probe = vi.spyOn(liveness, "inspectRecordedProcess");
    probe.mockImplementationOnce(() => {
      owner.trackChild(process.pid);
      const updated = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...updated, owner: { pid: dead.pid } }));
      return { status: "dead", reason: "exited" };
    });
    expect(() => acquire("clean")).toThrow(WorktreeLeaseConflictError);
    expect(activeWorktreeLease(worktreePath, home)).toBe("agent");
  });

  it("recovers a dead process exactly once when independent processes race", async () => {
    const script = `
      import { acquireWorktreeLease, WorktreeLeaseConflictError } from "./src/worktree-lease.ts";
      const [marshaiHome, worktreePath, mode] = process.argv.slice(1);
      try {
        const lease = acquireWorktreeLease({ role: "agent", worktreePath, marshaiHome });
        if (mode === "crash") process.exit(0);
        process.stdin.resume();
        process.stdin.on("end", () => lease.release());
        process.stdout.write("acquired");
      } catch (err) {
        if (!(err instanceof WorktreeLeaseConflictError)) throw err;
        process.stdout.write("blocked");
      }
    `;
    const args = ["--import", "tsx", "--input-type=module", "-e", script, home, worktreePath];
    const crashed = spawnSync(process.execPath, [...args, "crash"]);
    expect(crashed.status, crashed.stderr.toString()).toBe(0);
    expect(fs.existsSync(claimFile())).toBe(true);
    expect(activeWorktreeLease(worktreePath, home)).toBeUndefined();
    const contenders = Array.from({ length: 4 }, () =>
      spawn(process.execPath, args, { stdio: ["pipe", "pipe", "inherit"] })
    );
    const exits = contenders.map((child) => once(child, "exit"));
    try {
      const outcomes = await Promise.all(contenders.map(async (child) => {
        for await (const chunk of child.stdout) return chunk.toString();
        throw new Error("Contender exited without reporting an outcome.");
      }));
      expect(outcomes.sort()).toEqual(["acquired", "blocked", "blocked", "blocked"]);
      expect(() => acquire()).toThrow(WorktreeLeaseConflictError);
    } finally {
      for (const child of contenders) child.stdin.end();
      expect((await Promise.all(exits)).map(([code]) => code)).toEqual([0, 0, 0, 0]);
    }
    expect(fs.readdirSync(root)).toEqual([]);
  }, 15000);

  it("retries a zero-link stat when the old generation disappears during lookup", () => {
    const owner = acquire();
    const file = fs.realpathSync.native(claimFile());
    const lstat = fs.lstatSync;
    let replaced = false;
    vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
      const stat = lstat(target, options);
      if (!replaced && target === file) {
        replaced = true;
        owner.release();
        acquire("human");
        Object.defineProperty(stat, "nlink", { value: 0 });
      }
      return stat;
    }) as typeof fs.lstatSync);
    expect(() => acquire("clean")).toThrow(WorktreeLeaseConflictError);
    expect(replaced).toBe(true);
    expect(activeWorktreeLease(worktreePath, home)).toBe("human");
  });

  it("never deletes a successor when another reclaimer wins between inspection and unlink", () => {
    const stale = acquire();
    const file = claimFile();
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.status).toBe(0);
    fs.writeFileSync(file, JSON.stringify({ ...record, owner: { pid: dead.pid } }));
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, "unlinkSync").mockImplementationOnce((name) => {
      expect(String(name)).toBe(fs.realpathSync.native(file));
      acquire("human");
      unlink(name);
    });
    expect(() => acquire("clean")).toThrow(WorktreeLeaseConflictError);
    stale.release();
    expect(activeWorktreeLease(worktreePath, home)).toBe("human");
  });

  it("rejects traversal, non-managed targets, symlink worktrees and redirected roots", () => {
    const outside = path.join(home, "outside");
    fs.mkdirSync(outside);
    const link = path.join(home, "worktrees", "link");
    fs.symlinkSync(outside, link, "dir");
    for (const target of [outside, link, `${worktreePath}/../task`, "../task", path.dirname(worktreePath)]) {
      expect(() => acquire("agent", target)).toThrow();
    }
    fs.renameSync(path.dirname(worktreePath), path.join(home, "original"));
    fs.symlinkSync(path.join(home, "original"), path.dirname(worktreePath), "dir");
    expect(() => acquire()).toThrow(/symlink/);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.each(["root", "directory", "file"])("fails closed on a replaced lease %s during read, acquire and release", (part) => {
    const lease = acquire("human");
    const file = claimFile();
    const victim = part === "root" ? root : part === "directory" ? path.dirname(file) : file;
    const backup = path.join(home, "redirect");
    const content = fs.readFileSync(file, "utf8");
    fs.renameSync(victim, backup);
    fs.symlinkSync(backup, victim, part === "file" ? "file" : "dir");
    expect(() => activeWorktreeLease(worktreePath, home)).toThrow(/unsafe|symlink/i);
    expect(() => acquire()).toThrow(/unsafe|symlink/i);
    expect(() => lease.release()).toThrow(/unsafe|symlink/i);
    expect(fs.readFileSync(file, "utf8")).toBe(content);
    expect(fs.lstatSync(victim).isSymbolicLink()).toBe(true);
  });

  it("does not treat unreadable, malformed or mismatched state as an abandoned lease", () => {
    acquire();
    const file = claimFile();
    const valid = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const content of ["{", "x".repeat(33000), JSON.stringify({ ...valid, worktreePath: "../other" }),
      JSON.stringify({ ...valid, owner: { pid: -1 } })]) {
      fs.writeFileSync(file, content);
      expect(() => acquire()).toThrow(/lease/i);
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
    fs.linkSync(file, path.join(home, "extra-link"));
    expect(() => acquire()).toThrow(/unsafe/);
  });
});
