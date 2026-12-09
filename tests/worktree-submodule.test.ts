import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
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

describe("worktree submodule safety guards", () => {
  let home: string;
  let repo: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-wt-sub-"));
    repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    initCommittedRepo(repo);
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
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
