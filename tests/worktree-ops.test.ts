import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { cmdWorktree } from "../src/index.js";
import { saveTask } from "../src/store.js";
import {
  cleanManagedWorktrees,
  createManagedWorktree,
  getWorktreesRoot,
  listManagedWorktrees,
  parseDurationMs,
  stripGitLocationEnv,
} from "../src/worktree.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: stripGitLocationEnv(process.env),
    encoding: "utf8",
  }).trim();
}

function initCommittedRepo(repo: string): void {
  try {
    const sharedTemplate = inject("gitTemplateDir");
    if (sharedTemplate && fs.existsSync(sharedTemplate)) {
      fs.cpSync(sharedTemplate, repo, { recursive: true });
      return;
    }
  } catch {
    // Fall back when globalSetup context is absent.
  }
  git(repo, "init");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init");
}

describe("worktree list & clean operations", () => {
  let home: string;
  let repo: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-wt-ops-"));
    repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    initCommittedRepo(repo);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function writeMeta(
    taskId: string,
    opts: {
      kind?: "run" | "resume" | "review";
      status?: "running" | "completed" | "failed" | "cancelled" | "timed_out";
      worktreePath?: string | null;
      parentTaskId?: string;
      updatedAt?: string;
    }
  ): void {
    const nowIso = opts.updatedAt ?? new Date().toISOString();
    saveTask(
      {
        taskId,
        kind: opts.kind ?? "run",
        executor: "codex",
        adapter: "codex",
        cwd: repo,
        status: opts.status ?? "completed",
        createdAt: nowIso,
        updatedAt: nowIso,
        ...(opts.status !== "running" ? { completedAt: nowIso } : {}),
        ...(opts.parentTaskId ? { parentTaskId: opts.parentTaskId } : {}),
        worktree: true,
        worktreePath: opts.worktreePath ?? path.join(getWorktreesRoot(home), taskId),
        worktreePathVerified: true,
        logPath: path.join(home, "tasks", taskId, "output.log"),
        outputPath: path.join(home, "tasks", taskId, "last-message.txt"),
      },
      home
    );
  }

  function runCli(args: string[], nowMs?: number) {
    const logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...parts: unknown[]) => logs.push(parts.map(String).join(" ")));
    const errSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...parts: unknown[]) => errors.push(parts.map(String).join(" ")));
    process.exitCode = undefined;
    try {
      cmdWorktree(args, { marshaiHome: home, nowMs });
      return {
        exitCode: process.exitCode ?? 0,
        stdout: logs.join("\n"),
        stderr: errors.join("\n"),
      };
    } finally {
      process.exitCode = undefined;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  it("parses valid durations and rejects malformed values", () => {
    expect(parseDurationMs("500ms")).toBe(500);
    expect(parseDurationMs("10s")).toBe(10_000);
    expect(parseDurationMs("5m")).toBe(300_000);
    expect(parseDurationMs("24h")).toBe(86_400_000);
    expect(parseDurationMs("7d")).toBe(7 * 86_400_000);
    for (const bad of ["", "10", "-5h", "1.5d", "3w", "abc"]) {
      expect(() => parseDurationMs(bad)).toThrow(/Invalid duration/);
    }
  });

  it("lists, protects, prunes, and fails closed across worktree states via CLI", () => {
    const nowMs = Date.UTC(2026, 11, 10, 0, 0, 0);
    const oldDate = new Date(nowMs - 5 * 86_400_000);
    const recentDate = new Date(nowMs - 60_000);

    // 2 real worktrees + 1 orphan dir + 1 symlink dir
    const oldClean = createManagedWorktree(repo, "tsk_old", home);
    writeMeta("tsk_old", { worktreePath: oldClean.worktreePath, updatedAt: oldDate.toISOString() });
    fs.utimesSync(oldClean.worktreePath, oldDate, oldDate);

    const protectedWt = createManagedWorktree(repo, "tsk_protected", home);
    writeMeta("tsk_protected", { worktreePath: protectedWt.worktreePath, updatedAt: recentDate.toISOString() });
    const homeAlias = path.join(path.dirname(home), `${path.basename(home)}-alias`);
    fs.symlinkSync(home, homeAlias, "dir");

    fs.mkdirSync(path.join(getWorktreesRoot(home), "tsk_orphan"), { recursive: true });
    fs.mkdirSync(path.join(home, "tasks", "tsk_orphan"), { recursive: true });
    fs.writeFileSync(path.join(home, "tasks", "tsk_orphan", "meta.json"), "{broken", "utf8");

    const ext = path.join(home, "external");
    fs.mkdirSync(ext, { recursive: true });
    fs.writeFileSync(path.join(ext, "sentinel.txt"), "precious", "utf8");
    const linkPath = path.join(getWorktreesRoot(home), "tsk_link");
    fs.symlinkSync(ext, linkPath, "dir");

    // Stored task.worktreePath pointing at a symlink leaf must never resolve the link target,
    // while a parent-dir symlink alias must still match a task ONLY by worktreePath (no matching parentTaskId).
    writeMeta("tsk_link", { status: "running", worktreePath: linkPath });
    let listed: { worktrees: Array<Record<string, unknown>> };
    let resolvedTargets: string[] = [];
    try {
      writeMeta("tsk_alias_running", {
        kind: "resume",
        status: "running",
        worktreePath: path.join(homeAlias, "worktrees", "tsk_protected"),
        updatedAt: recentDate.toISOString(),
      });
      fs.writeFileSync(path.join(protectedWt.worktreePath, "feat.txt"), "commit me\n", "utf8");
      git(protectedWt.worktreePath, "add", "feat.txt");
      git(protectedWt.worktreePath, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "unmerged");
      fs.writeFileSync(path.join(protectedWt.worktreePath, "dirty.txt"), "dirty\n", "utf8");

      const realpathNativeSpy = vi.spyOn(fs.realpathSync, "native");
      listed = JSON.parse(runCli(["list", "--json"], nowMs).stdout) as {
        worktrees: Array<Record<string, unknown>>;
      };
      resolvedTargets = realpathNativeSpy.mock.calls.map((args) => String(args[0]));
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(homeAlias, { force: true });
    }
    expect(resolvedTargets).not.toContain(linkPath);

    const byId = new Map(listed.worktrees.map((w) => [w.task_id as string, w]));
    expect(byId.get("tsk_old")).toMatchObject({ kind: "worktree", dirty: false, unmerged_commits: false, locked: false, safe_to_clean: true });
    expect(byId.get("tsk_protected")).toMatchObject({ active_task_ids: ["tsk_alias_running"], safe_to_clean: false });
    expect(byId.get("tsk_protected")?.blocked_reasons).toEqual(
      expect.arrayContaining(["task_running", "dirty", "unmerged_commits"])
    );
    expect(byId.get("tsk_orphan")?.blocked_reasons).toEqual(expect.arrayContaining(["orphan_dir", "corrupt_task_meta"]));
    expect(byId.get("tsk_link")).toMatchObject({ kind: "symlink", safe_to_clean: false, blocked_reasons: ["symlink"] });

    // Unknown subcommand with --json outputs structured JSON only (no Usage text on stdout)
    const typoJson = runCli(["celan", "--json"], nowMs);
    expect(typoJson.exitCode).toBe(1);
    expect(JSON.parse(typoJson.stdout)).toMatchObject({ ok: false });
    expect(typoJson.stdout).not.toContain("Usage:");

    // Validation, --dry-run, and --older-than removal + prune
    expect(runCli(["clean"], nowMs).exitCode).toBe(1);
    expect(runCli(["clean", "../escape"], nowMs).exitCode).toBe(1);
    expect(JSON.parse(runCli(["clean", "--all", "--dry-run", "--json"], nowMs).stdout).would_remove_count).toBe(1);
    expect(fs.existsSync(oldClean.worktreePath)).toBe(true);

    expect(JSON.parse(runCli(["clean", "--older-than", "24h", "--json"], nowMs).stdout).removed_count).toBe(1);
    expect(fs.existsSync(oldClean.worktreePath)).toBe(false);
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("tsk_old");

    // Unforced --all safely skips dirty/unmerged/running/orphan/symlink with exit 0 & error_count=0
    const batchSafe = runCli(["clean", "--all", "--json"], nowMs);
    expect(batchSafe.exitCode).toBe(0);
    expect(JSON.parse(batchSafe.stdout)).toMatchObject({
      ok: true,
      removed_count: 0,
      skipped_count: 3,
      error_count: 0,
    });
    expect(fs.existsSync(protectedWt.worktreePath)).toBe(true);
    expect(fs.readFileSync(path.join(ext, "sentinel.txt"), "utf8")).toBe("precious");

    const symHome = path.join(home, "sym-home");
    fs.mkdirSync(symHome, { recursive: true });
    fs.symlinkSync(ext, path.join(symHome, "worktrees"), "dir");
    expect(() => listManagedWorktrees(symHome)).toThrow(/symlink/i);
    expect(cleanManagedWorktrees({ all: true, force: true, marshaiHome: symHome }).ok).toBe(false);
    expect(fs.readFileSync(path.join(ext, "sentinel.txt"), "utf8")).toBe("precious");
  });

  it("blocks explicit dirty targets unless --force, and keeps symlink entries/roots fail-closed", () => {
    const dirty = createManagedWorktree(repo, "tsk_dirty", home);
    fs.writeFileSync(path.join(dirty.worktreePath, "dirty.txt"), "keep", "utf8");

    const ext = path.join(home, "external");
    fs.mkdirSync(ext, { recursive: true });
    fs.writeFileSync(path.join(ext, "sentinel.txt"), "precious", "utf8");
    fs.symlinkSync(ext, path.join(getWorktreesRoot(home), "tsk_link"), "dir");

    expect(runCli(["clean", "tsk_dirty", "--json"]).exitCode).toBe(1);
    expect(fs.existsSync(dirty.worktreePath)).toBe(true);

    expect(runCli(["clean", "tsk_dirty", "--force", "--json"]).exitCode).toBe(0);
    expect(fs.existsSync(dirty.worktreePath)).toBe(false);

    expect(runCli(["clean", "tsk_link", "--force", "--json"]).exitCode).toBe(1);
    const forcedBatch = runCli(["clean", "--all", "--force", "--json"]);
    expect(forcedBatch.exitCode).toBe(1);
    expect(JSON.parse(forcedBatch.stdout)).toMatchObject({ ok: false, error_count: 1 });
    expect(fs.readFileSync(path.join(ext, "sentinel.txt"), "utf8")).toBe("precious");

    const symHome = path.join(home, "sym-home");
    fs.mkdirSync(symHome, { recursive: true });
    fs.symlinkSync(ext, path.join(symHome, "worktrees"), "dir");
    expect(() => listManagedWorktrees(symHome)).toThrow(/symlink/i);
    expect(cleanManagedWorktrees({ all: true, force: true, marshaiHome: symHome }).ok).toBe(false);
    expect(fs.readFileSync(path.join(ext, "sentinel.txt"), "utf8")).toBe("precious");

    // Injected enumeration error (EACCES) in `--json` dry-run still returns structured JSON & exit 1
    const origReaddir = fs.readdirSync;
    vi.spyOn(fs, "readdirSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (String(p) === getWorktreesRoot(home)) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return origReaddir(p, opts as never);
    }) as typeof fs.readdirSync);
    const enumFail = runCli(["clean", "--all", "--dry-run", "--json"]);
    vi.restoreAllMocks();
    expect(enumFail.exitCode).toBe(1);
    expect(JSON.parse(enumFail.stdout)).toMatchObject({
      ok: false,
      error_count: 1,
      error: expect.stringContaining("EACCES"),
    });
  });
});
