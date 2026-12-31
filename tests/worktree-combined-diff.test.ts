import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGitReviewPrompt } from "../src/adapters/parse.js";
import { loadTask } from "../src/store.js";
import { inspectTaskGitDiff } from "../src/ui/git-diff.js";
import { computeCombinedWorktreeDiff } from "../src/worktree.js";
import { createTempTracker, gitCmd, initRepo, setupWorktreeRunner, useRepoTemplate } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

function write(dir: string, name: string, text: string | Buffer) {
  fs.writeFileSync(path.join(dir, name), text);
}

function commit(dir: string, message: string) {
  gitCmd(dir, "add", ".");
  gitCmd(dir, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", message);
  return gitCmd(dir, "rev-parse", "HEAD");
}

const initialCommit = useRepoTemplate(repo => {
  initRepo(repo);
  gitCmd(repo, "branch", "-M", "main");
  write(repo, ".gitignore", "*.ignored\n");
  write(repo, "shared-main.ts", "original\n");
  write(repo, "edit.ts", "before\n");
  return commit(repo, "A");
});

function watchIndex(dir: string) {
  const index = gitCmd(dir, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const original = fs.readFileSync(index);
  const { mtimeNs, ino } = fs.statSync(index, { bigint: true });
  return () => {
    expect(fs.readFileSync(index)).toEqual(original);
    expect(fs.statSync(index, { bigint: true })).toMatchObject({ mtimeNs, ino });
    expect(fs.existsSync(index + ".lock")).toBe(false);
  };
}

describe("combined worktree diff", () => {
  it("isolates all four candidate layers after main advances, without refreshing either index", async () => {
    const { repo, runner } = setupWorktreeRunner(makeTempDir);
    const base = initialCommit(repo);
    const task = await runner.run({
      cwd: repo, worktree: true, worktreeBranch: "candidate", prompt: "Edit", waitMs: 5000,
    });
    const wt = task.worktreePath!;
    write(wt, "committed.ts", "committed value\n");
    const head = commit(wt, "B");
    write(wt, "staged.ts", "staged value\n");
    gitCmd(wt, "add", "staged.ts");
    write(wt, "edit.ts", "unstaged value\n");
    write(wt, "new-file.ts", "first line\nnew value");
    write(wt, "binary.dat", Buffer.from([0, 1, 2, 255]));
    write(wt, "private.ignored", "ignored value\n");
    write(repo, "main-only.ts", "main only\n");
    commit(repo, "C");
    write(repo, "shared-main.ts", "main edit\n");
    const tip = commit(repo, "D");

    const checkIndex = watchIndex(wt);
    const checkMain = watchIndex(repo);
    vi.stubEnv("GIT_DIR", path.join(repo, ".git"));
    vi.stubEnv("GIT_WORK_TREE", repo);
    vi.stubEnv("GIT_INDEX_FILE", path.join(repo, ".git", "index"));
    const pinned = computeCombinedWorktreeDiff(wt, { baseCommit: base });
    const moved = computeCombinedWorktreeDiff(wt, { baseRef: "main" });
    const dashboard = inspectTaskGitDiff(task);
    const comparison = inspectTaskGitDiff(task, { baseRef: "main" });
    expect(pinned).toMatchObject({ effective_base_commit: base, base_advanced: false });
    expect(moved).toMatchObject({ effective_base_commit: tip, base_advanced: true });
    expect(dashboard).toMatchObject({ available: true, worktree_verified: true, base_commit: base, ...pinned });
    expect(comparison).toMatchObject({ available: true, base_commit: base, ...moved });
    for (const diff of [pinned, moved]) {
      expect(diff).toMatchObject({
        merge_base_commit: base, head_commit: head, truncated: false, has_uncommitted_changes: true,
        untracked_files: ["binary.dat", "new-file.ts"],
      });
      expect(diff.diff_stats).toEqual([
        { path: "committed.ts", added: 1, deleted: 0 },
        { path: "edit.ts", added: 1, deleted: 1 },
        { path: "staged.ts", added: 1, deleted: 0 },
        { path: "binary.dat", added: null, deleted: null },
        { path: "new-file.ts", added: 2, deleted: 0 },
      ]);
      expect(diff.diff_text).toContain("Binary files /dev/null and b/binary.dat differ");
      expect(diff.diff_text).toContain("+new value\n\\ No newline at end of file");
      expect(diff.total_diff_bytes).toBe(Buffer.byteLength(diff.diff_text));
    }
    const prompt = buildGitReviewPrompt({ cwd: wt, base: "main" }, { noShell: true });
    expect(prompt).toContain(`merge-base ${base}`);
    for (const text of [pinned.diff_text, moved.diff_text, prompt]) {
      for (const value of ["committed", "staged", "unstaged", "new"]) expect(text).toContain(`+${value} value`);
      expect(text).not.toMatch(/main-only|shared-main|ignored value|private\.ignored|\0/);
    }
    checkIndex();
    checkMain();
  });

  it("persists the creation SHA before spawn and through chained resumes after HEAD and main move", async () => {
    const runningBases: (string | undefined)[] = [];
    const { repo, runner, home } = setupWorktreeRunner(makeTempDir, (dir, env) => {
      runningBases.push(loadTask(env.MARSHAI_TASK_ID!, home)?.gitSnapshot?.base_commit);
      write(dir, "changes.ts", `iteration ${runningBases.length}\n`);
      commit(dir, "executor change");
    });
    const base = initialCommit(repo);
    const first = await runner.run({ cwd: repo, worktree: true, prompt: "Edit", waitMs: 5000 });
    write(repo, "main-only.ts", "unrelated\n");
    commit(repo, "advance main");
    const second = await runner.resume({ taskId: first.taskId, prompt: "Continue", waitMs: 5000 });
    const third = await runner.resume({ taskId: second.taskId, prompt: "Continue", waitMs: 5000 });
    expect(runningBases).toEqual([base, base, base]);
    for (const task of [first, second, third]) {
      expect(task.status).toBe("completed");
      expect(loadTask(task.taskId, home)?.gitSnapshot?.base_commit).toBe(base);
      expect(task.gitSnapshot?.head_commit).not.toBe(base);
    }
    expect(third.gitSnapshot?.head_commit).toBe(gitCmd(first.worktreePath!, "rev-parse", "HEAD"));
    expect(inspectTaskGitDiff(third).diff_text).toContain("+iteration 3");
  });

  it("uses the common ancestor for a non-ancestor SHA and rejects unresolved refs", () => {
    const repo = makeTempDir();
    const base = initialCommit(repo);
    write(repo, "main-only.ts", "upstream\n");
    const upstream = commit(repo, "upstream");
    gitCmd(repo, "checkout", "-b", "candidate", base);
    write(repo, "branch.ts", "candidate\n");
    commit(repo, "candidate");
    const diff = computeCombinedWorktreeDiff(repo, { baseCommit: upstream });
    expect(diff.merge_base_commit).toBe(base);
    expect(diff.diff_stats.map(file => file.path)).toEqual(["branch.ts"]);
    expect(() => computeCombinedWorktreeDiff(repo, { baseRef: "--help" })).toThrow(/Failed to resolve/);
    expect(computeCombinedWorktreeDiff(repo).diff_text).toBe("");
  });

  it("reports missing history without synthesizing deletions in plan-mode review", () => {
    const repo = makeTempDir();
    initialCommit(repo);
    gitCmd(repo, "switch", "--orphan", "unrelated");
    write(repo, "branch.ts", "candidate\n");
    commit(repo, "unrelated root");
    write(repo, "local.ts", "pending edit\n");
    expect(() => computeCombinedWorktreeDiff(repo, { baseRef: "main" })).toThrow(/No common merge-base/);
    const prompt = buildGitReviewPrompt({ cwd: repo, base: "main" }, { noShell: true });
    expect(prompt).toContain("No common merge-base");
    expect(prompt).toContain("+pending edit");
    expect(prompt).not.toContain("shared-main.ts");
  });

  it("keeps untracked paths repository-relative and reads only inside the requested directory", () => {
    const repo = makeTempDir();
    initialCommit(repo);
    const dir = path.join(repo, "nested");
    fs.mkdirSync(dir);
    write(repo, "outside.ts", "outside value");
    write(dir, "inside.ts", "inside value");
    const diff = computeCombinedWorktreeDiff(dir);
    expect(diff.untracked_files).toEqual(["nested/inside.ts"]);
    expect(diff.diff_text).toContain("+++ b/nested/inside.ts");
    expect(diff.diff_text).not.toContain("outside value");
  });

  it("bounds the UTF-8 prefix including untracked patches and preserves empty file stats", () => {
    const repo = makeTempDir();
    initialCommit(repo);
    write(repo, "empty", "");
    write(repo, "unicode name.ts", "🍊".repeat(40_000));
    const normal = computeCombinedWorktreeDiff(repo);
    expect(normal.diff_stats[0]).toEqual({ path: "empty", added: 0, deleted: 0 });
    const prefix = Buffer.byteLength(normal.diff_text.split("🍊")[0]!);
    for (const [maxDiffBytes, limit] of [[undefined, 65536], [999999, 131072], [prefix + 3, prefix + 3]] as const) {
      const diff = computeCombinedWorktreeDiff(repo, { maxDiffBytes });
      expect(diff.truncated).toBe(true);
      expect(diff.total_diff_bytes).toBeGreaterThan(limit);
      expect(Buffer.byteLength(diff.diff_text)).toBeLessThanOrEqual(limit);
      expect(Buffer.byteLength(diff.diff_text)).toBeGreaterThan(limit - 4);
      expect(diff.diff_text).not.toContain("\uFFFD");
    }
  });

  it("skips symlinks, oversized files and excess entries, and leaves an existing index lock alone", () => {
    const repo = makeTempDir();
    initialCommit(repo);
    const outside = makeTempDir();
    write(outside, "private", "outside value");
    fs.symlinkSync(path.join(outside, "private"), path.join(repo, "a-link"));
    fs.symlinkSync(outside, path.join(repo, "b-link"), "dir");
    write(repo, "c-large", "oversized".repeat(100_000));
    for (let i = 0; i < 130; i++) write(repo, `file-${i}`, "safe\n");
    write(repo, ".git/index.lock", "busy");
    const diff = computeCombinedWorktreeDiff(repo);
    expect(diff.truncated).toBe(true);
    expect(diff.untracked_files.length).toBeGreaterThan(0);
    expect(diff.untracked_files.length).toBeLessThanOrEqual(120);
    expect(diff.diff_text).not.toMatch(/outside value|oversized|a-link|b-link|c-large/);
    expect(fs.readFileSync(path.join(repo, ".git/index.lock"), "utf8")).toBe("busy");
  });
});
