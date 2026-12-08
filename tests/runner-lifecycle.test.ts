import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { listTasks, loadTask } from "../src/store.js";
import type { SpawnFn } from "../src/types.js";
import * as worktree from "../src/worktree.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-runner-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isolatedRunnerEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.HOME = home;
  env.XDG_CONFIG_HOME = home;
  return env;
}

class FakeChildProcess extends EventEmitter {
  exitCode = null;
  signalCode = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    queueMicrotask(() => { this.stdout.end(); this.stderr.end(); this.emit("close", null); });
    return true;
  }
}

function gitCmd(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let repoTemplate: string | undefined;

function initRepo(repo: string): void {
  if (!repoTemplate) {
    repoTemplate = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-runner-tmpl-"));
    gitCmd(repoTemplate, "init");
    gitCmd(repoTemplate, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init");
  }
  fs.cpSync(repoTemplate, repo, { recursive: true });
}

function setupWorktreeRunner(onSpawn?: (cwd: string, env: NodeJS.ProcessEnv) => void, exitCode = 0) {
  const home = makeTempDir("marshai-home-");
  const repo = makeTempDir("marshai-repo-");
  const configPath = path.join(home, "config.json");
  saveConfig(getDefaultConfig(), configPath);
  const spawnFn: SpawnFn = (_cmd, _args, opts) => {
    const child = new FakeChildProcess();
    onSpawn?.(String(opts.cwd), opts.env!);
    child.stdin.resume();
    child.stdin.on("end", () => {
      // An executor-reported path must never redirect gate evaluation or resume.
      child.stdout.end(JSON.stringify({ thread_id: "ses_wt", worktree_path: repo }));
      child.stderr.end();
      child.emit("close", exitCode);
    });
    return child as unknown as ChildProcess;
  };
  const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn, env: isolatedRunnerEnv(home) });
  return { home, repo, runner, configPath };
}

function setupFinalSaveFailure() {
  const { home, repo, configPath } = setupWorktreeRunner();
  const spawnFn: SpawnFn = () => {
    const child = new FakeChildProcess();
    child.stdin.resume();
    child.stdin.on("end", () => { child.stdout.end(); child.stderr.end(); child.emit("close", 0); });
    return child as unknown as ChildProcess;
  };
  const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn, env: isolatedRunnerEnv(home) });
  const rename = fs.renameSync;
  const initialWrites = new Set<string>();
  const metadata = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    const dest = String(to);
    if (path.basename(dest) === "meta.json") {
      if (initialWrites.has(dest)) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      initialWrites.add(dest);
    }
    rename(from, to);
  });
  return { runner, repo, metadata };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  if (repoTemplate) fs.rmSync(repoTemplate, { recursive: true, force: true });
});

describe("TaskRunner lifecycle and rollback", () => {
  it("isolates executor writes, persists the managed path and inherits it on resume", async () => {
    const spawned: string[] = [];
    const { repo, home, runner } = setupWorktreeRunner((cwd) => {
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
    const { repo, home, runner } = setupWorktreeRunner(() => {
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
    const { repo, home, configPath } = setupWorktreeRunner();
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
    const { repo, home, configPath } = setupWorktreeRunner();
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
    const { runner, repo, metadata } = setupFinalSaveFailure();
    const baseline = worktree.captureExecutionBaseline(repo);
    const capture = vi
      .spyOn(worktree, "captureExecutionBaseline")
      .mockReturnValue(baseline);
    try {
      let firstId = "";
      for (let i = 0; i < 201; i++) {
        const task = await runner.review({ cwd: repo, uncommitted: true, waitMs: 2000 });
        firstId ||= task.taskId;
      }
      const task = { status: "failed", error: expect.stringMatching(/ENOSPC/) };
      expect(runner.getStatus(firstId)).toMatchObject({ task, isActive: false });
      expect(await runner.waitForTask(firstId, 0)).toMatchObject({ task, isActive: false });
      expect(await runner.cancel(firstId)).toMatchObject({ task, signalSent: false });
    } finally { capture.mockRestore(); metadata.mockRestore(); }
  });

  it("records git snapshot even when a clean run fails its final metadata save", async () => {
    const { runner, repo, metadata } = setupFinalSaveFailure();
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
    const { repo, home, runner } = setupWorktreeRunner(() => { spawns++; });
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    const write = fs.writeFileSync;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
      if (path.basename(String(file)) === `meta.json.${process.pid}.tmp`) {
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

  it.each(["log open", "log stream", "stdin"])("reaps the child before rolling back a %s setup failure", async (stage) => {
    const { repo, home, configPath } = setupWorktreeRunner();
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    const child = new FakeChildProcess();
    const fail = () => { throw new Error("setup failed"); };
    const spawnFn = vi.fn(() => {
      if (stage === "log open") {
        const [taskId] = fs.readdirSync(path.join(home, "tasks"));
        fs.mkdirSync(loadTask(taskId, home)!.logPath);
      }
      return child as unknown as ChildProcess;
    });
    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn, env: isolatedRunnerEnv(home) });
    const spy = stage === "log stream"
      ? vi.spyOn(fs, "createWriteStream").mockImplementationOnce(fail)
      : stage === "stdin" ? vi.spyOn(child.stdin, "end").mockImplementationOnce(fail) : undefined;
    // Hold close until we can observe that rollback is waiting for the child.
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    try {
      const rejected = expect(runner.run({ cwd: repo, prompt: "Edit", worktree: true })).rejects.toThrow(stage === "log open" ? /EISDIR/ : /setup failed/);
      await new Promise((resolve) => setImmediate(resolve));
      expect(spawnFn).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledWith("SIGKILL");
      expect(fs.readdirSync(path.join(home, "tasks"))).toHaveLength(1);
      child.emit("close", null);
      await rejected;
    } finally { spy?.mockRestore(); }
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
    expect(listTasks(undefined, home)).toEqual([]);
    for (const dir of ["tasks", "worktrees"]) expect(fs.readdirSync(path.join(home, dir))).toEqual([]);
  });

  it.each(["log only", "shared volume"])("GATE_PROPOSAL: preserves partial work after ENOSPC (%s)", async (failure) => {
    const { repo, home, configPath } = setupWorktreeRunner();
    initRepo(repo);
    const child = new FakeChildProcess();
    const runner = new TaskRunner({ marshaiHome: home, configPath, env: isolatedRunnerEnv(home),
      spawnFn: () => child as unknown as ChildProcess });
    const createStream = fs.createWriteStream;
    const spy = vi.spyOn(fs, "createWriteStream").mockImplementationOnce((...args) => {
      const stream = createStream(...args);
      vi.spyOn(stream, "write").mockImplementationOnce(() => {
        setImmediate(() => stream.emit("error", new Error("ENOSPC: no space left on device")));
        return false;
      });
      return stream;
    });
    const rename = fs.renameSync;
    const metadata = vi.spyOn(fs, "renameSync");
    try {
      const started = await runner.run({ cwd: repo, prompt: "Edit", worktree: true, waitMs: 0 });
      expect(started.status).toBe("running");
      const partial = path.join(started.worktreePath!, "partial.txt");
      fs.writeFileSync(partial, "partial");
      if (failure === "shared volume") {
        metadata.mockImplementation((from, to) => {
          if (path.basename(String(to)) === "meta.json") throw new Error("ENOSPC: no space left on device");
          rename(from, to);
        });
      }
      child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "ses_enospc" }) + "\n");
      if (failure === "shared volume") expect(child.killedSignals).toEqual(["SIGKILL"]);
      const { task, isActive } = await runner.waitForTask(started.taskId, 2000);
      expect(child.killedSignals).toEqual(["SIGKILL"]);
      expect(isActive).toBe(false);
      expect(task).toMatchObject({ status: "failed", error: expect.stringMatching(/ENOSPC/) });
      if (failure === "shared volume") {
        expect(loadTask(started.taskId, home)?.status).toBe("running");
        expect(runner.getStatus(started.taskId)).toMatchObject({ task, isActive: false });
        expect(await runner.waitForTask(started.taskId, 2000)).toEqual({ task, isActive: false });
        expect(runner.getStatus()).toMatchObject({ tasks: [task] });
      }
      expect(fs.readFileSync(partial, "utf8")).toBe("partial");
    } finally { metadata.mockRestore(); spy.mockRestore(); }
  });

  it("retains the worktree when the executor fails", async () => {
    const { repo, runner } = setupWorktreeRunner((cwd) => {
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
    const { repo, home, configPath, runner } = setupWorktreeRunner(() => { spawns++; });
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
    const { repo, home, runner } = setupWorktreeRunner((cwd, env) => {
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

  it("removes the task directory and detached worktree when run spec validation fails", async () => {
    let spawns = 0;
    const { repo, home, runner } = setupWorktreeRunner(() => { spawns++; });
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    await expect(runner.run({ cwd: repo, prompt: "Edit", executor: "codex", effort: "max", worktree: true }))
      .rejects.toThrow(/does not support effort="max"/);
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
    for (const dir of ["tasks", "worktrees"]) expect(fs.readdirSync(path.join(home, dir))).toEqual([]);
    expect(spawns).toBe(0);
  });

  it.each(["leaf symlink", "parent redirect"])("GATE_PROPOSAL: rejects a %s replacing a recorded worktree during finalization", async (mode) => {
    const parentRoot = makeTempDir("marshai-redirect-parent-");
    let sibling = "";
    const { repo, runner } = setupWorktreeRunner((cwd) => {
      if (mode === "leaf symlink") {
        fs.rmSync(cwd, { recursive: true, force: true });
        fs.symlinkSync(sibling, cwd, "dir");
        return;
      }
      const target = path.join(parentRoot, path.basename(cwd));
      gitCmd(repo, "worktree", "add", "--detach", target);
      fs.renameSync(path.dirname(cwd), `${path.dirname(cwd)}.orig`);
      fs.symlinkSync(parentRoot, path.dirname(cwd), "dir");
    });
    initRepo(repo);
    sibling = path.join(makeTempDir(), "sibling");
    if (mode === "leaf symlink") gitCmd(repo, "worktree", "add", "--detach", sibling);
    const run = await runner.run({ cwd: repo, worktree: true, prompt: "Redirect", waitMs: 5000 });
    expect(run).toMatchObject({
      status: "completed",
      worktreePathVerified: false,
    });
  });

  it("GATE_PROPOSAL: rolls back a failed post-checkout worktree allocation before spawn", async () => {
    let spawns = 0;
    const { repo, home, runner } = setupWorktreeRunner(() => { spawns++; });
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    const hook = path.join(repo, ".git", "hooks", "post-checkout");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await expect(runner.run({ cwd: repo, prompt: "Edit", worktree: true })).rejects.toThrow();
    expect(spawns).toBe(0);
    expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([]);
    expect(fs.existsSync(path.join(home, "tasks")) ? fs.readdirSync(path.join(home, "tasks")) : []).toEqual([]);
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
  });
});
