import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import * as gate from "../src/gate.js";
import { TaskRunner } from "../src/runner.js";
import { CorruptTaskMetadataError, createTaskDir, listTasks, loadTask, saveTask } from "../src/store.js";
import type { SpawnFn } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-runner-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isolatedRunnerEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MARSHAI_GATE_POLICY;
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
    queueMicrotask(() => {
      this.stdout.end();
      this.stderr.end();
      this.emit("close", null);
    });
    return true;
  }
}

function gitCmd(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(repo: string): void {
  gitCmd(repo, "init");
  gitCmd(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com",
    "commit", "--allow-empty", "-m", "init");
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
    child.stdin.on("end", () => {
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0);
    });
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
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("TaskRunner", () => {
  it("runs synchronously when finished within waitMs and parses structured output", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    let capturedStdin = "";
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const fakeSpawn: SpawnFn = (_cmd, args, opts) => {
      capturedEnv = opts.env;
      const child = new FakeChildProcess();
      const outIdx = args.indexOf("-o");
      const outputPath = args[outIdx + 1];

      child.stdin.on("data", (chunk: Buffer) => {
        capturedStdin += chunk.toString("utf8");
      });
      child.stdin.on("end", () => {
        child.stdout.write('{"type":"thread.started","thread_id":"ses_abc"}\n');
        child.stdout.write(
          '{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":10}}\n'
        );
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: "completed",
            summary: "Implemented feature",
            changed_files: ["src/a.ts"],
            commands_run: [{ command: "pnpm test", passed: true, notes: "all passed" }],
            blockers: [],
            next_steps: [],
          }),
          "utf8"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
    });

    const record = await runner.run({
      cwd: repo,
      prompt: "Build feature A",
      waitMs: 5000,
    });

    expect(capturedStdin).toContain("[MarshAI Executor Context: role=executor");
    expect(capturedStdin).toContain(`task_id=${record.taskId}`);
    expect(capturedStdin).toContain("Build feature A");
    expect(capturedEnv?.MARSHAI_ROLE).toBe("executor");
    expect(capturedEnv?.MARSHAI_TASK_ID).toBe(record.taskId);
    expect(capturedEnv?.MARSHAI_DEPTH).toBe("1");
    expect(record.status).toBe("completed");
    expect(record.sessionId).toBe("ses_abc");
    expect(record.tokensUsed).toBe(60);
    expect(record.result?.summary).toBe("Implemented feature");
    expect(record.result?.changed_files).toEqual(["src/a.ts"]);
  });

  it("falls back to rawLastMessage when output file is plain text", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        fs.writeFileSync(outputPath, "Plain text response", "utf8");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const record = await runner.run({ cwd: repo, prompt: "Say hi", waitMs: 5000 });

    expect(record.status).toBe("completed");
    expect(record.result).toBeUndefined();
    expect(record.rawLastMessage).toBe("Plain text response");
  });

  it("promotes long-running tasks to background after waitMs and supports cancel", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    let spawnedChild!: FakeChildProcess;
    const fakeSpawn: SpawnFn = () => {
      spawnedChild = new FakeChildProcess();
      return spawnedChild as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const initial = await runner.run({
      cwd: repo,
      prompt: "Long job",
      waitMs: 25,
    });

    expect(initial.status).toBe("running");

    const statusBeforeCancel = runner.getStatus(initial.taskId);
    expect("task" in statusBeforeCancel && statusBeforeCancel.isActive).toBe(true);

    const cancelled = await runner.cancel(initial.taskId);
    expect(cancelled.signalSent).toBe(true);
    expect(cancelled.task.status).toBe("cancelled");
    expect(spawnedChild.killedSignals).toContain("SIGTERM");
  });

  it("resolves parent task sessionId, executor, and cwd on resume", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const calls: Array<{ args: readonly string[] }> = [];
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      calls.push({ args });
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write('{"thread_id":"ses_parent_1"}\n');
        fs.writeFileSync(outputPath, "done", "utf8");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const first = await runner.run({
      cwd: repo,
      executor: "codex-readonly",
      prompt: "Inspect repo",
      waitMs: 5000,
    });

    const resumed = await runner.resume({
      taskId: first.taskId,
      prompt: "Check one more file",
      waitMs: 5000,
    });

    expect(resumed.parentTaskId).toBe(first.taskId);
    expect(resumed.executor).toBe("codex-readonly");
    expect(resumed.sessionId).toBe("ses_parent_1");
    expect(calls[1].args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(calls[1].args).toContain("ses_parent_1");
    expect(loadTask(resumed.taskId, home)?.parentTaskId).toBe(first.taskId);
  });

  it("uses adapter.parseFinalOutput for stdout-envelope executors like antigravity", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const fakeSpawn: SpawnFn = () => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({
            conversation_id: "agy_conv_77",
            status: "SUCCESS",
            structured_output: {
              status: "completed",
              summary: "Parsed from stdout envelope",
              changed_files: [],
              commands_run: [],
              blockers: [],
              next_steps: [],
            },
            usage: { total_tokens: 432 },
          }) + "\n"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const record = await runner.run({
      cwd: repo,
      executor: "antigravity-readonly",
      prompt: "Inspect repo",
      waitMs: 5000,
    });

    expect(record.status).toBe("completed");
    expect(record.adapter).toBe("antigravity");
    expect(record.sessionId).toBe("agy_conv_77");
    expect(record.tokensUsed).toBe(432);
    expect(record.result?.summary).toBe("Parsed from stdout envelope");
  });

  it("allows compatible executor override on resume and rejects incompatible overrides before spawn", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = getDefaultConfig();
    cfg.executors["codex-alt-home"] = {
      adapter: "codex",
      enabled: true,
      command: "codex",
      sandbox: "workspace-write",
      env: { CODEX_HOME: "/tmp/other-codex-home" },
    };
    cfg.executors["codex-custom-bin"] = {
      adapter: "codex",
      enabled: true,
      command: "/usr/local/bin/codex-alt",
      sandbox: "workspace-write",
    };
    saveConfig(cfg, configPath);

    let spawnCount = 0;
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      spawnCount += 1;
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write('{"thread_id":"ses_owner_1"}\n');
        fs.writeFileSync(outputPath, "ok", "utf8");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const initial = await runner.run({
      cwd: repo,
      executor: "codex",
      prompt: "Start work",
      waitMs: 5000,
    });
    expect(spawnCount).toBe(1);

    // Compatible override (same adapter, same command, same session env): codex -> codex-readonly
    const compatible = await runner.resume({
      taskId: initial.taskId,
      executor: "codex-readonly",
      prompt: "Read-only follow up",
      waitMs: 5000,
    });
    expect(compatible.executor).toBe("codex-readonly");
    expect(spawnCount).toBe(2);

    // Incompatible adapter: codex -> antigravity
    await expect(
      runner.resume({
        taskId: initial.taskId,
        executor: "antigravity",
        prompt: "Wrong adapter",
      })
    ).rejects.toThrow(/Resume requires the same adapter/);
    expect(spawnCount).toBe(2);

    // Incompatible session-isolation env: codex -> codex-alt-home
    await expect(
      runner.resume({
        taskId: initial.taskId,
        executor: "codex-alt-home",
        prompt: "Wrong CODEX_HOME",
      })
    ).rejects.toThrow(/session-isolation env mismatch \(CODEX_HOME\)/);
    expect(spawnCount).toBe(2);

    // Incompatible command binary
    await expect(
      runner.resume({
        taskId: initial.taskId,
        executor: "codex-custom-bin",
        prompt: "Wrong binary",
      })
    ).rejects.toThrow(/command "codex".*command "\/usr\/local\/bin\/codex-alt"/);
    expect(spawnCount).toBe(2);
  });

  it("surfaces CorruptTaskMetadataError on direct status/resume while keeping list healthy", () => {
    const home = makeTempDir("marshai-home-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const corruptId = "tsk_broken";
    const paths = createTaskDir(corruptId, home);
    fs.writeFileSync(paths.metaPath, "{invalid json", "utf8");

    const runner = new TaskRunner({ marshaiHome: home, configPath });
    expect(() => runner.getStatus(corruptId)).toThrow(CorruptTaskMetadataError);

    const listed = runner.getStatus();
    expect("tasks" in listed).toBe(true);
    if ("tasks" in listed) {
      expect(listed.tasks).toEqual([]);
      expect(listed.corrupt.map((c) => c.taskId)).toEqual([corruptId]);
    }
  });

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
    const baseline = gate.captureGateBaseline(repo);
    const capture = vi.spyOn(gate, "captureGateBaseline").mockReturnValue(baseline);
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

  it("requires review when a clean run fails its final metadata save", async () => {
    const { runner, repo, metadata } = setupFinalSaveFailure();
    try {
      initRepo(repo);
      const task = await runner.run({ cwd: repo, prompt: "Check", worktree: false, waitMs: 2000 });
      const expected = {
        status: "failed", error: expect.stringMatching(/ENOSPC/),
        reviewGate: { required: true, reasons: expect.arrayContaining(["execution_signal: task status=failed"]) },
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
      expect(run).toMatchObject({ status: "completed", worktreePathVerified: true,
        gateWeakening: { detected: false }, reviewGate: { required: false } });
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

  it("blocks nested run, resume, and review when already inside an executor session", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    let spawnCount = 0;
    const fakeSpawn: SpawnFn = () => {
      spawnCount += 1;
      return new FakeChildProcess() as unknown as ChildProcess;
    };

    const executorRunner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: { MARSHAI_ROLE: "executor", MARSHAI_TASK_ID: "tsk_outer" },
    });

    expect(executorRunner.getSessionContext()).toEqual({
      role: "executor",
      depth: 1,
      maxDepth: 1,
      taskId: "tsk_outer",
    });

    await expect(
      executorRunner.run({ cwd: repo, prompt: "Nested run" })
    ).rejects.toThrow(/Nested MarshAI delegation is blocked/);
    await expect(
      executorRunner.resume({ sessionId: "ses_1", cwd: repo, prompt: "Nested resume" })
    ).rejects.toThrow(/Nested MarshAI delegation is blocked/);
    await expect(
      executorRunner.review({ cwd: repo })
    ).rejects.toThrow(/Nested MarshAI delegation is blocked/);

    expect(spawnCount).toBe(0);
    expect(fs.existsSync(path.join(home, "tasks"))).toBe(false);

    const depthOnlyRunner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: { MARSHAI_DEPTH: "1" },
    });
    await expect(
      depthOnlyRunner.run({ cwd: repo, prompt: "Nested depth 1" })
    ).rejects.toThrow(/Nested MarshAI delegation is blocked/);
    expect(spawnCount).toBe(0);
  });

  it("honors MARSHAI_MAX_DEPTH to allow controlled sub-delegation and block beyond limit", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const fakeSpawn: SpawnFn = (_cmd, args, opts) => {
      capturedEnv = opts.env;
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        fs.writeFileSync(outputPath, "ok", "utf8");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const depth1Allowed = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: { MARSHAI_ROLE: "executor", MARSHAI_DEPTH: "1", MARSHAI_MAX_DEPTH: "2" },
    });

    const record = await depth1Allowed.run({
      cwd: repo,
      prompt: "Sub-task",
      waitMs: 5000,
    });
    expect(record.status).toBe("completed");
    expect(capturedEnv?.MARSHAI_ROLE).toBe("executor");
    expect(capturedEnv?.MARSHAI_DEPTH).toBe("2");

    const depth2Blocked = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: { MARSHAI_ROLE: "executor", MARSHAI_DEPTH: "2", MARSHAI_MAX_DEPTH: "2" },
    });
    await expect(
      depth2Blocked.run({ cwd: repo, prompt: "Too deep" })
    ).rejects.toThrow(/Nested MarshAI delegation is blocked/);
  });

  it("evaluates resume against the diverged managed worktree baseline", async () => {
    let deleteWtTestOnClose = false;
    const { repo: callerRepo, runner } = setupWorktreeRunner((cwd) => {
      if (deleteWtTestOnClose) fs.unlinkSync(path.join(cwd, "tests/wt-only.test.ts"));
    });
    initRepo(callerRepo);
    const runRec = await runner.run({
      cwd: callerRepo, prompt: "Start", worktree: true, waitMs: 5000,
    });
    const wtDir = runRec.worktreePath!;
    // Diverge caller branch with caller-only test
    fs.mkdirSync(path.join(callerRepo, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(callerRepo, "tests/caller-only.test.ts"),
      "expect(1).toBe(1);\n"
    );
    gitCmd(callerRepo, "add", "tests/caller-only.test.ts");
    gitCmd(
      callerRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "caller only test"
    );

    // Diverge worktree branch with worktree-only test
    fs.mkdirSync(path.join(wtDir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(wtDir, "tests/wt-only.test.ts"),
      "expect(1).toBe(1);\nexpect(2).toBe(2);\n"
    );
    gitCmd(wtDir, "add", "tests/wt-only.test.ts");
    gitCmd(
      wtDir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "worktree only test"
    );

    const safeResume = await runner.resume({
      taskId: runRec.taskId,
      cwd: callerRepo,
      prompt: "Continue in worktree",
      waitMs: 5000,
    });
    expect(safeResume.gateWeakening?.detected).toBe(false);

    deleteWtTestOnClose = true;
    const weakenedResume = await runner.resume({
      taskId: runRec.taskId,
      cwd: callerRepo,
      prompt: "Delete worktree test",
      waitMs: 5000,
    });
    expect(weakenedResume.gateWeakening?.detected).toBe(true);
    expect(weakenedResume.reviewGate?.human_approval_required).toBe(true);
    expect(
      weakenedResume.gateWeakening?.violations.some((v) =>
        v.includes("tests/wt-only.test.ts")
      )
    ).toBe(true);
  });

  it("rejects worktree execution outside Git and isolated resume without a recorded parent", async () => {
    let spawns = 0;
    const { repo, runner } = setupWorktreeRunner(() => { spawns++; });
    const request = { cwd: repo, worktree: true, prompt: "Edit" };
    await expect(runner.run(request)).rejects.toThrow(/not inside a Git/);
    await expect(runner.resume({ ...request, sessionId: "external" })).rejects.toThrow(/requires a parent task/);
    expect(spawns).toBe(0);
  });

  it("rejects missing, invalid, and previously rejected parent paths before resuming", async () => {
    let spawns = 0;
    const { repo, home, runner } = setupWorktreeRunner(() => { spawns++; });
    initRepo(repo);
    const run = await runner.run({ cwd: repo, worktree: true, prompt: "Start", waitMs: 5000 });
    const request = { taskId: run.taskId, prompt: "Resume" };
    await expect(runner.resume({ ...request, sessionId: "different" })).rejects.toThrow(/Session ID/);
    saveTask({ ...run, worktreePath: null }, home);
    await expect(runner.resume(request)).rejects.toThrow(/no verified worktree path/);
    saveTask({ ...run, worktreePathVerified: false }, home);
    await expect(runner.resume(request)).rejects.toThrow(/no verified worktree path/);
    saveTask(run, home);
    gitCmd(repo, "worktree", "remove", run.worktreePath!);
    await expect(runner.resume(request)).rejects.toThrow(/invalid worktree/);
    fs.symlinkSync(repo, run.worktreePath!, "dir");
    await expect(runner.resume(request)).rejects.toThrow(/invalid worktree/);
    saveTask({ ...run, worktreePath: repo }, home);
    await expect(runner.resume(request)).rejects.toThrow(/invalid worktree/);
    expect(spawns).toBe(1);
  });

  it("appends review convergence guidance to Codex review instructions when provided and leaves native review stdin empty otherwise", async () => {
    const home = makeTempDir("marshai-runner-rev-guide-home-");
    const repo = makeTempDir("marshai-runner-rev-guide-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const capturedCalls: Array<{
      args: readonly string[];
      stdin: string;
      hasDash: boolean;
    }> = [];
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      let stdinText = "";
      child.stdin.on("data", (chunk) => {
        stdinText += chunk.toString();
      });
      child.stdin.on("end", () => {
        capturedCalls.push({
          args: [...args],
          stdin: stdinText,
          hasDash: args.includes("-"),
        });
        child.stdout.write('{"thread_id":"ses_rev_guide"}\n');
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: "completed",
            summary: "Review complete.",
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          }),
          "utf8"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: isolatedRunnerEnv(home),
    });

    await runner.review({
      cwd: repo,
      uncommitted: true,
      waitMs: 5000,
    });
    expect(capturedCalls[0]?.hasDash).toBe(true);
    expect(capturedCalls[0]?.args).toContain("-s");
    expect(
      capturedCalls[0]?.args[capturedCalls[0].args.indexOf("-s") + 1]
    ).toBe("read-only");
    expect(capturedCalls[0]?.args).toContain("--output-schema");
    expect(
      capturedCalls[0]?.args.some((arg) =>
        arg.startsWith("developer_instructions=")
      )
    ).toBe(false);
    expect(capturedCalls[0]?.stdin).toContain("staged, unstaged, and untracked");
    expect(capturedCalls[0]?.stdin).toContain("Objective Blocking Gate:");

    await runner.review({
      cwd: repo,
      base: "main",
      instructions: "Verify round 2 Blocking fixes only",
      waitMs: 5000,
    });
    expect(capturedCalls[1]?.hasDash).toBe(true);
    expect(capturedCalls[1]?.args).not.toContain("--base");
    expect(capturedCalls[1]?.stdin).toContain("git diff 'main'..HEAD");
    expect(capturedCalls[1]?.stdin).toContain("git diff --cached");
    expect(capturedCalls[1]?.stdin).toContain("untracked files (git status)");
    expect(capturedCalls[1]?.stdin).toContain("Verify round 2 Blocking fixes only");
    expect(capturedCalls[1]?.stdin).toContain("Review convergence rules:");
    expect(capturedCalls[1]?.stdin).toContain("Objective Blocking Gate:");
    expect(capturedCalls[1]?.stdin).toContain("Scoped re-review (round 2+):");
  });
});
