import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createManagedWorktree, getWorktreesRoot, validateManagedWorktree } from "../src/worktree.js";

describe("managed worktrees", () => {
  let home: string;
  let repo: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-worktree-"));
    repo = path.join(home, "repo");
    fs.mkdirSync(repo);
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it("creates a detached checkout of caller HEAD from a repository subdirectory", () => {
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.com",
      "commit", "--allow-empty", "-m", "init",
    ], { cwd: repo });
    const subdir = path.join(repo, "subdir");
    fs.mkdirSync(subdir);
    const managed = createManagedWorktree(subdir, "task-one", home);
    const wt = path.join(fs.realpathSync(home), "worktrees", "task-one");
    expect(getWorktreesRoot(home)).toBe(path.join(home, "worktrees"));
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    expect(managed).toEqual({ repoRoot: fs.realpathSync(repo), worktreePath: wt, headCommit: head });
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim()).toBe(head);
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: wt, encoding: "utf8" }).trim()).toBe("");
    expect(validateManagedWorktree(wt)).toBe(wt);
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
});
