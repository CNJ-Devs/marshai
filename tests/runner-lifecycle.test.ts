import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import * as liveness from "../src/liveness.js";
import { TaskRunner } from "../src/runner.js";
import { listTasks, loadTask } from "../src/store.js";
import * as worktree from "../src/worktree.js";
import {
  cleanupRepoTemplate,
  createTempTracker,
  FakeChildProcess,
  gitCmd,
  initRepo,
  isolatedRunnerEnv,
  setupFinalSaveFailure,
  setupWorktreeRunner,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

afterAll(() => {
  cleanupRepoTemplate();
});

describe("TaskRunner lifecycle and rollback", () => {
  it("isolates executor writes, persists the managed path and inherits it on resume", async () => {
    const spawned: string[] = [];
    const { repo, home, runner } = setupWorktreeRunner(makeTempDir, (cwd) => {
      spawned.push(cwd);
      if (spawned.length > 1) {
        fs.appendFileSync(path.join(cwd, "changes.txt"), "work\n");
      }
    });
    initRepo(repo);
    const request = { cwd: repo, prompt: "Edit", waitMs: 5000 };
    const direct = await runner.run(request);
    expect(loadTask(direct.taskId, home)?.worktreePath).toBeNull();

    const run = await runner.run({ ...request, worktree: true });
    const expected = path.join(fs.realpathSync(home), "worktrees", run.taskId);
    expect(loadTask(run.taskId, home)).toMatchObject({
      cwd: repo, status: "completed", worktreePath: expected, worktreePathVerified: true,
    });
    const resumed = await runner.resume({ taskId: run.taskId, prompt: "Continue", waitMs: 5000 });
    expect(resumed).toMatchObject({ worktree: true, worktreePath: expected, worktreePathVerified: true });
    expect(spawned).toEqual([repo, expected, expected]);
    expect(fs.readFileSync(path.join(expected, "changes.txt"), "utf8")).toBe("work\nwork\n");
    expect(gitCmd(repo, "status", "--porcelain")).toBe("");
  });

  it("removes the task and unregisters the worktree when spawn throws synchronously", async () => {
    const { repo, home, runner } = setupWorktreeRunner(makeTempDir, () => {
      throw Object.assign(new Error("spawn E2BIG"), { code: "E2BIG" });
    });
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    await expect(runner.run({ cwd: repo, prompt: "Edit", worktree: true })).rejects.toThrow(/E2BIG/);
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
    expect(listTasks(undefined, home)).toEqual([]);
    for (const dir of ["tasks", "worktrees"]) expect(fs.readdirSync(path.join(home, dir))).toEqual([]);
  });

  it("rolls back the task and worktree when the executable is missing", async () => {
    const { repo, home, configPath } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    const config = getDefaultConfig();
    config.executors.codex.command = "marshai-definitely-missing-binary-enoent";
    saveConfig(config, configPath);
    const runner = new TaskRunner({ marshaiHome: home, configPath, env: isolatedRunnerEnv(home) });
    await expect(runner.run({ cwd: repo, prompt: "Edit", worktree: true })).rejects.toThrow(/ENOENT/);
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
    expect(listTasks(undefined, home)).toEqual([]);
    for (const dir of ["tasks", "worktrees"]) expect(fs.readdirSync(path.join(home, dir))).toEqual([]);
  });

  it("preserves the completed exit when cancelled during the final log flush", async () => {
    const { repo, home, configPath } = setupWorktreeRunner(makeTempDir);
    const child = new FakeChildProcess();
    const runner = new TaskRunner({ marshaiHome: home, configPath, env: isolatedRunnerEnv(home),
      spawnFn: () => child as unknown as ChildProcess });
    const createStream = fs.createWriteStream;
    let releaseFlush!: () => void;
    const spy = vi.spyOn(fs, "createWriteStream").mockImplementationOnce((...args) => {
      const stream = createStream(...args);
      const end = stream.end.bind(stream);
      vi.spyOn(stream, "end").mockImplementationOnce(() => {
        releaseFlush = () => end();
        return stream;
      });
      return stream;
    });
    try {
      const started = await runner.run({ cwd: repo, prompt: "Edit", waitMs: 0 });
      child.emit("close", 0);
      vi.useFakeTimers();
      const cancelP = runner.cancel(started.taskId);
      let settled = false;
      cancelP.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(2500);
      expect(settled).toBe(false);
      expect(child.killedSignals).toEqual([]);
      releaseFlush();
      expect(await cancelP).toMatchObject({ signalSent: false, task: { status: "completed", exitCode: 0 } });
      expect(child.killedSignals).toEqual([]);
    } finally { vi.useRealTimers(); spy.mockRestore(); }
  });

  it("retains the oldest terminal outcome after 201 final metadata saves fail", async () => {
    const { runner, repo, metadata } = setupFinalSaveFailure(makeTempDir);
    const baseline = worktree.captureExecutionBaseline(repo);
    // All reviews have one owner. A denied ps probe otherwise gets retried for every fake child.
    const owner = liveness.captureCurrentProcessIdentity();
    const identity = vi.spyOn(liveness, "captureCurrentProcessIdentity").mockReturnValue(owner);
    const capture = vi
      .spyOn(worktree, "captureExecutionBaseline")
      .mockReturnValue(baseline);
    try {
      let firstId = "";
      const task = { status: "failed", error: expect.stringMatching(/ENOSPC/) };
      for (let i = 0; i < 201; i++) {
        const review = await runner.review({ cwd: repo, uncommitted: true, model: "fixture", waitMs: 2000 });
        expect(review).toMatchObject(task);
        firstId ||= review.taskId;
      }
      expect(runner.getStatus(firstId)).toMatchObject({ task, isActive: false });
      expect(await runner.waitForTask(firstId, 0)).toMatchObject({ task, isActive: false });
      expect(await runner.cancel(firstId)).toMatchObject({ task, signalSent: false });
    } finally { identity.mockRestore(); capture.mockRestore(); metadata.mockRestore(); }
  }, 15_000);

  it("records git snapshot even when a clean run fails its final metadata save", async () => {
    const { runner, repo, metadata } = setupFinalSaveFailure(makeTempDir);
    try {
      initRepo(repo);
      const task = await runner.run({ cwd: repo, prompt: "Check", worktree: false, waitMs: 2000 });
      const expected = {
        status: "failed",
        error: expect.stringMatching(/ENOSPC/),
        gitSnapshot: {
          base_commit: expect.stringMatching(/^[0-9a-f]{40}$/),
          head_commit: expect.stringMatching(/^[0-9a-f]{40}$/),
          has_uncommitted_changes: false,
        },
      };
      expect(task).toMatchObject(expected);
      expect(runner.getStatus(task.taskId)).toMatchObject({ task: expected });
    } finally { metadata.mockRestore(); }
  });

  it("rolls back the worktree without spawning when the initial metadata write fails", async () => {
    let spawns = 0;
    const { repo, home, runner } = setupWorktreeRunner(makeTempDir, () => { spawns++; });
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    const write = fs.writeFileSync;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
      if (/^meta\.json\.\d+(?:\.[0-9a-f-]+)?\.tmp$/.test(path.basename(String(file)))) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      write(file, ...args);
    });
    try {
      await expect(runner.run({ cwd: repo, prompt: "Edit", worktree: true })).rejects.toThrow(/ENOSPC/);
    } finally { spy.mockRestore(); }
    expect(spawns).toBe(0);
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
    expect(listTasks(undefined, home)).toEqual([]);
    for (const dir of ["tasks", "worktrees"]) expect(fs.readdirSync(path.join(home, dir))).toEqual([]);
  });
});
