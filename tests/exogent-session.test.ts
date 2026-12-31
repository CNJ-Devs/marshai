import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { PermissionRequestHandler } from "exogent/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "../src/adapters/index.js";
import { getDefaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import { loadTask } from "../src/store.js";
import { removeTempDir } from "./runner-lifecycle-fixture.js";

const result = {
  status: "completed", summary: "mock ACP result", changed_files: [], commands_run: [], blockers: [], next_steps: [],
};

// A real stdio peer. Its permission request deliberately reuses a pending client RPC id.
const peer = String.raw`
const fs = require("node:fs");
const assert = require("node:assert/strict");
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const reply = (id, result) => send({ id, result });
const sessionId = "acp-test";
const update = (sessionUpdate, body) => send({
  method: "session/update", params: { sessionId, update: { sessionUpdate, ...body } },
});
const action = process.env.SCENARIO;
if (process.env.MARSHAI_TEST_DIRECT_ACP) assert.equal(process.argv.at(-1), "--read-only");
let promptId, loaded = false, model;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { jsonrpc, id, method, params, result } = JSON.parse(line);
  assert.equal(jsonrpc, "2.0");
  if (method === "initialize") {
    assert.equal(params.protocolVersion, 1);
    if (action !== "hang") reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  } else if (method === "session/new" || method === "session/load") {
    assert.equal(fs.realpathSync(params.cwd), process.cwd());
    assert.deepEqual(params.mcpServers, []);
    loaded = method === "session/load";
    if (loaded) assert.equal(params.sessionId, sessionId);
    reply(id, { sessionId });
  } else if (method === "session/set_model") {
    assert.equal(params.sessionId, sessionId);
    model = params.modelId;
    reply(id, {});
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId);
    assert.equal(process.env.MARSHAI_ROLE, "executor");
    assert.match(params.prompt[0].text, /MarshAI Executor Context/);
    assert.match(params.prompt[0].text, /MarshAI Output Format/);
    promptId = id;
    if (action === "review") {
      assert.match(params.prompt[0].text, /independent read-only code review/);
      assert.match(params.prompt[0].text, /Do NOT invoke Bash/);
      assert.equal(model, "review-model");
      update("agent_message_chunk", { content: { type: "text", text: "read-only" } });
      return reply(id, { stopReason: "end_turn" });
    }
    if (action === "malformed") {
      const text = JSON.stringify({ status: "invalid", summary: "bad", changed_files: [], commands_run: [] });
      update("agent_message_chunk", { content: { type: "text", text } });
      return reply(id, { stopReason: "end_turn" });
    }
    if (action === "crash") {
      process.stderr.write("diagnostic-only private context");
      process.exit(42);
    }
    if (action === "bad") return process.stdout.write("invalid frame\n");
    if (action === "auth") return send({id, error: {code: -32000, message: "private context"}});
    update("tool_call", { toolCallId: "tool-1", title: "Read file", status: "in_progress" });
    send({ method: "session/request_permission", id, params: {
      sessionId, toolCall: {title: "Read file", rawInput: {secret: "never log permission payload"}},
      options: [{kind: "allow_once", optionId: "once"}, {kind: "allow_always", optionId: "forever"}],
    }});
  } else if (method === "session/cancel") {
    assert.equal(params.sessionId, sessionId);
    assert.equal(id, undefined);
    fs.writeFileSync("cancelled", "native");
    if (action !== "ignore" && action !== "silent") reply(promptId, { stopReason: "cancelled" });
  } else if (result && id === promptId) {
    if (action === "wait" || action === "ignore" || action === "silent") return;
    const decision = result.outcome;
    if (action === "deny") {
      assert.deepEqual(decision, { outcome: "cancelled" });
      return reply(promptId, { stopReason: "refusal" });
    }
    assert.deepEqual(decision, { outcome: "selected", optionId: "once" });
    update("tool_call_update", { toolCallId: "tool-1", status: "completed" });
    const raw = JSON.stringify({ ...${JSON.stringify(result)}, ...(loaded && {summary: "loaded"}) });
    for (const text of [raw.slice(0, 9), raw.slice(9)]) update("agent_message_chunk", {content: {type: "text", text}});
    reply(promptId, { stopReason: "end_turn", usage: { input_tokens: 8, output_tokens: 5 } });
  } else throw new Error("unexpected method " + method);
});
`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(kind: "antigravity" | "custom", scenario: string, onPermissionRequest?: PermissionRequestHandler) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-exogent-"));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(home, "repo-")));
  const script = path.join(home, "mock-acp.cjs");
  fs.writeFileSync(script, peer);
  const configPath = path.join(home, "config.json");
  const extraArgs = kind === "custom" ? [script, "--exact-arg"] : undefined;
  saveConfig({
    ...getDefaultConfig(), defaultExecutor: "peer",
    executors: { peer: { adapter: "acp", enabled: true, command: kind === "custom" ? process.execPath : "agy",
      extraArgs, sandbox: "read-only", env: { SCENARIO: scenario } } },
  }, configPath);
  const launches: string[][] = [];
  const runner = new TaskRunner({ marshaiHome: home, configPath, sessionHooks: {
    requestTimeoutMs: scenario === "ignore" ? 750 : scenario === "silent" ? 30_000 : 3000, onPermissionRequest,
    transport: mode => (spec, launch) => {
      expect(mode).toBe("read-only");
      expect(spec.clearEnv).toBe(true);
      launches.push([...(spec.args ?? [])]);
      return launch(kind === "custom" ? spec : { ...spec, command: process.execPath, args: [script, ...spec.args!] });
    },
  } });
  cleanups.push(async () => {
    await runner.shutdownAll();
    removeTempDir(home);
  });
  return { home, cwd, runner, launches, extraArgs, configPath };
}

function directFixture(scenario: string) {
  const peer = fixture("custom", scenario);
  const config = loadConfig(peer.configPath);
  config.executors.peer.acpReadOnlyArgs = [...peer.extraArgs!, "--read-only"];
  config.executors.peer.env!.MARSHAI_TEST_DIRECT_ACP = "1";
  saveConfig(config, peer.configPath);
  return peer;
}

describe("optional ACP bridge", () => {
  it.each(["run", "review"] as const)("fails closed on an unrestricted read-only ACP %s", async kind => {
    const { home, cwd } = fixture("custom", "success");
    const spawnFn = vi.fn(spawn);
    const runner = new TaskRunner({ marshaiHome: home, spawnFn });
    await expect(runner[kind]({ cwd, prompt: "test", uncommitted: true })).rejects.toThrow(/acpReadOnlyArgs/);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(home, "tasks"))).toEqual([]);
  });

  it.each([0, 3_600_000])("does not impose a 30-minute prompt timeout on a %ims run", async timeoutMs => {
    const { runner, cwd } = fixture("custom", "success", () => "allow_once");
    const delays: unknown[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    // Wrap locally instead of vi.spyOn(globalThis, "setTimeout") so Vitest's shared mocks Set
    // (isolate: false) cannot strip fake-timer metadata before vi.useRealTimers() in later files.
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      delays.push(args[1]);
      return originalSetTimeout(...args);
    }) as typeof setTimeout;
    let task;
    try {
      task = await runner.run({ cwd, prompt: "test", waitMs: 5000, timeoutMs });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    expect(task.status).toBe("completed");
    expect(delays).not.toContain(1_800_000);
    expect(delays.filter(delay => delay === 0x7fffffff).length).toBeGreaterThanOrEqual(2);
  });

  it("reviews with the requested model and captures the native session ID", async () => {
    const peer = fixture("custom", "review");
    const task = await peer.runner.review({ cwd: peer.cwd, uncommitted: true, model: "review-model", waitMs: 5000 });
    expect(task).toMatchObject({ status: "completed", kind: "review", rawLastMessage: "read-only" });
    expect(task.sessionId).toBe("acp-test");
  });

  it.each(["custom", "antigravity"] as const)("streams %s, handles permissions and resumes through MCP", async kind => {
    const permission = vi.fn(() => "allow_once" as const);
    const { home, cwd, runner, launches, extraArgs } = fixture(kind, "success", permission);
    const server = createMarshaiServer({ marshaiHome: home, runner });
    const client = new Client({ name: "acp-test", version: "1" });
    const [host, guest] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(host), client.connect(guest)]);
    cleanups.push(async () => { await client.close(); await server.close(); });
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      return JSON.parse((response.content as { text: string }[])[0].text);
    };
    const task = await call("marshai_run", { cwd, prompt: "test", wait_ms: 5000 });
    expect(task).toMatchObject({ status: "completed", session_id: "acp-test", tokens_used: 13, result });
    expect(permission).toHaveBeenCalledWith(expect.objectContaining({ adapter: "acp", sessionId: "acp-test" }));
    const status = await call("marshai_status", { task_id: task.task_id });
    expect(status).not.toHaveProperty("raw_last_message");
    expect(status).not.toHaveProperty("log_tail");
    const record = loadTask(task.task_id, home)!;
    expect(JSON.parse(record.rawLastMessage!)).toEqual(result);
    const log = fs.readFileSync(record.logPath, "utf8");
    expect(log).not.toContain("never log permission payload");
    expect(log).not.toContain("jsonrpc");
    expect(log.trim().split("\n").map(line => JSON.parse(line).type)).toEqual([
      "turn_started", "tool_event", "permission_request", "tool_event", "output_delta", "output_delta", "turn_completed",
    ]);
    const resumed = await call("marshai_resume", { task_id: task.task_id, prompt: "continue", wait_ms: 5000 });
    expect(resumed).toMatchObject({ status: "completed", parent_task_id: task.task_id, result: { summary: "loaded" } });
    const expected = kind === "custom" ? extraArgs : ["acp", "--stdio"];
    expect(launches).toEqual([expected, expected]);
  });

  it.each([
    ["deny", "permission_denied"], ["auth", "needs_auth"], ["crash", "process_failed"], ["bad", "protocol_error"],
  ])("reconciles %s without exposing raw RPC diagnostics", async (scenario, code) => {
    const { runner, cwd, home } = fixture("custom", scenario);
    const task = await runner.run({ cwd, prompt: "test", waitMs: 5000 });
    expect(task).toMatchObject({ status: "failed", error: expect.stringContaining(code) });
    expect(loadTask(task.taskId, home)).toEqual(expect.objectContaining({ status: "failed" }));
    expect(JSON.stringify(task)).not.toContain("private context");
    expect(task.recoverable).toBeUndefined();
    expect(runner.isActive(task.taskId)).toBe(false);
  });

  it("pins the original launch on resume without saving the raw arguments", async () => {
    const { runner, cwd, launches, configPath } = fixture("custom", "success", () => "allow_once");
    const task = await runner.run({ cwd, prompt: "start", waitMs: 5000 });
    expect(task.sessionOwner?.binding).toMatchObject({ transport: "acp-v1", sessionId: "acp-test" });
    expect(JSON.stringify(task.sessionOwner)).not.toContain("--exact-arg");
    const config = loadConfig(configPath);
    config.executors.peer.extraArgs!.push("--other-agent");
    saveConfig(config, configPath);
    await expect(runner.resume({ taskId: task.taskId, prompt: "continue" })).rejects.toThrow(/resume/);
    expect(launches).toHaveLength(1);
  });

  it("binds the configured environment without storing private selector values", async () => {
    const { runner, cwd, configPath, launches } = fixture("custom", "success", () => "allow_once");
    const config = loadConfig(configPath);
    config.executors.peer.env!.AGENT_ACCOUNT = "private-selector-a";
    saveConfig(config, configPath);
    const parent = await runner.run({ cwd, prompt: "start", waitMs: 5000 });
    expect(parent.status).toBe("completed");
    expect(JSON.stringify(parent)).not.toContain("private-selector-a");
    config.executors.peer.env!.AGENT_ACCOUNT = "private-selector-b";
    saveConfig(config, configPath);
    await expect(runner.resume({ taskId: parent.taskId, prompt: "continue" })).rejects.toThrow(/resume/);
    expect(launches).toHaveLength(1);
  });

  it("dispatches an ordinary configured ACP profile with fail-closed permissions", async () => {
    const { home, cwd } = directFixture("deny");
    const runner = new TaskRunner({ marshaiHome: home });
    const task = await runner.run({ cwd, prompt: "test", waitMs: 5000 });
    expect(task).toMatchObject({ adapter: "acp", status: "failed", error: expect.stringContaining("permission_denied") });
    expect(getAdapter("acp").supported).toBe(true);
  });

  it("keeps incomplete task envelopes out of stored structured results", async () => {
    const { home, cwd } = directFixture("malformed");
    const spawnFn = vi.fn(spawn);
    const runner = new TaskRunner({ marshaiHome: home, spawnFn });
    const task = await runner.run({ cwd, prompt: "test", waitMs: 5000 });
    expect(spawnFn).toHaveBeenCalledOnce();
    expect(task.result).toBeUndefined();
    expect(loadTask(task.taskId, home)?.rawLastMessage).toContain("invalid");
  });

  it("rolls back a failed launch before publishing a running task", async () => {
    const { home, cwd, configPath } = directFixture("success");
    const config = loadConfig(configPath);
    config.executors.peer.command = path.join(home, "missing");
    saveConfig(config, configPath);
    const runner = new TaskRunner({ marshaiHome: home });
    await expect(runner.run({ cwd, prompt: "test", waitMs: 0 })).rejects.toThrow(/ENOENT/);
    expect(fs.readdirSync(path.join(home, "tasks"))).toEqual([]);
  });

  it("cancels a supervised native turn through the persisted task", async () => {
    const { home, cwd } = directFixture("wait");
    const runner = new TaskRunner({ marshaiHome: home, supervision: "dispatch" });
    const task = await runner.run({ cwd, prompt: "test", waitMs: 0 });
    try {
      await vi.waitFor(() => expect(loadTask(task.taskId, home)?.sessionId).toBe("acp-test"), { timeout: 5000 });
      const stopped = await runner.cancel(task.taskId);
      expect(stopped.task.status).toBe("cancelled");
      expect(fs.readFileSync(path.join(cwd, "cancelled"), "utf8")).toBe("native");
    } finally {
      await runner.cancel(task.taskId);
      await runner.shutdownAll();
    }
  }, 10000);

  it("rejects unsupported options before starting any transport", async () => {
    const { runner, cwd, launches } = fixture("custom", "success");
    for (const option of [{ ephemeral: true }, { effort: "high" }] as const) {
      await expect(runner.run({ cwd, prompt: "test", ...option })).rejects.toThrow(/Unsupported capability/);
    }
    expect(launches).toEqual([]);
  });

  it("steers with native cancel followed by session/load when ACP cannot steer in place", async () => {
    const permission = vi.fn(() => Promise.resolve("allow_once" as const))
      .mockImplementationOnce(() => new Promise<"allow_once">(() => {}));
    const { runner, cwd } = fixture("custom", "success", permission);
    const parent = await runner.run({ cwd, prompt: "test", waitMs: 0 });
    await vi.waitFor(() => expect(permission).toHaveBeenCalledOnce(), { timeout: 3000 });
    const next = await runner.steer({ taskId: parent.taskId, instruction: "inspect the diff", waitMs: 5000 });
    expect(next).toMatchObject({
      mode: "interrupt_resume", resumed_with_session: true,
      previous_task: { status: "cancelled", sessionId: "acp-test" },
      task: { kind: "resume", status: "completed", parentTaskId: parent.taskId, result: { summary: "loaded" } },
    });
    expect(fs.readFileSync(path.join(cwd, "cancelled"), "utf8")).toBe("native");
  });

  it.each(["wait", "ignore"])("sends session/cancel with a pending permission (%s)", async scenario => {
    const permission = vi.fn(() => new Promise<"deny">(() => {}));
    const { runner, cwd } = fixture("custom", scenario, permission);
    const task = await runner.run({ cwd, prompt: "test", waitMs: 0 });
    await vi.waitFor(() => expect(permission).toHaveBeenCalledOnce(), { timeout: 3000 });
    const cancelled = await runner.cancel(task.taskId);
    expect(cancelled.task.status).toBe("cancelled");
    expect(fs.readFileSync(path.join(cwd, "cancelled"), "utf8")).toBe("native");
    expect(runner.isActive(task.taskId)).toBe(false);
  });

  it("interrupts a hung initialize without waiting for its RPC deadline", async () => {
    const { runner, cwd } = fixture("custom", "hang");
    const task = await runner.run({ cwd, prompt: "test", waitMs: 3000, timeoutMs: 150 });
    expect(task.status).toBe("timed_out");
    expect(runner.isActive(task.taskId)).toBe(false);
  });

  it("bounds cancellation independently of a long control deadline", async () => {
    const permission = vi.fn(() => "deny" as const);
    const { runner, cwd } = fixture("custom", "silent", permission);
    const task = await runner.run({ cwd, prompt: "test", waitMs: 0 });
    await vi.waitFor(() => expect(permission).toHaveBeenCalledOnce(), { timeout: 3000 });
    await runner.cancel(task.taskId);
    const settled = await runner.waitForTask(task.taskId, 5500);
    expect(settled.task.status).toBe("cancelled");
    expect(fs.readFileSync(path.join(cwd, "cancelled"), "utf8")).toBe("native");
  }, 12_000);
});
