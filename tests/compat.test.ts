import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { detectTouchedGateOrTestFiles, isTestOrGateFile } from "../src/audit.js";
import { loadConfig, resolveExecutorProfile } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { loadTask } from "../src/store.js";
import type { SpawnFn } from "../src/types.js";
import { waitForTasks } from "../src/wait.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-compat-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill(): boolean {
    this.emit("close", null);
    return true;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("backward compatibility & audit signal", () => {
  it("loads legacy v0.1 config (without policy/effort/role/tags/useOutputSchema) and runs minimal marshai_run({ cwd, prompt })", async () => {
    const home = makeTempDir("marshai-home-v01-");
    const repo = makeTempDir("marshai-repo-v01-");
    const configPath = path.join(home, "config.json");

    const v01Config = {
      version: 1,
      defaultExecutor: "codex",
      defaultWaitMs: 30000,
      defaultTimeoutMs: 600000,
      executors: {
        codex: {
          adapter: "codex",
          enabled: true,
          command: "codex",
          sandbox: "workspace-write",
          skipGitRepoCheck: false,
        },
        "codex-readonly": {
          adapter: "codex",
          enabled: true,
          command: "codex",
          sandbox: "read-only",
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(v01Config, null, 2), "utf8");

    const loaded = loadConfig(configPath);
    expect(loaded.policy).toBeUndefined();
    expect(resolveExecutorProfile(loaded).name).toBe("codex");

    let capturedSchemaArg: string | undefined;
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      capturedSchemaArg = args[args.indexOf("--output-schema") + 1];
      const outputPath = args[args.indexOf("-o") + 1];
      const child = new FakeChildProcess();
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write('{"thread_id":"ses_v01_ok"}\n');
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: "completed",
            summary: "Legacy v0.1 config ran cleanly",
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
    });
    const rec = await runner.run({
      cwd: repo,
      prompt: "Minimal call",
      waitMs: 5000,
    });

    expect(rec.status).toBe("completed");
    expect(rec.result?.summary).toBe("Legacy v0.1 config ran cleanly");
    expect(capturedSchemaArg).toBeTruthy();
    expect(fs.existsSync(capturedSchemaArg as string)).toBe(true);
  });

  it("loads legacy v0.2 multi-executor config without policy or effort", () => {
    const home = makeTempDir("marshai-home-v02-");
    const configPath = path.join(home, "config.json");
    const v02Config = {
      version: 1,
      defaultExecutor: "claude",
      defaultWaitMs: 30000,
      defaultTimeoutMs: 600000,
      executors: {
        codex: {
          adapter: "codex",
          enabled: true,
          command: "codex",
          sandbox: "workspace-write",
        },
        claude: {
          adapter: "claude",
          enabled: true,
          command: "claude",
          sandbox: "workspace-write",
        },
        antigravity: {
          adapter: "antigravity",
          enabled: true,
          command: "agy",
          model: "gemini-4-neon-high",
          sandbox: "workspace-write",
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(v02Config, null, 2), "utf8");

    const loaded = loadConfig(configPath);
    expect(resolveExecutorProfile(loaded).name).toBe("claude");
    expect(resolveExecutorProfile(loaded, "antigravity").profile.model).toBe(
      "gemini-4-neon-high"
    );
  });

  it("reads, waits on, and resumes legacy task meta.json omitting v0.3 fields", async () => {
    const home = makeTempDir("marshai-meta-v01-");
    const repo = makeTempDir("marshai-repo-meta-");
    const configPath = path.join(home, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        defaultExecutor: "codex",
        defaultWaitMs: 30000,
        defaultTimeoutMs: 600000,
        executors: {
          codex: {
            adapter: "codex",
            enabled: true,
            command: "codex",
            sandbox: "workspace-write",
          },
        },
      }),
      "utf8"
    );

    const legacyTaskId = "tsk_20261207T000000Z_legacy";
    const taskDir = path.join(home, "tasks", legacyTaskId);
    fs.mkdirSync(taskDir, { recursive: true });
    const logPath = path.join(taskDir, "output.log");
    const outputPath = path.join(taskDir, "last-message.txt");
    fs.writeFileSync(logPath, "legacy log line\n", "utf8");

    const legacyMeta = {
      taskId: legacyTaskId,
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: repo,
      status: "completed",
      createdAt: "2026-12-07T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:10.000Z",
      sessionId: "ses_legacy_123",
      logPath,
      outputPath,
    };
    fs.writeFileSync(
      path.join(taskDir, "meta.json"),
      JSON.stringify(legacyMeta, null, 2),
      "utf8"
    );

    expect(loadTask(legacyTaskId, home)?.sessionId).toBe("ses_legacy_123");

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const out = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        fs.writeFileSync(out, "resumed ok", "utf8");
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
    const status = runner.getStatus(legacyTaskId);
    expect("task" in status && status.task.taskId).toBe(legacyTaskId);

    const waited = await waitForTasks({
      taskIds: [legacyTaskId],
      marshaiHome: home,
    });
    expect(waited.tasks[0]?.status).toBe("completed");

    const resumed = await runner.resume({
      taskId: legacyTaskId,
      prompt: "Continue legacy session",
      waitMs: 5000,
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.parentTaskId).toBe(legacyTaskId);
    expect(resumed.sessionId).toBe("ses_legacy_123");
  });

  it("flags test, gate, workflow, schema, and agent-contract files accurately", () => {
    expect(isTestOrGateFile("src/runner.ts")).toBe(false);
    expect(isTestOrGateFile("README.md")).toBe(false);
    expect(isTestOrGateFile("tests/runner.test.ts")).toBe(true);
    expect(isTestOrGateFile("./src/utils.spec.ts")).toBe(true);
    expect(isTestOrGateFile(".github/workflows/ci.yml")).toBe(true);
    expect(isTestOrGateFile("scripts/verify.ts")).toBe(true);
    expect(isTestOrGateFile("vitest.config.ts")).toBe(true);
    expect(isTestOrGateFile("schemas/task-result.schema.json")).toBe(true);
    expect(isTestOrGateFile("AGENTS.md")).toBe(true);

    expect(
      detectTouchedGateOrTestFiles([
        "src/runner.ts",
        "tests/runner.test.ts",
        "scripts/verify.ts",
        "tests/runner.test.ts",
      ])
    ).toEqual(["tests/runner.test.ts", "scripts/verify.ts"]);
  });
});
