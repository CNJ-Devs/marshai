import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { TASK_RESULT_SCHEMA } from "../src/schema.js";
import { loadTask } from "../src/store.js";
import { initRepo } from "./runner-lifecycle-fixture.js";

const preamble = String.raw`
const fs = require("node:fs");
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const output = (summary, status = "completed") => JSON.stringify({
  summary, status, changed_files: [], commands_run: [], blockers: [], next_steps: [],
});
const usage = { input_tokens: 8, output_tokens: 5 };
const receive = handle => require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  fs.appendFileSync(process.env.HISTORY, line + "\n");
  handle(JSON.parse(line));
});
`;

const peers = {
  claude: String.raw`
const session_id = "claude-session";
const finish = result => send({ type: "result", subtype: "success", session_id, result, usage });
let started = false;
receive(({ type, message, response, request }) => {
  if (type === "user") {
    if (process.argv.includes("--resume")) return finish(output("resumed"));
    if (started) return finish(output(message.content[0].text));
    started = true;
    send({ type: "system", subtype: "init", session_id });
    if (!message.content[0].text.includes("outside tool use")) {
      send({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", id: "tool" }] } });
    }
    send({ type: "control_request", request_id: "permission", session_id, request: {
      subtype: "can_use_tool", tool_name: "Read", input: { file_path: "private-permission-input" },
    } });
  } else if (type === "control_response" && response.response.behavior === "deny") {
    finish(output("denied", "blocked"));
  } else if (type === "control_request" && request.subtype === "interrupt") {
    send({ type: "result", session_id, terminal_reason: "aborted_tools" });
  }
});
`,
  codex: String.raw`
const threadId = "codex-session", turnId = "native-turn";
const reply = (id, result) => send({ id, result });
const notify = (method, data) => send({ method, params: { threadId, turnId, ...data } });
const finish = text => {
  notify("item/agentMessage/delta", { delta: text.slice(0, 8) });
  notify("item/completed", { item: { type: "agentMessage", text } });
  notify("turn/completed", { turn: { id: turnId, status: "completed", usage } });
};
let resumed;
receive(({ method, id, params, result }) => {
  if (method === "initialize") reply(id, {});
  else if (method === "thread/start" || method === "thread/resume") {
    resumed = method === "thread/resume";
    reply(id, { thread: { id: threadId } });
  } else if (method === "turn/start") {
    reply(id, { turn: { id: turnId } });
    if (resumed) return finish(output("resumed"));
    send({ id: "permission", method: "item/commandExecution/requestApproval", params: {
      threadId, turnId, command: "read input", metadata: "private-permission-input",
    } });
  } else if (id === "permission" && result.decision === "decline") {
    finish(output("denied", "blocked"));
  } else if (method === "turn/steer") {
    reply(id, { turnId });
    finish(output(params.input[0].text));
  } else if (method === "turn/interrupt") {
    reply(id, {});
    notify("turn/completed", { turn: { id: turnId, status: "interrupted" } });
  }
});
`,
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function nativeFixture(adapter: keyof typeof peers, allow = true) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "marshai-native-")));
  const cwd = path.join(home, "repo");
  initRepo(cwd);
  const history = path.join(home, "input.jsonl");
  fs.writeFileSync(history, "");
  const frames = () => fs.readFileSync(history, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const configPath = path.join(home, "config.json");
  saveConfig({
    ...getDefaultConfig(), defaultExecutor: "peer",
    executors: { peer: {
      adapter, executionMode: "session", enabled: true, command: "mock-" + adapter, sandbox: "read-only",
      model: "test-model", effort: adapter === "codex" ? "high" : undefined, env: { HISTORY: history },
    } },
  }, configPath);
  const permission = vi.fn(() => "allow_once" as const);
  const launches: string[][] = [];
  const runner = new TaskRunner({ marshaiHome: home, configPath, sessionHooks: {
    requestTimeoutMs: 3000,
    onPermissionRequest: allow ? permission : undefined,
    transport: mode => (spec, launch) => {
      expect(mode).toBe("read-only");
      expect(spec.command).toBe("mock-" + adapter);
      expect(spec.envOverrides?.MARSHAI_ROLE).toBe("executor");
      launches.push([...(spec.args ?? [])]);
      return launch({
        ...spec, command: process.execPath, args: ["-e", preamble + peers[adapter], "--", ...(spec.args ?? [])],
      });
    },
  } });
  cleanups.push(async () => {
    await runner.shutdownAll();
    fs.rmSync(home, { force: true, recursive: true });
  });
  async function start(ephemeral = false) {
    const task = await runner.run({ cwd, prompt: "inspect first", waitMs: 0, ephemeral });
    await vi.waitFor(() => {
      const response = frames().find(f => f.id === "permission" || f.type === "control_response");
      if (adapter === "codex") expect(response?.result).toEqual({ decision: "accept" });
      else expect(response?.response).toMatchObject({
        request_id: "permission", response: { behavior: "allow", updatedInput: { file_path: "private-permission-input" } },
      });
    }, { timeout: 3000 });
    expect(permission).toHaveBeenCalledWith(expect.objectContaining({
      adapter, sessionId: adapter + "-session", turnId: task.taskId, requestId: "permission",
    }));
    return task.taskId;
  }
  return { home, cwd, runner, start, frames, launches, configPath };
}

describe.each(["claude", "codex"] as const)("%s bidirectional sessions", adapter => {
  it("steers the live turn, verifies structured output and resumes the pinned native session", async () => {
    const { home, runner, start, frames, launches, configPath } = nativeFixture(adapter);
    const taskId = await start();
    const instruction = "focus on tests";
    expect(await runner.steer({ taskId, instruction })).toMatchObject({ mode: "native", task: { taskId } });
    const task = await runner.awaitCompletion(taskId);
    expect(task).toMatchObject({
      status: "completed", sessionId: adapter + "-session", tokensUsed: 13,
      result: { summary: instruction, status: "completed" },
    });
    expect(launches).toHaveLength(1);
    expect(fs.readFileSync(task!.logPath, "utf8")).not.toContain("private-permission-input");
    expect(loadTask(taskId, home)?.sessionOwner?.binding).toMatchObject({
      transport: adapter === "claude" ? "claude-stream-json" : "codex-app-server",
      sessionId: adapter + "-session", agentId: adapter,
    });
    const next = await runner.resume({ taskId, prompt: "continue", waitMs: 5000 });
    expect(next).toMatchObject({ status: "completed", parentTaskId: taskId, result: { summary: "resumed" } });
    const config = loadConfig(configPath);
    config.executors.peer.executionMode = "oneshot";
    saveConfig(config, configPath);
    await expect(runner.resume({ taskId, prompt: "switch transport" })).rejects.toThrow(/different session transport/);
    expect(launches).toHaveLength(2);
    if (adapter === "claude") {
      const args = launches[0];
      for (const [flag, value] of [
        ["--input-format", "stream-json"], ["--output-format", "stream-json"], ["--permission-prompt-tool", "stdio"],
        ["--permission-mode", "plan"], ["--model", "test-model"],
      ]) expect(args[args.indexOf(flag) + 1]).toBe(value);
      expect(launches[1][launches[1].indexOf("--resume") + 1]).toBe("claude-session");
      expect(frames()[0].message.content[0].text).toMatch(/MarshAI Executor Context[\s\S]*inspect first[\s\S]*MarshAI Output Format/);
    } else {
      expect(launches[0]).toEqual(["app-server", "--stdio"]);
      const params = (method: string) => frames().find(f => f.method === method)?.params;
      expect(params("thread/start")).toMatchObject({ model: "test-model", sandbox: "read-only", ephemeral: false });
      expect(params("turn/start")).toMatchObject({ effort: "high", outputSchema: TASK_RESULT_SCHEMA });
      expect(params("turn/start").input[0].text).toContain("MarshAI Executor Context");
      expect(params("turn/steer")).toMatchObject({ threadId: "codex-session", expectedTurnId: "native-turn" });
      expect(params("thread/resume").threadId).toBe("codex-session");
    }
  });

  it("denies by default and retains a blocked verdict on a successful transport", async () => {
    const { cwd, runner } = nativeFixture(adapter, false);
    const task = await runner.run({ cwd, prompt: "permission check", waitMs: 3000 });
    expect(task).toMatchObject({ status: "completed", result: { status: "blocked", summary: "denied" } });
  });

  it("sends a native interrupt and releases the running task", async () => {
    const { runner, start, frames } = nativeFixture(adapter);
    const taskId = await start();
    expect((await runner.cancel(taskId)).task.status).toBe("cancelled");
    expect(frames()).toContainEqual(expect.objectContaining(adapter === "claude"
      ? { type: "control_request", request: { subtype: "interrupt" } }
      : { method: "turn/interrupt", params: { threadId: "codex-session", turnId: "native-turn" } }));
    expect(runner.isActive(taskId)).toBe(false);
  });
});

it("consumes the Git exception before launching Codex App Server and keeps opaque arguments", async () => {
  const { home, runner, configPath, launches } = nativeFixture("codex", false);
  const cwd = fs.mkdtempSync(path.join(home, "non-git-"));
  const config = loadConfig(configPath);
  const skip = "--skip-git-repo-check";
  config.executors.peer.extraArgs = ["-c", skip, skip, "--", skip];
  saveConfig(config, configPath);
  expect((await runner.run({ cwd, prompt: "test", waitMs: 5000 })).status).toBe("completed");
  expect(launches).toEqual([["app-server", "--stdio", "-c", skip, "--", skip]]);
});

it("steers an ephemeral Codex turn without persisting a resumable identity", async () => {
  const { runner, start, frames } = nativeFixture("codex");
  const taskId = await start(true);
  expect(frames().find(f => f.method === "thread/start").params.ephemeral).toBe(true);
  expect((await runner.steer({ taskId, instruction: "new direction" })).mode).toBe("native");
  const task = await runner.awaitCompletion(taskId);
  expect(task?.result?.summary).toBe("new direction");
  expect(task?.sessionId).toBeUndefined();
  expect(task?.sessionOwner?.binding).toBeUndefined();
  await expect(runner.resume({ taskId, prompt: "continue" })).rejects.toThrow(/sessionId/);
});

it("uses interrupt and resume when Claude cannot steer between tools", async () => {
  const { cwd, runner, frames } = nativeFixture("claude");
  const task = await runner.run({ cwd, prompt: "outside tool use", waitMs: 0 });
  await vi.waitFor(() => expect(frames().some(frame => frame.type === "control_response")).toBe(true), { timeout: 3000 });
  const next = await runner.steer({ taskId: task.taskId, instruction: "continue", waitMs: 5000 });
  expect(next).toMatchObject({
    mode: "interrupt_resume", previous_task: { status: "cancelled" },
    task: { status: "completed", parentTaskId: task.taskId, result: { summary: "resumed" } },
  });
});
