import { EventEmitter } from "node:events";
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
    expect(rwSpec.args.slice(0, 10)).toEqual([
      "run",
      "--format",
      "json",
      "--agent",
      "build",
      "-m",
      "openai/gpt-5",
      "--variant",
      "high",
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
      "-m",
      "openai/gpt-5",
      "--variant",
      "medium",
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
  });
});
