import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { saveTask } from "../src/store.js";
import {
  cleanManagedWorktrees,
  createManagedWorktree,
  listManagedWorktrees,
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

describe("worktree cleanup regression guards", () => {
  let home: string;
  let repo: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-wt-guards-"));
    repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    initCommittedRepo(repo);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("preserves index during --dry-run, respects git worktree lock, and aborts unforced removal if worktree becomes dirty", () => {
    const tracked = path.join(repo, "tracked.txt");
    fs.writeFileSync(tracked, "v1\n", "utf8");
    git(repo, "add", "tracked.txt");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "add tracked");

    // 1. --dry-run must not refresh/write the worktree Git index (--no-optional-locks)
    const wtDry = createManagedWorktree(repo, "tsk_dry_index", home);
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(wtDry.worktreePath, "tracked.txt"), future, future);
    const wtGitDir = git(wtDry.worktreePath, "rev-parse", "--path-format=absolute", "--git-dir");
    const indexPath = path.join(wtGitDir, "index");
    const indexBeforeBytes = fs.readFileSync(indexPath);
    const indexBeforeMtime = fs.statSync(indexPath).mtimeMs;

    const preview = cleanManagedWorktrees({ all: true, dryRun: true, marshaiHome: home });
    expect(preview.would_remove_count).toBe(1);
    expect(fs.statSync(indexPath).mtimeMs).toBe(indexBeforeMtime);
    expect(Buffer.compare(fs.readFileSync(indexPath), indexBeforeBytes)).toBe(0);

    // 2. Race guards: post-enumeration dirty & post-enumeration late running review/resume -> skipped & preserved
    const nestedDir = path.join(wtDry.worktreePath, "sub-cwd");
    fs.mkdirSync(nestedDir, { recursive: true });
    // Even without worktreePath, an active review whose cwd is inside the checkout blocks unforced cleanup
    const nowIso = new Date().toISOString();
    saveTask(
      {
        taskId: "tsk_review_active",
        kind: "review",
        executor: "codex-readonly",
        adapter: "codex",
        cwd: nestedDir,
        status: "running",
        createdAt: nowIso,
        updatedAt: nowIso,
        logPath: path.join(home, "tasks", "tsk_review_active", "output.log"),
        outputPath: path.join(home, "tasks", "tsk_review_active", "last-message.txt"),
      },
      home
    );
    const activeReviewEntry = listManagedWorktrees(home).find((e) => e.task_id === "tsk_dry_index");
    expect(activeReviewEntry).toMatchObject({ active_task_ids: ["tsk_review_active"], safe_to_clean: false });
    expect(activeReviewEntry?.blocked_reasons).toContain("task_running");
    expect(cleanManagedWorktrees({ taskIds: ["tsk_dry_index"], marshaiHome: home })).toMatchObject({
      ok: false,
      skipped_count: 1,
    });
    // Finish active review, clean up nestedDir, then test post-enumeration dirty + late resume race at 2nd lstatSync
    saveTask(
      {
        taskId: "tsk_review_active",
        kind: "review",
        executor: "codex-readonly",
        adapter: "codex",
        cwd: nestedDir,
        status: "completed",
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: nowIso,
        logPath: path.join(home, "tasks", "tsk_review_active", "output.log"),
        outputPath: path.join(home, "tasks", "tsk_review_active", "last-message.txt"),
      },
      home
    );
    fs.rmSync(nestedDir, { recursive: true, force: true });

    const dryLstatSuffix = path.join("worktrees", "tsk_dry_index");
    const origDryLstat = fs.lstatSync;
    let dryLstatCount = 0;
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatOptions) => {
      if (String(p).endsWith(dryLstatSuffix)) {
        dryLstatCount += 1;
        if (dryLstatCount === 2) {
          fs.writeFileSync(path.join(wtDry.worktreePath, "race-dirty.txt"), "mid-flight\n", "utf8");
          saveTask(
            {
              taskId: "tsk_late_resume",
              kind: "resume",
              executor: "codex",
              adapter: "codex",
              cwd: repo,
              parentTaskId: "tsk_dry_index",
              worktreePath: wtDry.worktreePath,
              status: "running",
              createdAt: nowIso,
              updatedAt: nowIso,
              logPath: path.join(home, "tasks", "tsk_late_resume", "output.log"),
              outputPath: path.join(home, "tasks", "tsk_late_resume", "last-message.txt"),
            },
            home
          );
        }
      }
      return origDryLstat(p, opts as never);
    }) as typeof fs.lstatSync);

    const raceRes = cleanManagedWorktrees({ all: true, marshaiHome: home });
    vi.restoreAllMocks();
    expect(dryLstatCount).toBe(2);
    expect(raceRes).toMatchObject({ ok: true, removed_count: 0, skipped_count: 1, error_count: 0 });
    expect(raceRes.results[0]?.reasons).toEqual(expect.arrayContaining(["task_running", "dirty"]));
    expect(fs.existsSync(path.join(wtDry.worktreePath, "race-dirty.txt"))).toBe(true);

    // 2c. Explicit target removal must NOT repo-prune another temporarily unavailable (unmounted) checkout
    const wtUnmounted = createManagedWorktree(repo, "tsk_unmounted", home);
    fs.rmSync(wtUnmounted.worktreePath, { recursive: true, force: true });
    expect(
      cleanManagedWorktrees({ taskIds: ["tsk_dry_index"], force: true, marshaiHome: home })
    ).toMatchObject({ ok: true, removed_count: 1 });
    expect(git(repo, "worktree", "list", "--porcelain")).toContain("tsk_unmounted");
    // Re-create missing dir so tsk_unmounted stays cleanly removable or ignored
    fs.mkdirSync(wtUnmounted.worktreePath, { recursive: true });

    // 2b. Removal-time symlink replacement during unforced batch clean -> skipped with ok: true & external target intact
    const extTarget = path.join(home, "ext-race");
    fs.mkdirSync(extTarget, { recursive: true });
    fs.writeFileSync(path.join(extTarget, "keep.txt"), "safe", "utf8");
    const wtSymRace = createManagedWorktree(repo, "tsk_sym_race", home);
    fs.rmSync(path.join(wtDry.worktreePath, "race-dirty.txt"), { force: true });
    const symRaceSuffix = path.join("worktrees", "tsk_sym_race");
    const origLstat = fs.lstatSync;
    let symLstatCount = 0;
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatOptions) => {
      const strPath = String(p);
      if (strPath.endsWith(symRaceSuffix)) {
        symLstatCount += 1;
        if (symLstatCount === 2) {
          fs.rmSync(wtSymRace.worktreePath, { recursive: true, force: true });
          fs.symlinkSync(extTarget, wtSymRace.worktreePath, "dir");
        }
      }
      return origLstat(p, opts as never);
    }) as typeof fs.lstatSync);
    const symRaceRes = cleanManagedWorktrees({ taskIds: [], all: true, marshaiHome: home });
    vi.restoreAllMocks();
    expect(symLstatCount).toBeGreaterThanOrEqual(2);
    expect(symRaceRes.ok).toBe(true);
    expect(symRaceRes.results.find((r) => r.task_id === "tsk_sym_race")).toMatchObject({
      status: "skipped",
      reasons: ["symlink"],
    });
    expect(fs.readFileSync(path.join(extTarget, "keep.txt"), "utf8")).toBe("safe");

    // 3. Locked worktree: listed as locked, skipped when unforced, forced --dry-run agrees with forced execution (error + preserved)
    const wtLocked = createManagedWorktree(repo, "tsk_locked", home);
    git(repo, "worktree", "lock", "--reason", "keep", wtLocked.worktreePath);
    const lockedEntry = listManagedWorktrees(home).find((e) => e.task_id === "tsk_locked");
    expect(lockedEntry).toMatchObject({ locked: true, safe_to_clean: false });
    expect(lockedEntry?.blocked_reasons).toContain("locked");

    expect(cleanManagedWorktrees({ taskIds: ["tsk_locked"], marshaiHome: home })).toMatchObject({
      ok: false,
      skipped_count: 1,
    });
    const forcedDryLocked = cleanManagedWorktrees({ taskIds: ["tsk_locked"], force: true, dryRun: true, marshaiHome: home });
    expect(forcedDryLocked).toMatchObject({ ok: false, would_remove_count: 0, error_count: 1 });
    expect(forcedDryLocked.results[0]).toMatchObject({ status: "error", reasons: ["locked"] });

    const forcedLocked = cleanManagedWorktrees({ taskIds: ["tsk_locked"], force: true, marshaiHome: home });
    expect(forcedLocked.ok).toBe(false);
    expect(forcedLocked.error_count).toBe(1);
    expect(fs.existsSync(wtLocked.worktreePath)).toBe(true);
    expect(git(repo, "worktree", "list", "--porcelain")).toContain("tsk_locked");
  });

  it("protects initialized clean & dirty submodules even when submodule.<name>.ignore=dirty is set", () => {
    const subRepo = path.join(home, "sub-repo");
    fs.mkdirSync(subRepo);
    initCommittedRepo(subRepo);
    fs.writeFileSync(path.join(subRepo, "sub.txt"), "clean\n", "utf8");
    git(subRepo, "add", "sub.txt");
    git(subRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "sub");

    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", subRepo, "sub");
    fs.appendFileSync(path.join(repo, ".gitmodules"), "\tignore = dirty\n", "utf8");
    git(repo, "add", ".gitmodules");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "add sub");

    const wtSub = createManagedWorktree(repo, "tsk_sub", home);
    git(wtSub.worktreePath, "-c", "protocol.file.allow=always", "submodule", "update", "--init");
    git(wtSub.worktreePath, "config", "submodule.sub.ignore", "dirty");

    // Clean initialized submodule: protected by "submodules" reason in list, dry-run, and unforced clean
    const cleanSub = listManagedWorktrees(home).find((e) => e.task_id === "tsk_sub");
    expect(cleanSub).toMatchObject({ dirty: false, safe_to_clean: false });
    expect(cleanSub?.blocked_reasons).toEqual(["submodules"]);
    expect(cleanManagedWorktrees({ all: true, dryRun: true, marshaiHome: home })).toMatchObject({
      ok: true,
      would_remove_count: 0,
      skipped_count: 1,
      error_count: 0,
    });

    // Dirty submodule with ignore=dirty is STILL detected via --ignore-submodules=none and skipped cleanly
    fs.writeFileSync(path.join(wtSub.worktreePath, "sub", "sub.txt"), "modified\n", "utf8");
    const dirtySub = listManagedWorktrees(home).find((e) => e.task_id === "tsk_sub");
    expect(dirtySub).toMatchObject({ dirty: true, safe_to_clean: false });
    expect(dirtySub?.blocked_reasons).toEqual(expect.arrayContaining(["dirty", "submodules"]));
    expect(cleanManagedWorktrees({ all: true, marshaiHome: home })).toMatchObject({
      ok: true,
      removed_count: 0,
      skipped_count: 1,
      error_count: 0,
    });
    expect(fs.existsSync(wtSub.worktreePath)).toBe(true);

    // Forced cleanup removes submodule checkout cleanly
    expect(cleanManagedWorktrees({ taskIds: ["tsk_sub"], force: true, marshaiHome: home })).toMatchObject({
      ok: true,
      removed_count: 1,
    });
    expect(fs.existsSync(wtSub.worktreePath)).toBe(false);
  });
});
