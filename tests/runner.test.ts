import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { CorruptTaskMetadataError, createTaskDir, loadTask, saveTask } from "../src/store.js";
import type { SpawnFn } from "../src/types.js";
import { isolatedDefaultConfig } from "./runner-lifecycle-fixture.js";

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
  try {
    const sharedTemplate = inject("gitTemplateDir");
    if (sharedTemplate && fs.existsSync(sharedTemplate)) {
      fs.cpSync(sharedTemplate, repo, { recursive: true });
      return;
    }
  } catch {
    // Fall back when globalSetup context is absent.
  }
  gitCmd(repo, "init");
  gitCmd(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com",
    "commit", "--allow-empty", "-m", "init");
}

function setupWorktreeRunner(onSpawn?: (cwd: string, env: NodeJS.ProcessEnv) => void, exitCode = 0) {
  const home = makeTempDir("marshai-home-");
  const repo = makeTempDir("marshai-repo-");
  const configPath = path.join(home, "config.json");
  saveConfig(isolatedDefaultConfig(), configPath);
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
    saveConfig(isolatedDefaultConfig(), configPath);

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
    saveConfig(isolatedDefaultConfig(), configPath);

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
    saveConfig(isolatedDefaultConfig(), configPath);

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
    saveConfig(isolatedDefaultConfig(), configPath);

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
    saveConfig(isolatedDefaultConfig(), configPath);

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
    const cfg = isolatedDefaultConfig();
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
    saveConfig(isolatedDefaultConfig(), configPath);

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

  it("blocks nested run, resume, and review when already inside an executor session", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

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
    saveConfig(isolatedDefaultConfig(), configPath);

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

  it("preserves the original base and refreshes HEAD when resuming a diverged managed worktree", async () => {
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
    expect(safeResume.worktreePathVerified).toBe(true);
    expect(safeResume.gitSnapshot?.base_commit).toBe(runRec.gitSnapshot?.base_commit);
    expect(safeResume.gitSnapshot?.head_commit).toBe(gitCmd(wtDir, "rev-parse", "HEAD"));
    expect(safeResume.gitSnapshot?.head_commit).not.toBe(safeResume.gitSnapshot?.base_commit);
    expect(safeResume.gitSnapshot?.has_uncommitted_changes).toBe(false);

    deleteWtTestOnClose = true;
    const afterWtEdit = await runner.resume({
      taskId: runRec.taskId,
      cwd: callerRepo,
      prompt: "Delete worktree test",
      waitMs: 5000,
    });
    expect(afterWtEdit.worktreePathVerified).toBe(true);
    expect(afterWtEdit.gitSnapshot?.has_uncommitted_changes).toBe(true);
    expect(fs.existsSync(path.join(callerRepo, "tests/caller-only.test.ts"))).toBe(
      true
    );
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
    saveConfig(isolatedDefaultConfig(), configPath);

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
    expect(capturedCalls[0]?.stdin).toContain("Report blocking defects in blockers");
    expect(capturedCalls[0]?.stdin).not.toContain("Review convergence rules:");
    expect(capturedCalls[0]?.stdin).not.toContain("GATE_PROPOSAL:");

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
    expect(capturedCalls[1]?.stdin).toContain("Report blocking defects in blockers");
    expect(capturedCalls[1]?.stdin).not.toContain("Review convergence rules:");
    expect(capturedCalls[1]?.stdin).not.toContain("GATE_PROPOSAL:");
  });

  it("inherits parent model, effort, and useOutputSchema on resume unless overridden", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = isolatedDefaultConfig();
    cfg.executors.codex.effort = "high";
    saveConfig(cfg, configPath);

    const calls: Array<readonly string[]> = [];
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      calls.push(args);
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write('{"thread_id":"ses_inherit_1"}\n');
        fs.writeFileSync(outputPath, "ok", "utf8");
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

    const first = await runner.run({
      cwd: repo,
      prompt: "Deep analysis",
      model: "gpt-custom",
      effort: "xhigh",
      useOutputSchema: false,
      waitMs: 5000,
    });

    const resumed = await runner.resume({
      taskId: first.taskId,
      prompt: "Follow-up",
      waitMs: 5000,
    });

    expect(resumed.model).toBe("gpt-custom");
    expect(resumed.effort).toBe("xhigh");
    expect(resumed.useOutputSchema).toBe(false);
    expect(calls[1]).toContain("gpt-custom");
    expect(calls[1]).toContain('model_reasoning_effort="xhigh"');
    expect(calls[1]).not.toContain("--output-schema");

    const overridden = await runner.resume({
      taskId: first.taskId,
      prompt: "Quick check",
      effort: "low",
      useOutputSchema: true,
      waitMs: 5000,
    });
    expect(overridden.effort).toBe("low");
    expect(overridden.useOutputSchema).toBe(true);
    expect(calls[2]).toContain('model_reasoning_effort="low"');
    expect(calls[2]).toContain("--output-schema");
  });

  it("disables hard kill timeout when timeoutMs is 0 while enforcing positive timeouts", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = isolatedDefaultConfig();
    cfg.defaultTimeoutMs = 0;
    saveConfig(cfg, configPath);

    let childRef: FakeChildProcess | undefined;
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      childRef = child;
      child.stdin.resume();
      const outPath = args[args.indexOf("-o") + 1];
      child.stdin.on("end", () => {
        // Stay running briefly; do not close automatically.
        if (outPath) fs.writeFileSync(outPath, "ok", "utf8");
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: isolatedRunnerEnv(home),
    });

    const unlimited = await runner.run({
      cwd: repo,
      prompt: "Run without timeout",
      waitMs: 0,
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(runner.isActive(unlimited.taskId)).toBe(true);
    childRef?.emit("close", 0);
    await runner.waitForTask(unlimited.taskId, 2000);
    expect(loadTask(unlimited.taskId, home)?.status).toBe("completed");
  });
});
