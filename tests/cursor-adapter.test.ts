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

  it("classifies Cursor healthcheck for CURSOR_API_KEY, GROK_BUILD_API_KEY, XAI_API_KEY, explicit auth rejection, logged-in, and Not logged in", async () => {
    const keyAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "2026.02.13-41ac335\n" },
        { exitCode: 1, stdout: "Not logged in\n" },
      ])
    );
    const keyRes = await keyAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "crs_live_123", GROK_BUILD_API_KEY: "", XAI_API_KEY: "" },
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
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "gb_live_456", XAI_API_KEY: "" },
    });
    expect(grokKeyRes).toMatchObject({
      status: "ready",
      available: true,
      version: "2026.12.29-c9d2c23",
      message: "Authenticated (GROK_BUILD_API_KEY)",
    });

    const xaiKeyAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "grok 2.0.31 [unified]\n" },
        { exitCode: 1, stdout: "Not logged in\n" },
      ])
    );
    const xaiKeyRes = await xaiKeyAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "", XAI_API_KEY: "xai_live_789" },
    });
    expect(xaiKeyRes).toMatchObject({
      status: "ready",
      available: true,
      version: "grok 2.0.31 [unified]",
      message: "Authenticated (XAI_API_KEY)",
    });

    // Fail-closed: an explicit auth rejection stays needs_auth even when any API key env var is set.
    const rejectedKeyAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "2026.12.29-c9d2c23\n" },
        { exitCode: 1, stderr: "Error: HTTP 401 Invalid API key\n" },
      ])
    );
    const rejectedRes = await rejectedKeyAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "bad-key", GROK_BUILD_API_KEY: "bad-grok-key", XAI_API_KEY: "bad-xai-key" },
    });
    expect(rejectedRes.status).toBe("needs_auth");
    expect(rejectedRes.available).toBe(false);

    const rejectedXaiAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "grok 2.0.31 [unified]\n" },
        { exitCode: 1, stderr: "Error: 401 Unauthorized - API key rejected\n" },
      ])
    );
    const rejectedXaiRes = await rejectedXaiAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "", XAI_API_KEY: "xai_invalid" },
    });
    expect(rejectedXaiRes.status).toBe("needs_auth");
    expect(rejectedXaiRes.available).toBe(false);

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
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "", XAI_API_KEY: "" },
    });
    expect(loggedOut.status).toBe("needs_auth");
    expect(loggedOut.available).toBe(false);
    expect(loggedOut.message).toContain("Not logged in");
    expect(loggedOut.message).toContain("agent login");
    expect(loggedOut.message).toContain("grok login");
    expect(loggedOut.message).toContain("GROK_BUILD_API_KEY");
    expect(loggedOut.message).toContain("XAI_API_KEY");
    expect(loggedOut.message).not.toContain("\x1b");

    const loggedInAdapter = new CursorAdapter(
      makeFakeSpawn([
        { exitCode: 0, stdout: "2026.02.13-41ac335\n" },
        { exitCode: 0, stdout: "Logged in as dev@example.com\n" },
      ])
    );
    const loggedIn = await loggedInAdapter.healthcheck({
      ...profile,
      env: { CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "", XAI_API_KEY: "" },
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
      const onlyAgentEnv = { PATH: dir, CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "", XAI_API_KEY: "" };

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

  it("supports legacy cursor-agent and unified grok 2.0 CLI flags, grok binary alias, effort overrides, and fail-closed auto probing", async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-cursor-legacy-"));
    const grokDir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-grok-unified-"));
    const noAutoDir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-grok-noauto-"));
    try {
      const legacyBin = path.join(legacyDir, "cursor-agent");
      fs.writeFileSync(
        legacyBin,
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("Usage: cursor-agent --output-format <fmt> --workspace <dir> --mode <mode> --sandbox <mode> --force --trust");
}
`,
        { mode: 0o755 }
      );
      const legacyProfile: ExecutorProfileConfig = {
        ...profile,
        command: "cursor-agent",
        env: { PATH: legacyDir },
      };
      const legacyRw = adapter.buildRunSpec(
        { cwd: legacyDir, prompt: "Patch", useOutputSchema: false },
        legacyProfile,
        paths
      );
      expect(legacyRw.command).toBe("cursor-agent");
      expect(legacyRw.args).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--trust",
        "--workspace",
        legacyDir,
        "--sandbox",
        "enabled",
        "--force",
        "--model",
        "gpt-5",
        "--",
        "Patch",
      ]);

      const legacyRo = adapter.buildRunSpec(
        { cwd: legacyDir, prompt: "Audit", sandbox: "read-only", useOutputSchema: false },
        {
          ...legacyProfile,
          extraArgs: [
            "--mode",
            "agent",
            "--mode=agent",
            "--sandbox",
            "disabled",
            "--sandbox=disabled",
            "--permission-mode",
            "bypassPermissions",
            "--force",
            "--always-approve",
            "--debug",
          ],
        },
        paths
      );
      expect(legacyRo.args).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--trust",
        "--workspace",
        legacyDir,
        "--mode",
        "plan",
        "--sandbox",
        "enabled",
        "--model",
        "gpt-5",
        "--debug",
        "--",
        "Audit",
      ]);

      const grokBin = path.join(grokDir, "grok");
      fs.writeFileSync(
        grokBin,
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("grok 2.0.31 [unified]");
} else if (args.includes("--help")) {
  console.log(\`Grok Build TUI
Options:
      --always-approve
      --cwd <CWD>
      --include-partial-messages
      --json-schema <SCHEMA>
  -m, --model <MODEL>
      --output-format <OUTPUT_FORMAT> [possible values: plain, json, stream-json]
  -p, --single [<PROMPT>]
      --permission-mode <MODE> [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]
  -r, --resume [<SESSION_ID_OR_TITLE>]
      --reasoning-effort <EFFORT> [aliases: --effort]
      --sandbox <PROFILE>
\`);
} else if (args[0] === "status") {
  console.log("Logged in as grok-user@example.com");
}
`,
        { mode: 0o755 }
      );

      const onlyGrokEnv = { PATH: grokDir, CURSOR_API_KEY: "", GROK_BUILD_API_KEY: "", XAI_API_KEY: "" };
      const grokProfile: ExecutorProfileConfig = {
        ...profile,
        command: "cursor-agent",
        model: "grok-4.7",
        env: onlyGrokEnv,
      };

      const grokRw = adapter.buildRunSpec(
        { cwd: grokDir, prompt: "Implement feature", effort: "high" },
        {
          ...grokProfile,
          extraArgs: ["--effort", "low", "--reasoning-effort=medium", "--debug", "--", "--effort=literal"],
        },
        paths
      );
      expect(grokRw.command).toBe("grok");
      expect(grokRw.args.slice(0, -1)).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--cwd",
        grokDir,
        "--permission-mode",
        "auto",
        "--sandbox",
        "enabled",
        "--include-partial-messages",
        "--model",
        "grok-4.7",
        "--debug",
        "--reasoning-effort",
        "high",
        "--",
        "--effort=literal",
      ]);
      expect(grokRw.args).not.toContain("--json-schema");
      expect(grokRw.args).not.toContain("--trust");
      expect(grokRw.args).not.toContain("--force");
      expect(grokRw.args).not.toContain("--workspace");
      expect(grokRw.args).not.toContain("--mode");
      expect(grokRw.args.at(-1)).toContain("Implement feature");
      expect(grokRw.args.at(-1)).toContain("[MarshAI Output Format:");

      const grokRo = adapter.buildRunSpec(
        { cwd: grokDir, prompt: "Inspect", sandbox: "read-only", useOutputSchema: false },
        {
          ...grokProfile,
          extraArgs: [
            "--permission-mode=bypassPermissions",
            "--permission-mode",
            "bypassPermissions",
            "--sandbox",
            "disabled",
            "--sandbox=disabled",
            "--mode",
            "agent",
            "--always-approve",
            "--force",
            "-f",
            "--yolo",
            "--debug",
          ],
        },
        paths
      );
      expect(grokRo.args).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--cwd",
        grokDir,
        "--permission-mode",
        "plan",
        "--sandbox",
        "enabled",
        "--include-partial-messages",
        "--model",
        "grok-4.7",
        "--debug",
        "--",
        "Inspect",
      ]);

      // Read-only stripping preserves literal flags positioned after `--`.
      const grokRoTail = adapter.buildRunSpec(
        { cwd: grokDir, prompt: "Inspect", sandbox: "read-only", effort: "low", useOutputSchema: false },
        {
          ...grokProfile,
          extraArgs: ["--permission-mode", "bypassPermissions", "--sandbox=disabled", "--", "--sandbox=disabled"],
        },
        paths
      );
      expect(grokRoTail.args).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--cwd",
        grokDir,
        "--permission-mode",
        "plan",
        "--sandbox",
        "enabled",
        "--include-partial-messages",
        "--model",
        "grok-4.7",
        "--reasoning-effort",
        "low",
        "--",
        "--sandbox=disabled",
        "Inspect",
      ]);

      const grokDanger = adapter.buildRunSpec(
        { cwd: grokDir, prompt: "Deploy", sandbox: "danger-full-access", useOutputSchema: false },
        grokProfile,
        paths
      );
      expect(grokDanger.args).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--cwd",
        grokDir,
        "--permission-mode",
        "bypassPermissions",
        "--sandbox",
        "disabled",
        "--include-partial-messages",
        "--model",
        "grok-4.7",
        "--",
        "Deploy",
      ]);

      const grokResume = adapter.buildResumeSpec(
        {
          cwd: grokDir,
          sessionId: "grok-ses-99",
          prompt: "Continue",
          sandbox: "read-only",
          effort: "low",
          useOutputSchema: false,
        },
        grokProfile,
        paths
      );
      expect(grokResume.args).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--cwd",
        grokDir,
        "--resume",
        "grok-ses-99",
        "--permission-mode",
        "plan",
        "--sandbox",
        "enabled",
        "--include-partial-messages",
        "--model",
        "grok-4.7",
        "--reasoning-effort",
        "low",
        "--",
        "Continue",
      ]);

      const grokHealth = await adapter.healthcheck(grokProfile);
      expect(grokHealth).toMatchObject({
        status: "ready",
        available: true,
        version: "grok 2.0.31 [unified]",
      });

      const noAutoBin = path.join(noAutoDir, "grok");
      fs.writeFileSync(
        noAutoBin,
        `#!${process.execPath}
if (process.argv.includes("--help")) {
  console.log(\`Options:
  --output-format <fmt>
  --cwd <dir>
  --permission-mode <m>
      Permission mode [possible values: default, acceptEdits, bypassPermissions, plan]
  --sandbox <p>
\`);
}
`,
        { mode: 0o755 }
      );
      const noAutoProfile: ExecutorProfileConfig = {
        ...profile,
        command: "grok",
        env: { PATH: noAutoDir },
      };
      expect(() =>
        adapter.buildRunSpec({ cwd: noAutoDir, prompt: "Edit", sandbox: "workspace-write" }, noAutoProfile, paths)
      ).toThrow(/does not support --permission-mode auto/i);

      const noAutoRo = adapter.buildRunSpec(
        { cwd: noAutoDir, prompt: "Read", sandbox: "read-only", useOutputSchema: false },
        noAutoProfile,
        paths
      );
      expect(noAutoRo.args[noAutoRo.args.indexOf("--permission-mode") + 1]).toBe("plan");
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
      fs.rmSync(grokDir, { recursive: true, force: true });
      fs.rmSync(noAutoDir, { recursive: true, force: true });
    }
  });

  it("ignores grok 2.0 thinking frames and reconciles incremental assistant deltas, assembled assistant records, results, and camelCase usage without duplication or truncation", () => {
    // 1. Full unified stream: thinking + incremental assistant deltas (timestamp_ms) + assembled assistant + result
    const fullStream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "grok-stream-1" }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "count" }] }, session_id: "grok-stream-1" }),
      JSON.stringify({ type: "thinking", subtype: "delta", text: "secret chain of thought", session_id: "grok-stream-1", timestamp_ms: 1 }),
      JSON.stringify({ type: "thinking", subtype: "completed", session_id: "grok-stream-1", timestamp_ms: 2 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "1 " }] }, session_id: "grok-stream-1", timestamp_ms: 3 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "2" }] }, session_id: "grok-stream-1", timestamp_ms: 4 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "1 2" }] }, session_id: "grok-stream-1" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "1 2",
        session_id: "grok-stream-1",
        usage: { inputTokens: 100, outputTokens: 12, cacheReadTokens: 40, cacheWriteTokens: 0, reasoningTokens: 8 },
      }),
    ].join("\n");

    const fullParsed = adapter.parseFinalOutput({
      stdout: fullStream,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(fullParsed.sessionId).toBe("grok-stream-1");
    expect(fullParsed.rawLastMessage).toBe("1 2");
    expect(fullParsed.rawLastMessage).not.toContain("secret chain of thought");
    expect(fullParsed.tokensUsed).toBe(152);
    expect(fullParsed.error).toBeUndefined();

    // 2. Assembled assistant without terminal result: uses assembled text without duplicating deltas.
    const assembledOnly = [
      JSON.stringify({ type: "thinking", subtype: "delta", text: "private thought", timestamp_ms: 1 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Hello " }] }, timestamp_ms: 2 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "world" }] }, timestamp_ms: 3 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Hello world" }] } }),
    ].join("\n");
    const assembledParsed = adapter.parseFinalOutput({
      stdout: assembledOnly,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(assembledParsed.rawLastMessage).toBe("Hello world");
    expect(assembledParsed.error).toBeUndefined();

    // 3. Only incremental assistant chunks emitted before exit: concatenates verbatim without losing spaces or truncating JSON.
    const deltasOnly = [
      JSON.stringify({ type: "thinking", subtype: "delta", text: "hidden reasoning", timestamp_ms: 1 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: '{"status":"completed","summary":"DELTA ' }] }, timestamp_ms: 2 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: 'OK","changed_files":[],"commands_run":[],"blockers":[],"next_steps":[]}' }] }, timestamp_ms: 3 }),
    ].join("\n");
    const deltasParsed = adapter.parseFinalOutput({
      stdout: deltasOnly,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(deltasParsed.result?.summary).toBe("DELTA OK");
    expect(deltasParsed.rawLastMessage).not.toContain("hidden reasoning");
    expect(deltasParsed.error).toBeUndefined();

    // 4. Multi-turn incremental deltas separated by tool_call do not glue Turn 1 onto Turn 2.
    const multiTurnDeltas = [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Checking..." }] }, timestamp_ms: 1 }),
      JSON.stringify({ type: "tool_call", subtype: "started", call_id: "c1", tool_call: { read: {} } }),
      JSON.stringify({ type: "tool_call", subtype: "completed", call_id: "c1", tool_call: { read: {} } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All " }] }, timestamp_ms: 5 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "clear." }] }, timestamp_ms: 6 }),
    ].join("\n");
    const multiParsed = adapter.parseFinalOutput({
      stdout: multiTurnDeltas,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(multiParsed.rawLastMessage).toBe("All clear.");

    // 5. Turn boundaries flush deltas on `user` frames and `assistant` `tool_use` blocks too.
    const userBoundaryDeltas = [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Turn 1 draft" }] }, timestamp_ms: 1 }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Turn 2 " }] }, timestamp_ms: 5 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "answer." }] }, timestamp_ms: 6 }),
    ].join("\n");
    expect(
      adapter.parseFinalOutput({ stdout: userBoundaryDeltas, stderr: "", outputPath: paths.outputPath }).rawLastMessage
    ).toBe("Turn 2 answer.");

    const toolUseBoundaryDeltas = [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Reading file..." }] }, timestamp_ms: 1 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_2", name: "read", input: {} }] } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Final " }] }, timestamp_ms: 8 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "reply." }] }, timestamp_ms: 9 }),
    ].join("\n");
    expect(
      adapter.parseFinalOutput({ stdout: toolUseBoundaryDeltas, stderr: "", outputPath: paths.outputPath }).rawLastMessage
    ).toBe("Final reply.");

    // 6. Truncated streams never concatenate head deltas across a gap with tail deltas, while keeping head sessionId and tail result/usage.
    const headChunk = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "grok-trunc-1" }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "HEAD_TORN " }] }, timestamp_ms: 1 }),
    ].join("\n");
    const tailChunk = [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "TAIL_" }] }, timestamp_ms: 98 }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ONLY" }] }, timestamp_ms: 99 }),
    ].join("\n");
    const truncParsed = adapter.parseFinalOutput({
      stdout: `${headChunk}\n${tailChunk}`,
      stdoutTail: tailChunk,
      stdoutTruncated: true,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(truncParsed.sessionId).toBe("grok-trunc-1");
    expect(truncParsed.rawLastMessage).toBe("TAIL_ONLY");

    // 7. Unknown future frame types cannot leak text, outrank assistant output, or overwrite a completed terminal result.
    const unknownFrameStream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "grok-unk-1" }),
      JSON.stringify({ type: "reasoning_summary", text: "INTERNAL_SUMMARY_DO_NOT_LEAK", result: "NOOP_RESULT", response: "NOOP_RESP" }),
    ].join("\n");
    const unknownOnly = adapter.parseFinalOutput({
      stdout: unknownFrameStream,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(unknownOnly.rawLastMessage).toBeUndefined();
    expect(unknownOnly.error).toBeUndefined();

    const unknownAfterAssistant = [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "REAL_ANSWER" }] } }),
      JSON.stringify({ type: "future_meta", result: "META_RESULT", response: "META_RESPONSE" }),
    ].join("\n");
    expect(
      adapter.parseFinalOutput({ stdout: unknownAfterAssistant, stderr: "", outputPath: paths.outputPath }).rawLastMessage
    ).toBe("REAL_ANSWER");

    const afterSuccessStream = [
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FINAL_OK", session_id: "grok-unk-2" }),
      JSON.stringify({ type: "future_telemetry", text: "TRACE_NOISE", result: "NOOP" }),
      JSON.stringify({ text: "TRAILING_UNTYPED_NOISE" }),
    ].join("\n");
    const afterSuccess = adapter.parseFinalOutput({
      stdout: afterSuccessStream,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(afterSuccess.rawLastMessage).toBe("FINAL_OK");

    // 8. Thinking-only JSON streams (single-line or pretty-printed) never leak thinking text,
    // while system/user frames paired with plain-text diagnostics still preserve the non-JSON diagnostic lines.
    const thinkingOnly = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "grok-think-only" }),
      JSON.stringify({ type: "thinking", subtype: "delta", text: "internal draft", timestamp_ms: 1, status: "failed" }),
      JSON.stringify({ type: "thinking", subtype: "delta", text: "multiline secret" }, null, 2),
    ].join("\n");
    const thinkingParsed = adapter.parseFinalOutput({
      stdout: thinkingOnly,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(thinkingParsed.sessionId).toBe("grok-think-only");
    expect(thinkingParsed.rawLastMessage).toBeUndefined();
    expect(thinkingParsed.error).toBeUndefined();

    const mixedDiagnostics = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "grok-diag-1" }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "run" }] } }),
      "fatal: upstream connection reset",
    ].join("\n");
    const mixedParsed = adapter.parseFinalOutput({
      stdout: mixedDiagnostics,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(mixedParsed.sessionId).toBe("grok-diag-1");
    expect(mixedParsed.rawLastMessage).toBe("fatal: upstream connection reset");

    // 9. Single-object --output-format json response ({ text, sessionId, usage }).
    const singleJsonParsed = adapter.parseFinalOutput({
      stdout: JSON.stringify({
        text: "JSON_DONE",
        stopReason: "end_turn",
        sessionId: "grok-json-1",
        usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 4 },
      }),
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(singleJsonParsed).toMatchObject({
      sessionId: "grok-json-1",
      rawLastMessage: "JSON_DONE",
      tokensUsed: 29,
    });
    expect(singleJsonParsed.error).toBeUndefined();
  });
});
