import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { isAuthFailureText, isTransientProbeError } from "../src/adapters/healthcheck.js";
import type { ExecutorProfileConfig, SpawnFn } from "../src/types.js";

interface ProbeStep {
  error?: Error;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
}

function makeFakeProbeSpawn(steps: ProbeStep[]): SpawnFn {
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
      if (step.stdout) {
        child.stdout.write(step.stdout);
      }
      if (step.stderr) {
        child.stderr.write(step.stderr);
      }
      child.stdout.end();
      child.stderr.end();
      child.emit("close", step.exitCode ?? 0);
    });

    return child as unknown as ChildProcess;
  };
}

describe("auth-aware healthcheck", () => {
  const codexProfile: ExecutorProfileConfig = {
    adapter: "codex",
    enabled: true,
    command: "codex",
  };
  const claudeProfile: ExecutorProfileConfig = {
    adapter: "claude",
    enabled: true,
    command: "claude",
  };
  const agyProfile: ExecutorProfileConfig = {
    adapter: "antigravity",
    enabled: true,
    command: "agy",
  };

  it("reports unavailable when binary fails to spawn", async () => {
    const adapter = new CodexAdapter(
      undefined,
      makeFakeProbeSpawn([{ error: new Error("spawn codex ENOENT") }])
    );
    const res = await adapter.healthcheck(codexProfile);
    expect(res.status).toBe("unavailable");
    expect(res.available).toBe(false);
    expect(res.message).toContain("ENOENT");
  });

  it("classifies Codex ready, needs_auth, and transient rate-limit states", async () => {
    const readyAdapter = new CodexAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "codex-cli 0.157.1\n" },
        { exitCode: 0, stdout: "Logged in using ChatGPT\n" },
      ])
    );
    const ready = await readyAdapter.healthcheck(codexProfile);
    expect(ready).toEqual({
      status: "ready",
      available: true,
      version: "codex-cli 0.157.1",
      message: "Logged in using ChatGPT",
    });

    const unauthAdapter = new CodexAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "codex-cli 0.157.1\n" },
        { exitCode: 1, stderr: "Not logged in\n" },
      ])
    );
    const needsAuth = await unauthAdapter.healthcheck(codexProfile);
    expect(needsAuth.status).toBe("needs_auth");
    expect(needsAuth.available).toBe(false);
    expect(needsAuth.version).toBe("codex-cli 0.157.1");

    const rateLimitAdapter = new CodexAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "codex-cli 0.157.1\n" },
        { exitCode: 1, stderr: "HTTP 429 rate limit exceeded\n" },
      ])
    );
    const rateLimited = await rateLimitAdapter.healthcheck(codexProfile);
    expect(rateLimited.status).toBe("ready");
    expect(rateLimited.available).toBe(true);
    expect(rateLimited.message).toContain("inconclusive");
  });

  it("classifies Claude auth status JSON accurately", async () => {
    const loggedOutAdapter = new ClaudeAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "2.1.326 (Claude Code)\n" },
        {
          exitCode: 1,
          stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }),
        },
      ])
    );
    const loggedOut = await loggedOutAdapter.healthcheck(claudeProfile);
    expect(loggedOut.status).toBe("needs_auth");
    expect(loggedOut.available).toBe(false);
    expect(loggedOut.version).toBe("2.1.326 (Claude Code)");

    const loggedInAdapter = new ClaudeAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "2.1.326 (Claude Code)\n" },
        {
          exitCode: 0,
          stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
        },
      ])
    );
    const loggedIn = await loggedInAdapter.healthcheck(claudeProfile);
    expect(loggedIn.status).toBe("ready");
    expect(loggedIn.available).toBe(true);
    expect(loggedIn.message).toContain("claude.ai");
  });

  it("classifies Antigravity ready, needs_auth, and offline transient states", async () => {
    const offlineAdapter = new AntigravityAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "1.5.25\n" },
        {
          exitCode: 1,
          stderr:
            "Error: retrieving quota summary: dial tcp: lookup daily-cloudcode-pa.googleapis.com: no such host\n",
        },
      ])
    );
    const offline = await offlineAdapter.healthcheck(agyProfile);
    expect(offline.status).toBe("ready");
    expect(offline.available).toBe(true);
    expect(offline.message).toContain("inconclusive");

    const unauthAdapter = new AntigravityAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "1.5.25\n" },
        { exitCode: 1, stderr: "Error: unauthenticated request (401)\n" },
      ])
    );
    const unauth = await unauthAdapter.healthcheck(agyProfile);
    expect(unauth.status).toBe("needs_auth");
    expect(unauth.available).toBe(false);

    const readyAdapter = new AntigravityAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "1.6.4\n" },
        {
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "",
            status: "SUCCESS",
            response:
              "Gemini Models\tWeekly Limit Remaining\t73%\t2027-01-01T05:12:35Z\nGemini Models\tFive Hour Limit Remaining\t54%\t2026-12-27T03:26:23Z\n",
            command: {
              name: "usage",
              data: { remaining_fraction: 0.7264401316642761, other_fraction: 0.429123 },
            },
          }),
        },
      ])
    );
    const ready = await readyAdapter.healthcheck(agyProfile);
    expect(ready.status).toBe("ready");
    expect(ready.available).toBe(true);
    expect(ready.version).toBe("1.6.4");
    expect(ready.message).toContain("Authenticated");
    expect(ready.message).toContain("73%");
    expect(ready.message).not.toContain("remaining_fraction");
  });

  it("does not misclassify 401/429 substrings inside floating-point numbers as HTTP errors", () => {
    expect(isAuthFailureText('{"remaining_fraction":0.7264401316642761}')).toBe(false);
    expect(isAuthFailureText("(401 tokens)")).toBe(false);
    expect(isAuthFailureText("HTTP 401 Unauthorized")).toBe(true);
    expect(isAuthFailureText('{"status":401}')).toBe(true);
    expect(isAuthFailureText("Error: unauthenticated request (401)")).toBe(true);
    expect(isTransientProbeError('{"fraction":0.429876}', false)).toBe(false);
    expect(isTransientProbeError('{"code":429}', false)).toBe(true);
    expect(isTransientProbeError("HTTP 429 Too Many Requests", false)).toBe(true);
  });

  it("classifies Antigravity exit-0 JSON with non-empty error field as needs_auth", async () => {
    const adapter = new AntigravityAdapter(
      undefined,
      makeFakeProbeSpawn([
        { exitCode: 0, stdout: "1.6.4\n" },
        { exitCode: 0, stdout: '{"error":"Unauthorized"}\n' },
      ])
    );
    const res = await adapter.healthcheck(agyProfile);
    expect(res.status).toBe("needs_auth");
    expect(res.available).toBe(false);
  });
});
