import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import {
  cleanupRepoTemplate,
  createTempTracker,
  gitCmd,
  initRepo,
  setupWorktreeRunner,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  cleanupTempDirs();
});

afterAll(() => {
  cleanupRepoTemplate();
});

describe("TaskRunner lifecycle worktree guards and rollback", () => {
  it("retains the worktree when the executor fails", async () => {
    const { repo, runner } = setupWorktreeRunner(makeTempDir, (cwd) => {
      fs.writeFileSync(path.join(cwd, "partial.txt"), "partial");
    }, 1);
    initRepo(repo);
    const run = await runner.run({ cwd: repo, prompt: "Edit", worktree: true, waitMs: 5000 });
    expect(run.status).toBe("failed");
    expect(fs.readFileSync(path.join(run.worktreePath!, "partial.txt"), "utf8")).toBe("partial");
    expect(gitCmd(repo, "status", "--porcelain")).toBe("");
  });

  it("rejects Git location overrides in worktree profiles before allocation or resume", async () => {
    let spawns = 0;
    const { repo, home, configPath, runner } = setupWorktreeRunner(makeTempDir, () => { spawns++; });
    initRepo(repo);
    const config = getDefaultConfig(), request = { cwd: repo, worktree: true, prompt: "Edit", waitMs: 5000 };
    config.executors.codex.env = { GIT_DIR: "" };
    saveConfig(config, configPath);
    await expect(runner.run(request)).rejects.toThrow(/GIT_DIR/);
    expect(fs.existsSync(path.join(home, "worktrees"))).toBe(false);
    config.executors.codex.env = {};
    saveConfig(config, configPath);
    const parent = await runner.run(request);
    config.executors.codex.env = { GIT_WORK_TREE: repo };
    saveConfig(config, configPath);
    await expect(runner.resume({ taskId: parent.taskId, prompt: "Continue" })).rejects.toThrow(/GIT_WORK_TREE/);
    expect(spawns).toBe(1);
  });

  it("strips inherited Git locations from managed worker environments", async () => {
    const spawned: string[] = [];
    const { repo, home, runner } = setupWorktreeRunner(makeTempDir, (cwd, env) => {
      spawned.push(cwd);
      expect(env).not.toHaveProperty("GIT_WORK_TREE");
      expect(env).not.toHaveProperty("GIT_INDEX_FILE");
    });
    initRepo(repo);
    fs.writeFileSync(path.join(repo, "caller-only.txt"), "staged");
    gitCmd(repo, "add", "caller-only.txt");
    vi.stubEnv("GIT_WORK_TREE", repo);
    vi.stubEnv("GIT_INDEX_FILE", path.join(repo, ".git/index"));
    try {
      const run = await runner.run({ cwd: repo, worktree: true, prompt: "Edit", waitMs: 5000 });
      const expected = path.join(fs.realpathSync(home), "worktrees", run.taskId);
      expect(run).toMatchObject({
        status: "completed",
        worktreePathVerified: true,
        gitSnapshot: {
          base_commit: expect.stringMatching(/^[0-9a-f]{40}$/),
          head_commit: expect.stringMatching(/^[0-9a-f]{40}$/),
          has_uncommitted_changes: false,
        },
      });
      const resumed = await runner.resume({ taskId: run.taskId, prompt: "Continue", waitMs: 5000 });
      expect(resumed).toMatchObject({ status: "completed", worktreePath: expected, worktreePathVerified: true });
      expect(spawned).toEqual([expected, expected]);
    } finally { vi.unstubAllEnvs(); }
  });
});
