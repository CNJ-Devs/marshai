import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  CustomAdapter,
  getAdapter,
  listAdapterKinds,
  registerAdapter,
} from "../src/adapters/index.js";
import { interpolateArgTemplate } from "../src/adapters/custom.js";
import { MarshaiConfigSchema } from "../src/config.js";
import type {
  ExecutorAdapter,
  ExecutorProfileConfig,
  SpawnFn,
  TaskPaths,
} from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-custom-"): string {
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

describe("CustomAdapter & adapter registry", () => {
  it("interpolates placeholders safely without shell evaluation", () => {
    const res = interpolateArgTemplate(
      [
        "--model",
        "{{model}}",
        "--effort",
        "{{effort}}",
        "--prompt",
        "{{prompt}}",
        "--out",
        "{{output_path}}",
        "--schema",
        "{{schema_path}}",
      ],
      {
        prompt: "hello $(rm -rf /) `whoami`",
        cwd: "/tmp/repo",
        model: "my-model",
        effort: "xhigh",
        output_path: "/tmp/out.txt",
        schema_path: "/tmp/schema.json",
      }
    );
    expect(res.usedPromptPlaceholder).toBe(true);
    expect(res.args).toEqual([
      "--model",
      "my-model",
      "--effort",
      "xhigh",
      "--prompt",
      "hello $(rm -rf /) `whoami`",
      "--out",
      "/tmp/out.txt",
      "--schema",
      "/tmp/schema.json",
    ]);
  });

  it("builds run/resume/review specs and defaults stdin appropriately", () => {
    const dir = makeTempDir();
    const paths: TaskPaths = {
      taskDir: dir,
      metaPath: path.join(dir, "meta.json"),
      logPath: path.join(dir, "output.log"),
      outputPath: path.join(dir, "last.txt"),
      schemaPath: path.join(dir, "schema.json"),
    };
    const adapter = new CustomAdapter(paths.schemaPath);
    const profile: ExecutorProfileConfig = {
      adapter: "custom",
      enabled: true,
      command: "my-agent",
      model: "m1",
      runArgs: ["run", "--cwd", "{{cwd}}", "--model", "{{model}}", "--sandbox", "{{sandbox}}"],
      resumeArgs: ["resume", "{{session_id}}", "--prompt", "{{prompt}}"],
      reviewArgs: ["review", "--out", "{{output_path}}"],
    };

    const runSpec = adapter.buildRunSpec(
      { cwd: dir, prompt: "do work", effort: "high", sandbox: "read-only" },
      profile,
      paths
    );
    expect(runSpec.command).toBe("my-agent");
    expect(runSpec.args).toEqual(["run", "--cwd", dir, "--model", "m1", "--sandbox", "read-only"]);
    expect(runSpec.stdin).toBe("do work");

    const resumeSpec = adapter.buildResumeSpec(
      { cwd: dir, sessionId: "ses_42", prompt: "follow up" },
      profile,
      paths
    );
    expect(resumeSpec.args).toEqual(["resume", "ses_42", "--prompt", "follow up"]);
    expect(resumeSpec.stdin).toBeUndefined();

    const reviewSpec = adapter.buildReviewSpec({ cwd: dir, uncommitted: true }, profile, paths);
    expect(reviewSpec.args).toEqual(["review", "--out", paths.outputPath]);
    expect(reviewSpec.stdin).toContain("read-only code review");

    expect(() =>
      adapter.buildResumeSpec(
        { cwd: dir, sessionId: "ses_1", prompt: "hi" },
        { adapter: "custom", enabled: true, command: "no-resume" },
        paths
      )
    ).toThrow(/resumeArgs/);
  });

  it("parses text, json-envelope, and jsonl outputs and runs healthcheck", async () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, "out.txt");
    const fakeSpawn: SpawnFn = () => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stdout.write("my-agent 1.2.3\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };
    const adapter = new CustomAdapter(undefined, fakeSpawn);
    const health = await adapter.healthcheck({
      adapter: "custom",
      enabled: true,
      command: "my-agent",
      healthcheckArgs: ["-v"],
    });
    expect(health).toEqual({ status: "ready", available: true, version: "my-agent 1.2.3" });

    // JSON envelope
    const envOut = adapter.parseFinalOutput({
      stdout: JSON.stringify({
        session_id: "ses_env",
        usage: { input_tokens: 100, output_tokens: 50 },
        structured_output: {
          status: "completed",
          summary: "ok",
          changed_files: ["a.ts"],
          commands_run: [],
          blockers: [],
          next_steps: [],
        },
      }),
      stderr: "",
      outputPath: outPath,
    });
    expect(envOut.sessionId).toBe("ses_env");
    expect(envOut.tokensUsed).toBe(150);
    expect(envOut.result?.summary).toBe("ok");

    // JSONL
    const jsonlOut = adapter.parseFinalOutput({
      stdout: [
        '{"thread_id":"thr_9"}',
        '{"usage":{"total_tokens":321}}',
        '{"item":{"type":"agent_message","text":"Final report"}}',
      ].join("\n"),
      stderr: "",
      outputPath: outPath,
    });
    expect(jsonlOut.sessionId).toBe("thr_9");
    expect(jsonlOut.tokensUsed).toBe(321);
    expect(jsonlOut.rawLastMessage).toBe("Final report");

    // Text from outputPath overrides stdout
    fs.writeFileSync(outPath, "Plain markdown message", "utf8");
    expect(
      adapter.parseFinalOutput({ stdout: "ignored", stderr: "", outputPath: outPath })
    ).toEqual({ rawLastMessage: "Plain markdown message" });

    // Line-by-line parsing
    expect(adapter.parseStdoutLine('{"session_id":"s1","usage":{"total_tokens":12}}')).toEqual({
      sessionId: "s1",
      tokensUsed: 12,
      worktreePath: undefined,
    });
  });

  it("validates custom adapter in config schema and supports registerAdapter()", () => {
    const parsed = MarshaiConfigSchema.parse({
      version: 1,
      defaultExecutor: "my-custom",
      defaultWaitMs: 0,
      defaultTimeoutMs: 0,
      executors: {
        "my-custom": {
          adapter: "custom",
          enabled: true,
          command: "echo",
          runArgs: ["--prompt", "{{prompt}}"],
          outputFormat: "jsonl",
          stdinPrompt: false,
        },
      },
    });
    expect(parsed.executors["my-custom"]?.adapter).toBe("custom");
    expect(listAdapterKinds()).toContain("custom");

    const original = getAdapter("custom");
    const override: ExecutorAdapter = {
      ...original,
      healthcheck: async () => ({ status: "ready", available: true, version: "override" }),
    };
    try {
      registerAdapter("custom", override);
      expect(getAdapter("custom")).toBe(override);
    } finally {
      registerAdapter("custom", original);
    }
  });
});
