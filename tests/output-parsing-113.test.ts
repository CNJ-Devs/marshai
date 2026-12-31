import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { CustomAdapter } from "../src/adapters/custom.js";
import { MAX_PROBE_OUTPUT_BYTES, runCliProbe } from "../src/adapters/healthcheck.js";
import { getAdapter, registerAdapter } from "../src/adapters/index.js";
import { OpenCodeAdapter } from "../src/adapters/opencode.js";
import { parseJsonEnvelopeOutput, tryParseJsonObject } from "../src/adapters/parse.js";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { BoundedStreamCapture, TaskRunner } from "../src/runner.js";
import type { ExecutorAdapter, SpawnFn } from "../src/types.js";
import {
  cleanupRepoTemplate,
  createTempTracker,
  FakeChildProcess,
  initRepo,
  isolatedRunnerEnv,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

function isolatedDefaultConfig() {
  const cfg = getDefaultConfig();
  for (const executor of Object.values(cfg.executors)) {
    executor.env = { ...executor.env, PATH: "" };
  }
  return cfg;
}

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

afterAll(() => {
  cleanupRepoTemplate();
});

describe("Issue #113 — Large (>2 MiB) output preserves terminal failures & session IDs", () => {
  it("classifies exit-0 runs as failed when terminal errors appear after >2 MiB of stdout across cursor, opencode, custom, and claude", async () => {
    const home = makeTempDir("marshai-113-big-home-");
    const repo = makeTempDir("marshai-113-big-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = isolatedDefaultConfig();
    cfg.executors["custom-jsonl"] = {
      adapter: "custom",
      enabled: true,
      command: "custom-agent",
      runArgs: ["--prompt", "{{prompt}}"],
      outputFormat: "jsonl",
    };
    saveConfig(cfg, configPath);

    const filler = `${JSON.stringify({
      type: "tool_call",
      payload: "x".repeat(32_000),
    })}\n`;
    const bigNoise = filler.repeat(80); // ~2.56 MiB > 2 MiB

    const scenarios: Array<{
      executor: string;
      header: string;
      terminal: string;
      expectedSession: string;
      expectedError: RegExp;
    }> = [
      {
        executor: "cursor",
        header: `${JSON.stringify({ type: "system", subtype: "init", session_id: "cur_big_1" })}\n`,
        terminal: `${JSON.stringify({ type: "result", is_error: true, result: "Cursor quota exhausted" })}\n`,
        expectedSession: "cur_big_1",
        expectedError: /Cursor quota exhausted/,
      },
      {
        executor: "opencode",
        header: `${JSON.stringify({ type: "step_start", sessionID: "oc_big_1" })}\n`,
        terminal: `${JSON.stringify({ type: "error", error: { data: { message: "OpenCode rate limited" } } })}\n`,
        expectedSession: "oc_big_1",
        expectedError: /OpenCode rate limited/,
      },
      {
        executor: "custom-jsonl",
        header: `${JSON.stringify({ session_id: "cust_big_1" })}\n`,
        terminal: `${JSON.stringify({ type: "turn.failed", error: { message: "Custom fatal failure" } })}\n`,
        expectedSession: "cust_big_1",
        expectedError: /Custom fatal failure/,
      },
      {
        executor: "claude-readonly",
        header: "Warning: verbose banner\n",
        terminal: `{\n  "session_id": "claude_big_1",\n  "is_error": true,\n  "error": "Claude terminal failure"\n}\n`,
        expectedSession: "claude_big_1",
        expectedError: /Claude terminal failure/,
      },
    ];

    let step = 0;
    const spawnFn: SpawnFn = () => {
      const scenario = scenarios[step++]!;
      const child = new FakeChildProcess();
      const emit = () => {
        child.stdout.write(scenario.header);
        // Write in chunks to exercise streaming rolling tail.
        for (let i = 0; i < 80; i += 1) {
          child.stdout.write(filler);
        }
        child.stdout.write(scenario.terminal);
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      };
      if (scenario.executor === "claude-readonly") {
        child.stdin.resume();
        child.stdin.once("end", emit);
      } else {
        queueMicrotask(emit);
      }
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn,
    });

    expect(bigNoise.length).toBeGreaterThan(2 * 1024 * 1024);

    for (const scenario of scenarios) {
      const record = await runner.run({
        cwd: repo,
        executor: scenario.executor,
        prompt: "Run large output task",
        waitMs: 10_000,
      });
      expect(record.exitCode).toBe(0);
      expect(record.status).toBe("failed");
      expect(record.sessionId).toBe(scenario.expectedSession);
      expect(record.error).toMatch(scenario.expectedError);
    }
  });

  it("preserves a middle-gap terminal error even when followed by >1.5 MiB of non-terminal noise", async () => {
    const home = makeTempDir("marshai-113-mid-home-");
    const repo = makeTempDir("marshai-113-mid-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    const filler = `${JSON.stringify({ type: "tool_call", data: "y".repeat(32_000) })}\n`;
    const spawnFn: SpawnFn = () => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ type: "system", session_id: "cur_mid_1" })}\n`);
        for (let i = 0; i < 45; i += 1) child.stdout.write(filler); // ~1.44 MiB (past 1 MiB head)
        child.stdout.write(`${JSON.stringify({ type: "error", message: "Middle fatal error" })}\n`);
        for (let i = 0; i < 50; i += 1) child.stdout.write(filler); // ~1.6 MiB (pushes error out of 1 MiB tail)
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn,
    });
    const record = await runner.run({ cwd: repo, executor: "cursor", prompt: "Audit", waitMs: 10_000 });
    expect(record.exitCode).toBe(0);
    expect(record.status).toBe("failed");
    expect(record.sessionId).toBe("cur_mid_1");
    expect(record.error).toBe("Middle fatal error");
  });

  it("falls back to reading logPath tail when cursor/opencode/custom parseFinalOutput is called directly with stdoutTruncated", () => {
    const dir = makeTempDir("marshai-113-logtail-");
    const outPath = path.join(dir, "missing.txt");

    const cursorLog = path.join(dir, "cursor.log");
    fs.writeFileSync(
      cursorLog,
      `${"filler\n".repeat(100)}${JSON.stringify({ type: "result", is_error: true, result: "Tail error" })}\n`,
      "utf8"
    );
    expect(
      new CursorAdapter().parseFinalOutput({
        stdout: JSON.stringify({ type: "system", session_id: "cur_direct" }),
        stderr: "",
        outputPath: outPath,
        logPath: cursorLog,
        stdoutTruncated: true,
      })
    ).toMatchObject({ sessionId: "cur_direct", error: "Tail error" });

    const ocLog = path.join(dir, "opencode.log");
    fs.writeFileSync(
      ocLog,
      `${"filler\n".repeat(100)}${JSON.stringify({ type: "error", message: "OC tail error" })}\n`,
      "utf8"
    );
    expect(
      new OpenCodeAdapter().parseFinalOutput({
        stdout: JSON.stringify({ type: "step_start", sessionID: "oc_direct" }),
        stderr: "",
        outputPath: outPath,
        logPath: ocLog,
        stdoutTruncated: true,
      })
    ).toMatchObject({ sessionId: "oc_direct", error: "OC tail error" });

    const customLog = path.join(dir, "custom.log");
    fs.writeFileSync(
      customLog,
      `${"filler\n".repeat(100)}${JSON.stringify({ type: "turn.failed", error: { message: "Custom tail error" } })}\n`,
      "utf8"
    );
    expect(
      new CustomAdapter().parseFinalOutput({
        stdout: JSON.stringify({ session_id: "cust_direct" }),
        stderr: "",
        outputPath: outPath,
        logPath: customLog,
        stdoutTruncated: true,
        outputFormat: "jsonl",
      })
    ).toMatchObject({ sessionId: "cust_direct", error: "Custom tail error" });
  });
});

describe("Issue #113 — Streaming multi-byte UTF-8 without U+FFFD corruption", () => {
  it("decodes split multi-byte UTF-8 characters losslessly across TaskRunner stdout and stderr chunks", async () => {
    const home = makeTempDir("marshai-113-utf8-home-");
    const repo = makeTempDir("marshai-113-utf8-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    const expectedText = "你好世界🚀测试";
    const stdoutPayload = Buffer.from(
      JSON.stringify({
        conversation_id: "agy_utf8",
        status: "SUCCESS",
        response: expectedText,
      }) + "\n",
      "utf8"
    );
    const stderrPayload = Buffer.from(`错误详情：${expectedText}\n`, "utf8");

    let runIdx = 0;
    const spawnFn: SpawnFn = () => {
      const idx = runIdx++;
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        if (idx === 0) {
          // Split every single byte so every 3-byte and 4-byte UTF-8 char spans chunks.
          for (let i = 0; i < stdoutPayload.length; i += 1) {
            child.stdout.write(stdoutPayload.subarray(i, i + 1));
          }
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0);
        } else {
          for (let i = 0; i < stderrPayload.length; i += 1) {
            child.stderr.write(stderrPayload.subarray(i, i + 1));
          }
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 1);
        }
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn,
    });

    const okRec = await runner.run({
      cwd: repo,
      executor: "antigravity-readonly",
      prompt: "Say hello",
      useOutputSchema: false,
      waitMs: 5000,
    });
    expect(okRec.status).toBe("completed");
    expect(okRec.rawLastMessage).toBe(expectedText);
    expect(okRec.rawLastMessage).not.toContain("\uFFFD");
    expect(fs.readFileSync(okRec.logPath, "utf8")).not.toContain("\uFFFD");

    const errRec = await runner.run({
      cwd: repo,
      executor: "antigravity-readonly",
      prompt: "Fail with utf8 stderr",
      useOutputSchema: false,
      waitMs: 5000,
    });
    expect(errRec.status).toBe("failed");
    expect(errRec.error).toBe(`错误详情：${expectedText}`);
    expect(errRec.error).not.toContain("\uFFFD");
  });

  it("decodes split multi-byte UTF-8 characters losslessly in runCliProbe", async () => {
    const outBytes = Buffer.from("版本 你好🚀 1.0.0\n", "utf8");
    const errBytes = Buffer.from("警告：权限不足🚀\n", "utf8");

    const fakeSpawn: SpawnFn = () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => {
        for (let i = 0; i < outBytes.length; i += 1) {
          child.stdout.write(outBytes.subarray(i, i + 1));
        }
        for (let i = 0; i < errBytes.length; i += 1) {
          child.stderr.write(errBytes.subarray(i, i + 1));
        }
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const probe = await runCliProbe("fake-cli", ["--version"], {}, 5000, fakeSpawn);
    expect(probe.stdout).toBe("版本 你好🚀 1.0.0\n");
    expect(probe.stderr).toBe("警告：权限不足🚀\n");
    expect(probe.stdout).not.toContain("\uFFFD");
    expect(probe.stderr).not.toContain("\uFFFD");
  });
});

describe("Issue #113 — Bounded newline-free buffering, backpressure & healthcheck probe cap", () => {
  it("handles large newline-free output without quadratic stalls and still parses trailing events after newline", async () => {
    const home = makeTempDir("marshai-113-nonl-home-");
    const repo = makeTempDir("marshai-113-nonl-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    const chunk = "a".repeat(8 * 1024);
    const spawnFn: SpawnFn = () => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        // 3 MiB with zero newlines across 384 chunks, then a newline and a terminal error line.
        for (let i = 0; i < 384; i += 1) {
          child.stdout.write(chunk);
        }
        child.stdout.write(`\n${JSON.stringify({ type: "error", message: "After huge line" })}\n`);
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn,
    });
    const startedAt = Date.now();
    const record = await runner.run({ cwd: repo, executor: "cursor", prompt: "Stream", waitMs: 10_000 });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(record.status).toBe("failed");
    expect(record.error).toBe("After huge line");
  });

  it("pauses source pipes on logStream backpressure, resumes on drain, and never stalls cancel/shutdown", async () => {
    const home = makeTempDir("marshai-113-bp-home-");
    const repo = makeTempDir("marshai-113-bp-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    const child1 = new FakeChildProcess();
    const child2 = new FakeChildProcess();
    let idx = 0;
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn: () => (idx++ === 0 ? child1 : child2) as unknown as ChildProcess,
    });

    const rawCreateWriteStream = fs.createWriteStream;
    let stream1!: fs.WriteStream;
    const spy = vi.spyOn(fs, "createWriteStream").mockImplementation((...args) => {
      const stream = rawCreateWriteStream(...args);
      const rawWrite = stream.write.bind(stream);
      let first = true;
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
        rawWrite(chunk as string | Buffer, ...(rest as []));
        if (first) {
          first = false;
          return false;
        }
        return true;
      }) as typeof stream.write);
      if (!stream1) stream1 = stream;
      return stream;
    });

    try {
      // Case 1: pause on write()===false, resume on drain, finish cleanly.
      const started1 = await runner.run({ cwd: repo, executor: "cursor", prompt: "BP 1", waitMs: 0 });
      child1.stdout.write(`${JSON.stringify({ type: "system", session_id: "bp_ses_1" })}\n`);
      expect(child1.stdout.isPaused()).toBe(true);
      expect(child1.stderr.isPaused()).toBe(true);

      stream1.emit("drain");
      expect(child1.stdout.isPaused()).toBe(false);
      expect(child1.stderr.isPaused()).toBe(false);

      child1.stdout.write(
        `${JSON.stringify({ type: "result", is_error: false, result: "drained ok" })}\n`
      );
      child1.stdout.end();
      child1.stderr.end();
      child1.emit("close", 0);

      const final1 = await runner.awaitCompletion(started1.taskId);
      expect(final1?.status).toBe("completed");
      expect(final1?.sessionId).toBe("bp_ses_1");
      expect(final1?.rawLastMessage).toBe("drained ok");

      // Case 2: backpressured without drain still cancels/shuts down cleanly without stalling.
      const started2 = await runner.run({ cwd: repo, executor: "cursor", prompt: "BP 2", waitMs: 0 });
      child2.stdout.write("pending chunk without drain\n");
      expect(child2.stdout.isPaused()).toBe(true);
      await runner.shutdownAll();
      const status2 = runner.getStatus(started2.taskId);
      expect("task" in status2 && status2.task.status).toBe("cancelled");
    } finally {
      spy.mockRestore();
    }
  });

  it("caps runCliProbe stdout and stderr capture at MAX_PROBE_OUTPUT_BYTES without trailing U+FFFD", async () => {
    const chunk = Buffer.from("你".repeat(20_000), "utf8"); // 60,000 bytes per chunk
    const fakeSpawn: SpawnFn = () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => {
        for (let i = 0; i < 20; i += 1) {
          child.stdout.write(chunk);
          child.stderr.write(chunk);
        }
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const probe = await runCliProbe("noisy-cli", ["--version"], {}, 5000, fakeSpawn);
    expect(Buffer.byteLength(probe.stdout, "utf8")).toBeLessThanOrEqual(MAX_PROBE_OUTPUT_BYTES);
    expect(Buffer.byteLength(probe.stderr, "utf8")).toBeLessThanOrEqual(MAX_PROBE_OUTPUT_BYTES);
    expect(Buffer.byteLength(probe.stdout, "utf8")).toBeGreaterThan(MAX_PROBE_OUTPUT_BYTES - 16);
    expect(probe.stdout).not.toContain("\uFFFD");
    expect(probe.stderr).not.toContain("\uFFFD");
  });
});

describe("Issue #113 — Custom adapter outputFormat support", () => {
  it("honors explicit jsonl, json-envelope, and text outputFormat while keeping legacy auto-detection", async () => {
    const home = makeTempDir("marshai-113-custom-home-");
    const repo = makeTempDir("marshai-113-custom-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = isolatedDefaultConfig();
    cfg.executors["custom-jsonl"] = {
      adapter: "custom",
      enabled: true,
      command: "custom-cli",
      runArgs: ["--prompt", "{{prompt}}"],
      outputFormat: "jsonl",
    };
    cfg.executors["custom-envelope"] = {
      adapter: "custom",
      enabled: true,
      command: "custom-cli",
      runArgs: ["--prompt", "{{prompt}}"],
      outputFormat: "json-envelope",
    };
    cfg.executors["custom-text"] = {
      adapter: "custom",
      enabled: true,
      command: "custom-cli",
      runArgs: ["--prompt", "{{prompt}}"],
      outputFormat: "text",
    };
    saveConfig(cfg, configPath);

    // Direct single-line JSONL item.completed agent_message parses properly when outputFormat === "jsonl".
    const adapter = new CustomAdapter();
    const singleJsonlLine = JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Single line JSONL answer" },
    });
    expect(
      adapter.parseFinalOutput({
        stdout: singleJsonlLine,
        stderr: "",
        outputPath: path.join(home, "missing.txt"),
        outputFormat: "jsonl",
      })
    ).toMatchObject({ rawLastMessage: "Single line JSONL answer", error: undefined });

    // End-to-end via TaskRunner for jsonl, json-envelope, and text profiles.
    const outputs = [
      `${singleJsonlLine}\n`,
      `Warning: startup banner\n{\n  "session_id": "env_ses_1",\n  "is_error": true,\n  "error": "Envelope failed"\n}\n`,
      `${JSON.stringify({ session_id: "not-parsed", type: "error", message: "literal json text" })}\n`,
    ];
    let step = 0;
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn: () => {
        const text = outputs[step++]!;
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stdout.write(text);
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0);
        });
        return child as unknown as ChildProcess;
      },
    });

    const jsonlRec = await runner.run({
      cwd: repo,
      executor: "custom-jsonl",
      prompt: "Single JSONL",
      waitMs: 5000,
    });
    expect(jsonlRec.status).toBe("completed");
    expect(jsonlRec.rawLastMessage).toBe("Single line JSONL answer");

    const envRec = await runner.run({
      cwd: repo,
      executor: "custom-envelope",
      prompt: "Pretty envelope",
      waitMs: 5000,
    });
    expect(envRec.status).toBe("failed");
    expect(envRec.sessionId).toBe("env_ses_1");
    expect(envRec.error).toBe("Envelope failed");

    const textRec = await runner.run({
      cwd: repo,
      executor: "custom-text",
      prompt: "Plain text",
      waitMs: 5000,
    });
    expect(textRec.status).toBe("completed");
    expect(textRec.sessionId).toBeUndefined();
    expect(textRec.error).toBeUndefined();
    expect(textRec.rawLastMessage).toContain("literal json text");
  });
});

describe("Issue #113 — Detached dispatch guard for non-serializable runtime overrides", () => {
  it("stays in-process without forking when getAdapterFn, registerAdapter(), or spawnFn overrides are active", async () => {
    const home = makeTempDir("marshai-113-dispatch-home-");
    const repo = makeTempDir("marshai-113-dispatch-repo-");
    initRepo(repo);
    const configPath = path.join(home, "config.json");
    const cfg = isolatedDefaultConfig();
    cfg.executors["custom-test"] = {
      adapter: "custom",
      enabled: true,
      command: process.execPath,
      runArgs: ["-e", "process.stdout.write('ok\\n')"],
      outputFormat: "text",
    };
    saveConfig(cfg, configPath);

    const forkSpy = vi.spyOn(childProcess, "fork").mockImplementation(() => {
      throw new Error("fork should not be called when non-serializable overrides are active");
    });

    // 1. Custom getAdapterFn stays in-process and uses the injected adapter.
    let customGetAdapterUsed = false;
    const customAdapter = getAdapter("custom");
    const wrappedAdapter: ExecutorAdapter = {
      ...customAdapter,
      buildRunSpec(req, profile, paths) {
        customGetAdapterUsed = true;
        return customAdapter.buildRunSpec(req, profile, paths);
      },
    };
    const runnerWithGetAdapter = new TaskRunner({
      supervision: "dispatch",
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      getAdapterFn: () => wrappedAdapter,
    });
    const rec1 = await runnerWithGetAdapter.run({
      cwd: repo,
      executor: "custom-test",
      prompt: "Override getAdapterFn",
      waitMs: 5000,
    });
    expect(customGetAdapterUsed).toBe(true);
    expect(rec1.status).toBe("completed");
    expect(rec1.detached).toBeUndefined();
    expect(forkSpy).not.toHaveBeenCalled();

    // 2. Runtime registerAdapter() override stays in-process and runs the registered override.
    const originalCustom = getAdapter("custom");
    let registeredOverrideUsed = false;
    const registeredOverride: ExecutorAdapter = {
      ...originalCustom,
      buildRunSpec(req, profile, paths) {
        registeredOverrideUsed = true;
        return originalCustom.buildRunSpec(req, profile, paths);
      },
    };
    registerAdapter("custom", registeredOverride);
    try {
      const runnerWithRegistered = new TaskRunner({
        supervision: "dispatch",
        marshaiHome: home,
        configPath,
        env: isolatedRunnerEnv(home),
      });
      const rec2 = await runnerWithRegistered.run({
        cwd: repo,
        executor: "custom-test",
        prompt: "Override registerAdapter",
        waitMs: 5000,
      });
      expect(registeredOverrideUsed).toBe(true);
      expect(rec2.status).toBe("completed");
      expect(rec2.detached).toBeUndefined();
      expect(forkSpy).not.toHaveBeenCalled();
    } finally {
      registerAdapter("custom", originalCustom);
    }

    // 3. Injected spawnFn stays in-process without forking.
    const spawnFn = vi.fn<SpawnFn>(() => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stdout.write("injected\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    });
    const runnerWithSpawn = new TaskRunner({
      supervision: "dispatch",
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn,
    });
    const rec3 = await runnerWithSpawn.run({
      cwd: repo,
      executor: "custom-test",
      prompt: "Override spawnFn",
      waitMs: 5000,
    });
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(rec3.rawLastMessage).toBe("injected");
    expect(forkSpy).not.toHaveBeenCalled();

    // 4. Plain supervision: "dispatch" without overrides still attempts detached fork.
    forkSpy.mockRestore();
    const forkCalled = vi.spyOn(childProcess, "fork").mockImplementationOnce(() => {
      throw Object.assign(new Error("simulated fork denied"), { code: "EPERM" });
    });
    const plainRunner = new TaskRunner({
      supervision: "dispatch",
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
    });
    const rec4 = await plainRunner.run({
      cwd: repo,
      executor: "custom-test",
      prompt: "Plain dispatch",
      waitMs: 5000,
    });
    if (process.platform !== "win32") {
      expect(forkCalled).toHaveBeenCalledTimes(1);
    }
    expect(rec4.status).toBe("completed");
  });
});

describe("Issue #113 — Exogent parseCliEnvelopes framing alignment", () => {
  it("recovers error and session ID from warning banners followed by pretty-printed multi-line JSON envelopes", () => {
    const prettyWithBanner = [
      "Warning: experimental flag enabled",
      "Notice: using cached credentials",
      "{",
      '  "conversation_id": "agy_pretty_1",',
      '  "is_error": true,',
      '  "error": {',
      '    "message": "Quota exceeded on pretty envelope"',
      "  }",
      "}",
    ].join("\n");

    expect(tryParseJsonObject(prettyWithBanner)).toEqual({
      conversation_id: "agy_pretty_1",
      is_error: true,
      error: { message: "Quota exceeded on pretty envelope" },
    });

    const parsed = parseJsonEnvelopeOutput(prettyWithBanner);
    expect(parsed.sessionId).toBe("agy_pretty_1");
    expect(parsed.error).toBe("Quota exceeded on pretty envelope");

    // Works with BOM/NBSP outer padding and trailing truncated line.
    const padded = `\uFEFFbanner line\r\n{\r\n  "session_id": "ses_padded",\r\n  "subtype": "error_max_turns",\r\n  "result": "Reached max turns"\r\n}\u00A0\r\n{truncated`;
    const parsedPadded = parseJsonEnvelopeOutput(padded);
    expect(parsedPadded.sessionId).toBe("ses_padded");
    expect(parsedPadded.error).toBe("Reached max turns");

    // CursorAdapter also recovers pretty-printed JSON error after warning banner.
    const cursorParsed = new CursorAdapter().parseFinalOutput({
      stdout: `Warning: cursor telemetry disabled\n{\n  "type": "error",\n  "session_id": "cur_pretty_1",\n  "message": "Cursor auth expired"\n}\n`,
      stderr: "",
      outputPath: "",
    });
    expect(cursorParsed.sessionId).toBe("cur_pretty_1");
    expect(cursorParsed.error).toBe("Cursor auth expired");
  });
});

describe("Issue #113 — Review P2 hardening (custom output-file precedence & BoundedStreamCapture boundaries)", () => {
  it("preserves custom adapter file-sourced result on truncated stdout without overriding from stdout noise", async () => {
    const home = makeTempDir("marshai-113-fileprec-home-");
    const repo = makeTempDir("marshai-113-fileprec-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = isolatedDefaultConfig();
    cfg.executors["custom-file"] = {
      adapter: "custom",
      enabled: true,
      command: "custom-cli",
      runArgs: ["--out", "{{output_path}}", "--prompt", "{{prompt}}"],
      outputFormat: "jsonl",
    };
    saveConfig(cfg, configPath);

    const filler = `${JSON.stringify({ type: "tool_call", data: "z".repeat(32_000) })}\n`;
    const spawnFn: SpawnFn = (_cmd, args) => {
      const outputPath = args[args.indexOf("--out") + 1]!;
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: "completed",
            summary: "Dedicated output file succeeded",
            changed_files: ["src/a.ts"],
            commands_run: [],
            blockers: [],
            next_steps: [],
          }),
          "utf8"
        );
        // Emit >2.5 MiB stdout noise including a mid-stream error line; dedicated output file takes precedence.
        for (let i = 0; i < 45; i += 1) child.stdout.write(filler);
        child.stdout.write(`${JSON.stringify({ type: "error", message: "transient stdout noise" })}\n`);
        for (let i = 0; i < 45; i += 1) child.stdout.write(filler);
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn,
    });
    const record = await runner.run({
      cwd: repo,
      executor: "custom-file",
      prompt: "Write result to file",
      waitMs: 10_000,
    });
    expect(record.status).toBe("completed");
    expect(record.error).toBeUndefined();
    expect(record.result?.summary).toBe("Dedicated output file succeeded");
  });

  it("trims BoundedStreamCapture tail precisely by line boundary without dropping complete first lines or keeping trailing partial garbage", () => {
    // 1. Tail already starts right after '\n' -> keeps complete first line intact.
    const aligned = new BoundedStreamCapture(10, 20);
    aligned.append("HEAD0\nHEAD"); // 10 chars (fills head)
    aligned.append("dropped\n"); // 8 chars (will be discarded; ends with '\n')
    aligned.append("FIRST\nSECOND\nTHIRD!\n"); // 20 chars (exact tailMax -> drops "dropped\n")
    expect(aligned.toOutput()).toEqual({
      text: "HEAD0\nFIRST\nSECOND\nTHIRD!\n",
      tail: "FIRST\nSECOND\nTHIRD!\n",
      truncated: true,
    });

    // 2. Single chunk larger than tailMax whose cut lands right after '\n' -> keeps complete first line.
    const singleAligned = new BoundedStreamCapture(5, 12);
    singleAligned.append("HEAD\n");
    singleAligned.append("skip_me\nLINE1\nLINE2\n"); // 20 chars; last 12 = "LINE1\nLINE2\n", preceded by '\n'
    expect(singleAligned.toOutput()).toEqual({
      text: "HEAD\nLINE1\nLINE2\n",
      tail: "LINE1\nLINE2\n",
      truncated: true,
    });

    // 3. Tail starts mid-line and its ONLY '\n' is the trailing character -> drops partial garbage fragment cleanly.
    const trailingPartial = new BoundedStreamCapture(5, 10);
    trailingPartial.append("HEAD\n");
    trailingPartial.append("0123456789abcdefghij\n"); // last 10 = "bcdefghij\n", preceded by 'a' (mid-line)
    expect(trailingPartial.toOutput()).toEqual({
      text: "HEAD",
      tail: "",
      truncated: true,
    });

    // 4. Tail starts mid-line with multiple lines -> drops only the partial leading fragment.
    const midLineMulti = new BoundedStreamCapture(5, 16);
    midLineMulti.append("HEAD\n");
    midLineMulti.append("discard_part\nGOOD_TAIL\n"); // 23 chars; last 16 = "_part\nGOOD_TAIL\n", preceded by 'd'
    expect(midLineMulti.toOutput()).toEqual({
      text: "HEAD\nGOOD_TAIL\n",
      tail: "GOOD_TAIL\n",
      truncated: true,
    });

    // 5. Tail starts mid-line with zero newlines anywhere -> preserves raw suffix.
    const noNewline = new BoundedStreamCapture(5, 8);
    noNewline.append("HEAD_");
    noNewline.append("0123456789ABCDEF");
    expect(noNewline.toOutput()).toEqual({
      text: "HEAD_\n89ABCDEF",
      tail: "89ABCDEF",
      truncated: true,
    });
  });
});
