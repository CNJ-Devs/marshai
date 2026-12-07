import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { CorruptTaskMetadataError, createTaskDir, loadTask } from "../src/store.js";
import type { SpawnFn } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-runner-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChildProcess extends EventEmitter {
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

  it("captures and persists worktreePath when worktree is true, and sets null when not requested", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const codexHome = makeTempDir("marshai-codex-home-");
    const worktreeDir = path.join(codexHome, "worktrees", "abc1", "repo");
    const sessionId = "ses_wt_42";

    const sessionDir = path.join(codexHome, "sessions", "2026", "12", "08");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, `rollout-${sessionId}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: { id: sessionId, cwd: worktreeDir },
      }) + "\n",
      "utf8"
    );

    const cfg = getDefaultConfig();
    cfg.executors.codex.env = { CODEX_HOME: codexHome };
    const configPath = path.join(home, "config.json");
    saveConfig(cfg, configPath);

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write(`{"type":"thread.started","thread_id":"${sessionId}"}\n`);
        fs.writeFileSync(outputPath, "ok", "utf8");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });

    const withoutWorktree = await runner.run({
      cwd: repo,
      prompt: "No worktree",
      waitMs: 5000,
    });
    expect(withoutWorktree.worktreePath).toBeNull();
    expect(loadTask(withoutWorktree.taskId, home)?.worktreePath).toBeNull();

    const withWorktree = await runner.run({
      cwd: repo,
      prompt: "With worktree",
      worktree: true,
      waitMs: 5000,
    });
    expect(withWorktree.worktreePath).toBe(path.resolve(worktreeDir));
    expect(loadTask(withWorktree.taskId, home)?.worktreePath).toBe(
      path.resolve(worktreeDir)
    );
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
});
