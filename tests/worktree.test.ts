import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import globalSetup from "./global-setup.js";
import {
  captureExecutionBaseline,
  createManagedWorktree,
  finalizeExecutionSnapshot,
  getWorktreesRoot,
  stripGitLocationEnv,
  validateManagedWorktree,
} from "../src/worktree.js";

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
  const cleanEnv = stripGitLocationEnv(process.env);
  execFileSync("git", ["init"], { cwd: repo, env: cleanEnv });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: repo, env: cleanEnv }
  );
}

describe("managed worktrees", () => {
  let home: string;
  let repo: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-worktree-"));
    repo = path.join(home, "repo");
    fs.mkdirSync(repo);
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it.each(["", ".", "..", "nested/id"])("rejects task ID %j before creating a worktree", (taskId) => {
    expect(() => createManagedWorktree(repo, taskId, home)).toThrow(/Invalid worktree task ID/);
    expect(fs.existsSync(getWorktreesRoot(home))).toBe(false);
  });

  it("creates a detached checkout from a repository subdirectory under a missing nested home", () => {
    initCommittedRepo(repo);
    const subdir = path.join(repo, "subdir");
    fs.mkdirSync(subdir);
    const nestedHome = path.join(home, "nested", "marshai-home");
    vi.stubEnv("GIT_DIR", path.join(home, "missing.git"));
    let managed;
    try {
      managed = createManagedWorktree(subdir, "task-one", nestedHome);
      expect(validateManagedWorktree(managed.worktreePath, subdir)).toBe(managed.worktreePath);
    } finally { vi.unstubAllEnvs(); }
    const wt = path.join(fs.realpathSync(nestedHome), "worktrees", "task-one");
    expect(getWorktreesRoot(nestedHome)).toBe(path.join(nestedHome, "worktrees"));
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    expect(managed).toEqual({ repoRoot: fs.realpathSync(repo), worktreePath: wt, headCommit: head });
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim()).toBe(head);
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: wt, encoding: "utf8" }).trim()).toBe("");
    expect(validateManagedWorktree(wt)).toBe(wt);
    const link = path.join(home, "caller-link");
    fs.symlinkSync(repo, link, "dir");
    execFileSync("git", ["init", "-q"], { cwd: nestedHome });
    expect(validateManagedWorktree(link)).toBeNull();
    for (const invalid of [subdir, repo, nestedHome]) expect(validateManagedWorktree(invalid, repo)).toBeNull();
  });

  it("rejects a non-repository and an unborn HEAD before creating a worktree", () => {
    expect(() => createManagedWorktree(repo, "task", home)).toThrow(/not inside a Git/);
    execFileSync("git", ["init"], { cwd: repo });
    expect(() => createManagedWorktree(repo, "task", home)).toThrow(/no HEAD commit/);
    expect(fs.existsSync(getWorktreesRoot(home))).toBe(false);
  });

  it("returns null for absent paths, files, and non-Git directories", () => {
    const file = path.join(home, "file");
    expect(validateManagedWorktree(file)).toBeNull();
    fs.writeFileSync(file, "");
    expect(validateManagedWorktree(file)).toBeNull();
    expect(validateManagedWorktree(repo)).toBeNull();
  });

  it("refuses a pre-existing destination without overwriting or removing it", () => {
    initCommittedRepo(repo);
    const existing = path.join(getWorktreesRoot(home), "task-existing");
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, "keep.txt"), "precious");
    expect(() => createManagedWorktree(repo, "task-existing", home)).toThrow(/already exists/);
    expect(fs.readFileSync(path.join(existing, "keep.txt"), "utf8")).toBe("precious");
  });

  it("reports untracked new files in gitSnapshot even when status.showUntrackedFiles=no", () => {
    initCommittedRepo(repo);
    execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: repo });

    const baseline = captureExecutionBaseline(repo);
    fs.writeFileSync(path.join(repo, "brand-new.txt"), "hello\n", "utf8");
    const snap = finalizeExecutionSnapshot({ callerCwd: repo, baseline });
    expect(snap.gitSnapshot?.has_uncommitted_changes).toBe(true);
  });

  it("GATE_PROPOSAL: isolates global git template creation from inherited GIT_DIR and GIT_INDEX_FILE", () => {
    const cleanEnv = stripGitLocationEnv(process.env);
    initCommittedRepo(repo);
    fs.writeFileSync(path.join(repo, "staged.txt"), "keep-staged\n", "utf8");
    execFileSync("git", ["add", "staged.txt"], { cwd: repo, env: cleanEnv });
    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      env: cleanEnv,
      encoding: "utf8",
    }).trim();
    const statusBefore = execFileSync("git", ["status", "--porcelain"], {
      cwd: repo,
      env: cleanEnv,
      encoding: "utf8",
    }).trim();

    let templateDir = "";
    let teardown: (() => void) | undefined;
    vi.stubEnv("GIT_DIR", path.join(repo, ".git"));
    vi.stubEnv("GIT_INDEX_FILE", path.join(repo, ".git", "index"));
    try {
      teardown = globalSetup({
        provide: (key: string, value: string) => {
          if (key === "gitTemplateDir") templateDir = value;
        },
      } as unknown as Parameters<typeof globalSetup>[0]);
      vi.unstubAllEnvs();
      expect(fs.existsSync(path.join(templateDir, ".git"))).toBe(true);
      expect(
        execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
          cwd: templateDir,
          env: stripGitLocationEnv(process.env),
          encoding: "utf8",
        }).trim()
      ).toMatch(/^[0-9a-f]{40}$/);
      expect(
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repo,
          env: stripGitLocationEnv(process.env),
          encoding: "utf8",
        }).trim()
      ).toBe(headBefore);
      expect(
        execFileSync("git", ["status", "--porcelain"], {
          cwd: repo,
          env: stripGitLocationEnv(process.env),
          encoding: "utf8",
        }).trim()
      ).toBe(statusBefore);
    } finally {
      vi.unstubAllEnvs();
      teardown?.();
    }
  });
});
