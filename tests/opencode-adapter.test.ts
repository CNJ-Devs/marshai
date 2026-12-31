import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import { OpenCodeAdapter } from "../src/adapters/opencode.js";
import type { ExecutorProfileConfig, SpawnFn, TaskPaths } from "../src/types.js";

const profile: ExecutorProfileConfig = {
  adapter: "opencode",
  enabled: true,
  command: "opencode",
  model: "openai/gpt-5",
  sandbox: "workspace-write",
  useOutputSchema: true,
  // Isolate synthetic unit specs from host-installed opencode CLI binaries on PATH.
  env: { PATH: "" },
};

const paths: TaskPaths = {
  taskDir: "/tmp/marshai/tasks/t1",
  metaPath: "/tmp/marshai/tasks/t1/meta.json",
  logPath: "/tmp/marshai/tasks/t1/output.log",
  outputPath: "/tmp/marshai/tasks/t1/last-message.txt",
};

interface ProbeStep {
  error?: Error;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
}

function makeFakeSpawn(steps: ProbeStep[]): SpawnFn {
  let idx = 0;
  return () => {
    const step = steps[idx++] ?? { exitCode: 1, stderr: "unexpected call" };
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;

    queueMicrotask(() => {
      if (step.error) {
        child.emit("error", step.error);
        return;
      }
      if (step.stdout) child.stdout.write(step.stdout);
      if (step.stderr) child.stderr.write(step.stderr);
      child.stdout.end();
      child.stderr.end();
      child.emit("close", step.exitCode ?? 0);
    });

    return child as unknown as ChildProcess;
  };
}

describe("OpenCodeAdapter", () => {
  const adapter = new OpenCodeAdapter();

  it("maps sandbox modes to build/plan agents, forwards model/effort, and builds resume/review specs", () => {
    const rwSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Implement feature X", effort: "high" },
      profile,
      paths
    );
    expect(rwSpec.command).toBe("opencode");
    expect(rwSpec.cwd).toBe("/repo");
    expect(rwSpec.stdin).toBeUndefined();
    expect(rwSpec.args.slice(0, 9)).toEqual([
      "run",
      "--format",
      "json",
      "--agent",
      "build",
      "--auto",
      "-m",
      "openai/gpt-5#high",
      "--",
    ]);
    expect(rwSpec.args.at(-1)).toContain("Implement feature X");
    expect(rwSpec.args.at(-1)).toContain("[MarshAI Output Format:");

    const roSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Audit", sandbox: "read-only", useOutputSchema: false },
      profile,
      paths
    );
    expect(roSpec.args).toEqual([
      "run",
      "--format",
      "json",
      "--agent",
      "plan",
      "-m",
      "openai/gpt-5",
      "--",
      "Audit",
    ]);

    const resumeSpec = adapter.buildResumeSpec(
      {
        cwd: "/repo",
        sessionId: "ses_opencode_123",
        prompt: "Continue",
        effort: "medium",
        useOutputSchema: false,
      },
      profile,
      paths
    );
    expect(resumeSpec.args).toEqual([
      "run",
      "--format",
      "json",
      "-s",
      "ses_opencode_123",
      "--agent",
      "build",
      "--auto",
      "-m",
      "openai/gpt-5#medium",
      "--",
      "Continue",
    ]);

    const reviewSpec = adapter.buildReviewSpec(
      { cwd: "/repo", commit: "deadbeef" },
      profile,
      paths
    );
    expect(reviewSpec.args.slice(0, 5)).toEqual([
      "run",
      "--format",
      "json",
      "--agent",
      "plan",
    ]);
    expect(reviewSpec.args.at(-1)).toContain('commit "deadbeef"');
  });

  it("rejects unsupported ephemeral execution", () => {
    expect(() =>
      adapter.buildRunSpec({ cwd: "/repo", prompt: "Hi", ephemeral: true }, profile, paths)
    ).toThrow(/does not support "ephemeral: true"/);
  });

  it("parses OpenCode JSONL stream lines, fenced structured output, token totals, and errors", () => {
    const lineEv = adapter.parseStdoutLine(
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_oc_42",
        part: { tokens: { input: 200, output: 80, reasoning: 20, total: 300 } },
      })
    );
    expect(lineEv).toEqual({ sessionId: "ses_oc_42", tokensUsed: 300 });

    const stdout = [
      JSON.stringify({
        type: "step_start",
        sessionID: "ses_oc_99",
        part: { id: "prt_1", sessionID: "ses_oc_99", type: "step-start" },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses_oc_99",
        part: {
          id: "prt_2",
          type: "text",
          text: '```json\n{"status":"completed","summary":"OC_OK","changed_files":["a.ts"],"commands_run":[],"blockers":[],"next_steps":[]}\n```',
        },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_oc_99",
        part: { id: "prt_3", reason: "stop", tokens: { input: 100, output: 50, total: 150 } },
      }),
    ].join("\n");

    const parsed = adapter.parseFinalOutput({
      stdout,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(parsed.sessionId).toBe("ses_oc_99");
    expect(parsed.tokensUsed).toBe(150);
    expect(parsed.result?.summary).toBe("OC_OK");
    expect(parsed.error).toBeUndefined();

    const errParsed = adapter.parseFinalOutput({
      stdout: JSON.stringify({
        type: "error",
        sessionID: "ses_oc_err",
        error: { data: { message: "Free usage limit reached" } },
      }),
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(errParsed.error).toBe("Free usage limit reached");
  });

  it("classifies OpenCode healthcheck for credentials, env keys, custom providers, and 0 credentials", async () => {
    const authed = new OpenCodeAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "1.1.31\n" },
        { exitCode: 0, stdout: "Credentials ~/.local/share/opencode/auth.json\n2 credentials\n" },
      ])
    );
    const authedRes = await authed.healthcheck({ ...profile, env: {} });
    expect(authedRes).toMatchObject({
      status: "ready",
      available: true,
      version: "1.1.31",
    });

    const envKeyAdapter = new OpenCodeAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "1.1.31\n" },
        { exitCode: 0, stdout: "0 credentials\n" },
      ])
    );
    const envRes = await envKeyAdapter.healthcheck({
      ...profile,
      env: { OPENAI_API_KEY: "sk-test-123" },
    });
    expect(envRes.status).toBe("ready");
    expect(envRes.message).toContain("OPENAI_API_KEY");

    const customProviderAdapter = new OpenCodeAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "1.1.31\n" },
        { exitCode: 0, stdout: "0 credentials\n" },
        { exitCode: 0, stdout: "opencode/big-pickle\nollama/qwen3-coder\n" },
      ])
    );
    const customRes = await customProviderAdapter.healthcheck({ ...profile, env: {} });
    expect(customRes.status).toBe("ready");
    expect(customRes.message).toContain("ollama");

    const prevKeys = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      GROQ_API_KEY: process.env.GROQ_API_KEY,
      XAI_API_KEY: process.env.XAI_API_KEY,
      MISTRAL_API_KEY: process.env.MISTRAL_API_KEY,
      AZURE_OPENAI_API_KEY: process.env.AZURE_OPENAI_API_KEY,
      AWS_BEARER_TOKEN_BEDROCK: process.env.AWS_BEARER_TOKEN_BEDROCK,
    };
    const clearedEnv: Record<string, string> = {};
    for (const k of Object.keys(prevKeys)) {
      clearedEnv[k] = "";
    }
    const unauth = new OpenCodeAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "1.1.31\n" },
        { exitCode: 0, stdout: "0 credentials\n" },
        { exitCode: 0, stdout: "opencode/big-pickle\nopencode/deepseek-v4.1-flash-free\n" },
      ])
    );
    const unauthRes = await unauth.healthcheck({ ...profile, env: clearedEnv });
    expect(unauthRes.status).toBe("needs_auth");
    expect(unauthRes.available).toBe(false);

    // OpenCode v2 negative/empty/header-only outputs must fall through to models/needs_auth (never falsely ready).
    for (const negativeAuthStdout of [
      "No authenticated integrations\n",
      "No credentials found\n",
      "No credentials configured\n",
      "No integrations found\n",
      "No integrations configured\n",
      "0 integrations\n",
      "Credentials ~/.local/share/opencode/auth.json\n──────────\n",
      "Authenticated integrations:\nProvider   Method\n─────────  ──────\n",
    ]) {
      const negAdapter = new OpenCodeAdapter(
        makeFakeSpawn([
          { exitCode: 0, stdout: "opencode v2.7.0\n" },
          { exitCode: 0, stdout: negativeAuthStdout },
          { exitCode: 0, stdout: "opencode/big-pickle\n" },
        ])
      );
      const negRes = await negAdapter.healthcheck({ ...profile, env: clearedEnv });
      expect(negRes.status, `stdout=${JSON.stringify(negativeAuthStdout)}`).toBe("needs_auth");
      expect(negRes.available, `stdout=${JSON.stringify(negativeAuthStdout)}`).toBe(false);
    }

    const v2Authed = new OpenCodeAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "opencode v2.7.0\n" },
        { exitCode: 0, stdout: "Authenticated integrations:\n  anthropic  API key\n" },
      ])
    );
    const v2AuthedRes = await v2Authed.healthcheck({ ...profile, env: clearedEnv });
    expect(v2AuthedRes).toMatchObject({
      status: "ready",
      available: true,
      version: "opencode v2.7.0",
    });
  });

  it("supports OpenCode v1 (--variant) and v2 (--auto, --standalone, #variant, inheritSandbox) via probed CLI help", async () => {
    const dir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "marshai-opencode-v1v2-"))
    );
    try {
      const v1Bin = path.join(dir, "opencode-v1");
      fs.writeFileSync(
        v1Bin,
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "run" && args.includes("--help")) {
  console.log("opencode run --format json --agent build --model provider/model --variant high");
}
`,
        { mode: 0o755 }
      );
      const v1Spec = adapter.buildRunSpec(
        { cwd: dir, prompt: "Run v1", effort: "high", useOutputSchema: false },
        {
          adapter: "opencode",
          enabled: true,
          command: v1Bin,
          model: "openai/gpt-5",
          sandbox: "workspace-write",
          extraArgs: ["--variant", "low", "--share"],
        },
        paths
      );
      expect(v1Spec.args).toEqual([
        "run",
        "--format",
        "json",
        "--agent",
        "build",
        "-m",
        "openai/gpt-5",
        "--share",
        "--variant",
        "high",
        "--",
        "Run v1",
      ]);

      const v2Bin = path.join(dir, "opencode-v2");
      const probeLog = path.join(dir, "models-probe.log");
      fs.writeFileSync(
        v2Bin,
        `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("opencode v2.7.0");
else if (args[0] === "run" && args.includes("--help")) {
  console.log("opencode run --format json --agent build --model provider/model#variant --auto --standalone");
} else if (args[0] === "models" && args.includes("--help")) {
  console.log("opencode models --standalone");
} else if (args[0] === "auth" && args[1] === "list") {
  console.log("No authenticated integrations");
} else if (args[0] === "models") {
  fs.writeFileSync(${JSON.stringify(probeLog)}, JSON.stringify(args));
  console.log("ollama/qwen3-coder");
}
`,
        { mode: 0o755 }
      );

      const v2InheritSpec = adapter.buildResumeSpec(
        { cwd: dir, sessionId: "ses_2", prompt: "Resume v2", useOutputSchema: false },
        { adapter: "opencode", enabled: true, command: v2Bin, model: "openai/gpt-5" },
        paths
      );
      expect(v2InheritSpec.args).not.toContain("--agent");
      expect(v2InheritSpec.args).not.toContain("--auto");
      expect(v2InheritSpec.args).toEqual([
        "run",
        "--format",
        "json",
        "-s",
        "ses_2",
        "-m",
        "openai/gpt-5",
        "--",
        "Resume v2",
      ]);

      const v2IsolatedProfile: ExecutorProfileConfig = {
        adapter: "opencode",
        enabled: true,
        command: v2Bin,
        model: "openai/gpt-5",
        sandbox: "workspace-write",
        trustProfile: "isolated-app",
        profileDir: path.join(dir, "iso"),
      };
      const prevHome = process.env.MARSHAI_HOME;
      process.env.MARSHAI_HOME = dir;
      try {
        const v2IsoSpec = adapter.buildRunSpec(
          { cwd: dir, prompt: "Iso v2", effort: "high", useOutputSchema: false },
          v2IsolatedProfile,
          paths
        );
        expect(v2IsoSpec.args).toContain("--auto");
        expect(v2IsoSpec.args).toContain("--standalone");
        expect(v2IsoSpec.args).toContain("openai/gpt-5#high");
      } finally {
        if (prevHome === undefined) delete process.env.MARSHAI_HOME;
        else process.env.MARSHAI_HOME = prevHome;
      }

      const clearedEnv: Record<string, string> = {
        OPENAI_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        GEMINI_API_KEY: "",
        GOOGLE_GENERATIVE_AI_API_KEY: "",
        OPENROUTER_API_KEY: "",
        OPENCODE_API_KEY: "",
        DEEPSEEK_API_KEY: "",
        GROQ_API_KEY: "",
        XAI_API_KEY: "",
        MISTRAL_API_KEY: "",
        AZURE_OPENAI_API_KEY: "",
        AWS_BEARER_TOKEN_BEDROCK: "",
      };
      const v2Health = await adapter.healthcheck({
        adapter: "opencode",
        enabled: true,
        command: v2Bin,
        env: clearedEnv,
      });
      expect(v2Health.status).toBe("ready");
      expect(v2Health.message).toContain("ollama");
      expect(JSON.parse(fs.readFileSync(probeLog, "utf8"))).toEqual(["models", "--standalone"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
