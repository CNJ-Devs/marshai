import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { customAdapter } from "exogent/adapters";
import { verifyCliOutput } from "exogent/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkCliVersion, runCliProbe } from "../src/adapters/healthcheck.js";
import {
  extractOpenCodeTokens,
  extractThreadFields,
  extractTokensUsed,
  jsonRecords,
  parseJsonEnvelopeOutput,
} from "../src/adapters/parse.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Exogent output compatibility", () => {
  it("preserves task failures as verdicts, including Unicode-padded and nested envelopes", () => {
    const result = {
      status: "failed", summary: "blocked by test", changed_files: [],
      commands_run: [], blockers: [], next_steps: [],
    };
    const text = JSON.stringify(result);
    expect(verifyCliOutput({ exitCode: 0, envelope: result }).ok).toBe(false);
    const direct = parseJsonEnvelopeOutput("\uFEFF" + text + "\u00A0");
    expect(direct.result).toEqual(result);
    expect(direct.error).toBeUndefined();
    const nested = JSON.stringify({ result: text, conversation_id: "agy", session_id: "other" });
    expect(parseJsonEnvelopeOutput("banner\r\n{}\r\n" + nested + "\r\n{truncated"))
      .toMatchObject({ result, rawLastMessage: text, sessionId: "agy", error: undefined });
    expect(parseJsonEnvelopeOutput(JSON.stringify({ is_error: true, structured_output: result, error: "failure" })))
      .toMatchObject({ result, error: "failure" });
  });

  it("ignores non-objects and truncated JSONL records without absorbing the next row", () => {
    expect([...jsonRecords(["banner", "{", "null", "[]", '{"type":"error"}', '\uFEFF{"ok":true}\u00A0'])])
      .toEqual([{ type: "error" }, { ok: true }]);
  });

  it("keeps the thread, worktree and cache accounting rules for each dialect", () => {
    const record = {
      thread_id: "codex", session_id: "custom", thread: { id: "thread", worktree_path: "/tree" },
      usage: { input_tokens: 2, output_tokens: 3, cache_creation_input_tokens: 5, cache_read_input_tokens: 7 },
    };
    expect(extractThreadFields(record, "codex"))
      .toEqual({ sessionId: "codex", worktreePath: "/tree", tokensUsed: 5 });
    expect(extractThreadFields(record, "custom"))
      .toEqual({ sessionId: "custom", worktreePath: "/tree", tokensUsed: 17 });
    expect(extractTokensUsed({ ...record.usage, total_tokens: 0 })).toBe(0);
    expect(extractTokensUsed({ cached_input_tokens: 50, input_tokens: "10" })).toBeUndefined();
  });

  it("honors OpenCode native totals, cache writes and older untyped token rows", () => {
    const tokens = { input: 1, output: 2, reasoning: 4, cache: { read: 8, write: 16 } };
    expect(extractOpenCodeTokens({ type: "step_finish", part: { tokens }, tokens: { total: 100 } })).toBe(31);
    expect(extractOpenCodeTokens({ tokens: { ...tokens, total: 20 } })).toBe(20);
    expect(extractOpenCodeTokens({ tokens: { total: 0, input: 0 }, usage: { total_tokens: 40 } })).toBe(0);
    expect(extractOpenCodeTokens({ part: { tokens: {} }, usage: { total_tokens: 40 } })).toBe(40);
  });
});

describe("Exogent health probes", () => {
  it("keeps the first version line when a long custom banner exceeds the observation tail", async () => {
    const probe = vi.spyOn(customAdapter, "checkHealth");
    const args = ["-e", 'process.stdout.write("\\x1b[32m" + process.env.BANNER + "\\x1b[0m\\n" + "x".repeat(70000))'];
    const health = await checkCliVersion({
      adapter: "custom", command: process.execPath, enabled: true, env: { BANNER: "example 1.2.3 (local)" },
    }, args);
    expect(health).toEqual({ status: "ready", available: true, version: "example 1.2.3 (local)" });
    expect(probe).toHaveBeenCalledOnce();
    expect(probe.mock.calls[0]?.[1]?.onProbe).toBeTypeOf("function");
  });

  it("keeps replacement environments, exit codes and separate diagnostic streams", async () => {
    vi.stubEnv("MARSHAI_PROBE_HOST_ONLY", "host");
    const code = [
      'process.stdout.write(process.env.MARSHAI_PROBE_HOST_ONLY || "clean")',
      'process.stderr.write("HTTP 429")',
      'process.exitCode = 11',
    ].join(";");
    expect(await runCliProbe(process.execPath, ["-e", code], {})).toEqual({
      exitCode: 11, timedOut: false, stdout: "clean", stderr: "HTTP 429",
    });
  });

  it("retains ENOENT in the spawn error separately from stderr", async () => {
    const missing = path.join(os.tmpdir(), "missing-" + randomUUID());
    expect(await runCliProbe(missing, ["--version"], {})).toEqual({
      exitCode: null, timedOut: false, stdout: "", stderr: "", spawnError: expect.stringContaining("ENOENT"),
    });
  });

  it("honors a nonstandard deadline for a real process", async () => {
    expect(await runCliProbe(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {}, 50))
      .toMatchObject({ timedOut: true, exitCode: null });
  });
});
