import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import { CursorAdapter } from "../src/adapters/cursor.js";
import type { ExecutorProfileConfig, SpawnFn, TaskPaths } from "../src/types.js";

const profile: ExecutorProfileConfig = {
  adapter: "cursor",
  enabled: true,
  command: "cursor-agent",
  model: "gpt-5",
  sandbox: "workspace-write",
  useOutputSchema: true,
  // Keep unit spec assertions deterministic regardless of host-installed cursor-agent/grok CLI versions.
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

describe("CursorAdapter", () => {
  const adapter = new CursorAdapter();

  it("maps read-only, workspace-write, and danger-full-access modes and builds resume/review specs", () => {
    const rwSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Fix bug" },
      profile,
      paths
    );
    expect(rwSpec.command).toBe("cursor-agent");
    expect(rwSpec.args.slice(0, 12)).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--trust",
      "--workspace",
      "/repo",
      "--sandbox",
      "enabled",
      "--force",
      "--model",
      "gpt-5",
      "--",
    ]);
    expect(rwSpec.args.filter((a) => a === "--trust")).toHaveLength(1);
    expect(rwSpec.args.filter((a) => a === "--force" || a === "-f")).toEqual(["--force"]);
    expect(rwSpec.args.at(-1)).toContain("Fix bug");
    expect(rwSpec.args.at(-1)).toContain("[MarshAI Output Format:");

    const roSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Inspect", sandbox: "read-only", useOutputSchema: false },
      profile,
      paths
    );
    expect(roSpec.args).toContain("--mode");
    expect(roSpec.args).toContain("plan");
    expect(roSpec.args).not.toContain("-f");
    expect(roSpec.args).not.toContain("--force");
    expect(roSpec.args.filter((a) => a === "--trust")).toHaveLength(1);

    const fullSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Run", sandbox: "danger-full-access", useOutputSchema: false },
      profile,
      paths
    );
    expect(fullSpec.args[fullSpec.args.indexOf("--sandbox") + 1]).toBe("disabled");
    expect(fullSpec.args.filter((a) => a === "--force" || a === "-f")).toEqual(["--force"]);

    const resumeSpec = adapter.buildResumeSpec(
      {
        cwd: "/repo",
        sessionId: "e7012a18-f795-4da2-973e-fa380290c445",
        prompt: "Continue",
        useOutputSchema: false,
      },
      profile,
      paths
    );
    expect(resumeSpec.args).toContain("--resume");
    expect(resumeSpec.args).toContain("e7012a18-f795-4da2-973e-fa380290c445");
    expect(resumeSpec.args.at(-1)).toBe("Continue");

    const reviewSpec = adapter.buildReviewSpec(
      { cwd: "/repo", commit: "deadbeef" },
      profile,
      paths
    );
    expect(reviewSpec.args).toContain("--mode");
    expect(reviewSpec.args).toContain("plan");
    expect(reviewSpec.args.at(-1)).toContain('commit "deadbeef"');
  });

  it("rejects unsupported ephemeral execution", () => {
    expect(() =>
      adapter.buildRunSpec({ cwd: "/repo", prompt: "Hi", ephemeral: true }, profile, paths)
    ).toThrow(/does not support "ephemeral: true"/);
  });

  it("parses stream-json NDJSON and single-object JSON envelopes", () => {
    const ev = adapter.parseStdoutLine(
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "cur_ses_1",
      })
    );
    expect(ev.sessionId).toBe("cur_ses_1");

    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "cur_ses_2" }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Working on fix..." }] },
      }),
      JSON.stringify({
        type: "result",
        session_id: "cur_ses_2",
        is_error: false,
        result: JSON.stringify({
          status: "completed",
          summary: "CURSOR_OK",
          changed_files: ["src/a.ts"],
          commands_run: [],
          blockers: [],
          next_steps: [],
        }),
        usage: { input_tokens: 400, output_tokens: 100 },
      }),
    ].join("\n");

    const parsed = adapter.parseFinalOutput({
      stdout: stream,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(parsed.sessionId).toBe("cur_ses_2");
    expect(parsed.tokensUsed).toBe(500);
    expect(parsed.result?.summary).toBe("CURSOR_OK");
    expect(parsed.error).toBeUndefined();

    const singleErr = adapter.parseFinalOutput({
      stdout: JSON.stringify({ type: "error", message: "Cursor auth expired" }),
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(singleErr.error).toBe("Cursor auth expired");
    expect(singleErr.rawLastMessage).toBeUndefined();
  });

  it("classifies Cursor healthcheck for CURSOR_API_KEY, GROK_BUILD_API_KEY, explicit auth rejection, logged-in, and Not logged in", async () => {
    const keyAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "2026.02.13-41ac335\n" },
        { exitCode: 1, stdout: "Not logged in\n" },
      ])
    );
    const keyRes = await keyAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "crs_live_123", GROK_BUILD_API_KEY: "" },
    });
    expect(keyRes).toMatchObject({
      status: "ready",
      available: true,
      version: "2026.02.13-41ac335",
      message: "Authenticated (CURSOR_API_KEY)",
    });

    const grokKeyAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "2026.12.29-c9d2c23\n" },
        { exitCode: 1, stdout: "Not logged in\n" },
      ])
    );
    const grokKeyRes = await grokKeyAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "gb_live_456" },
    });
    expect(grokKeyRes).toMatchObject({
      status: "ready",
      available: true,
      version: "2026.12.29-c9d2c23",
      message: "Authenticated (GROK_BUILD_API_KEY)",
    });

    // Fail-closed: an explicit auth rejection stays needs_auth even when an API key env var is set.
    const rejectedKeyAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "2026.12.29-c9d2c23\n" },
        { exitCode: 1, stderr: "Error: HTTP 401 Invalid API key\n" },
      ])
    );
    const rejectedRes = await rejectedKeyAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "bad-key", GROK_BUILD_API_KEY: "bad-grok-key" },
    });
    expect(rejectedRes.status).toBe("needs_auth");
    expect(rejectedRes.available).toBe(false);

    const loggedOutAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "2026.02.13-41ac335\n" },
        {
          exitCode: 1,
          stdout: "\x1b[2K\x1b[G\n Starting login process...\n\n\x1b[2K\x1b[1A\x1b[2K\x1b[G Not logged in\n",
        },
      ])
    );
    const loggedOut = await loggedOutAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "" },
    });
    expect(loggedOut.status).toBe("needs_auth");
    expect(loggedOut.available).toBe(false);
    expect(loggedOut.message).toContain("Not logged in");
    expect(loggedOut.message).toContain("agent login");
    expect(loggedOut.message).toContain("GROK_BUILD_API_KEY");
    expect(loggedOut.message).not.toContain("\x1b");

    const loggedInAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "2026.02.13-41ac335\n" },
        { exitCode: 0, stdout: "Logged in as dev@example.com\n" },
      ])
    );
    const loggedIn = await loggedInAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "" },
    });
    expect(loggedIn.status).toBe("ready");
    expect(loggedIn.message).toContain("dev@example.com");
  });

  it("falls back from cursor-agent to agent when only agent is on PATH without overriding explicit custom commands", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-cursor-agent-fallback-"));
    try {
      const agentBin = path.join(dir, "agent");
      fs.writeFileSync(
        agentBin,
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--version")) console.log("2026.12.29-grok");
else if (args.includes("--help")) console.log("Usage: agent --output-format --sandbox --workspace --force --trust");
else if (args[0] === "status") console.log("Logged in as grok@example.com");
`,
        { mode: 0o755 }
      );
      const onlyAgentEnv = { PATH: dir, CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "" };

      const resolvedSpec = adapter.buildRunSpec(
        { cwd: dir, prompt: "Fix bug", useOutputSchema: false },
        { ...profile, command: "cursor-agent", env: onlyAgentEnv },
        paths
      );
      expect(resolvedSpec.command).toBe("agent");
      expect(resolvedSpec.args.filter((a) => a === "--trust")).toHaveLength(1);
      expect(resolvedSpec.args.filter((a) => a === "--force" || a === "-f")).toEqual(["--force"]);

      const health = await adapter.healthcheck({
        ...profile,
        command: "cursor-agent",
        env: onlyAgentEnv,
      });
      expect(health).toMatchObject({
        status: "ready",
        available: true,
        version: "2026.12.29-grok",
      });

      const customWrapperSpec = adapter.buildRunSpec(
        { cwd: dir, prompt: "Fix bug", useOutputSchema: false },
        { ...profile, command: "/custom/cursor-wrapper", env: onlyAgentEnv },
        paths
      );
      expect(customWrapperSpec.command).toBe("/custom/cursor-wrapper");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
