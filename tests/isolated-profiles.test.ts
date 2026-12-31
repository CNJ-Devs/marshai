import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { getAdapter } from "../src/adapters/index.js";
import { getDefaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { prepareIsolatedSignIn } from "../src/isolation.js";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import { inspectSetup, updateSetupTrust } from "../src/worktree-setup.js";
import { loadTask } from "../src/store.js";
import type { ExecutorProfileConfig } from "../src/types.js";
import { createTempTracker, gitCmd, initRepo } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

function fixture() {
  const home = fs.realpathSync.native(makeTempDir());
  const cwd = fs.realpathSync.native(makeTempDir());
  const command = path.join(home, "mock-codex");
  vi.stubEnv("MARSHAI_HOME", home);
  vi.stubEnv("HOST_ONLY", "private-host-value");
  vi.stubEnv("ALLOWED", "inherited");
  fs.writeFileSync(command, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
const { HOME, CODEX_HOME, ALLOWED, HOST_ONLY, ACCOUNT } = process.env;
const auth = path.join(CODEX_HOME, "auth");
if (HOST_ONLY || !HOME.startsWith(path.dirname(CODEX_HOME))) process.exit(2);
if (args[0] === "--version") console.log("codex 1.2.3");
else if (args[0] === "login") {
  if (!args[1] && process.env.DELAY_LOGIN) {
    fs.writeFileSync(auth + "-pending", "");
    const timer = setInterval(() => {
      if (fs.existsSync(auth + "-release")) {
        clearInterval(timer);
        process.exit(1);
      }
    }, 10);
    setTimeout(() => process.exit(1), 10000);
  } else if (!args[1]) fs.writeFileSync(auth, ACCOUNT);
  else console.log(JSON.stringify(fs.existsSync(auth) ? { authenticated: true, quotaSummary: "75% remaining" } : { loggedIn: false }));
} else {
  fs.writeFileSync(path.join(CODEX_HOME, "observed"), JSON.stringify({args, ACCOUNT, ALLOWED, HOME, pid: process.pid, cwd: process.cwd()}));
  console.log(JSON.stringify({type:"thread.started", thread_id:"native-"+ACCOUNT}));
  if (process.env.FAIL_QUOTA) { console.error("HTTP 429 usage limit reached"); process.exit(1); }
  fs.writeFileSync(args[args.indexOf("-o")+1], "done");
  console.log(JSON.stringify({type:"turn.completed"}));
}
`, { mode: 0o700 });
  const profile = (account: string): ExecutorProfileConfig => ({
    enabled: true, adapter: "codex", command, trustProfile: "isolated-app", env: { ACCOUNT: account },
    skipGitRepoCheck: true, sandbox: "workspace-write",
  });
  const cfg = { ...getDefaultConfig(), defaultExecutor: "a", executors: { a: profile("alpha"), b: profile("beta") } };
  cfg.executors.a.envAllowlist = ["ALLOWED"];
  const configPath = path.join(home, "config.json");
  const save = () => saveConfig(cfg, configPath);
  save();
  const dir = (name: string) => path.join(home, "profiles", name, "codex");
  const observed = (name: string) => JSON.parse(fs.readFileSync(path.join(dir(name), "observed"), "utf8"));
  const runner = new TaskRunner({ marshaiHome: home, env: {} });
  return { cfg, home, cwd, configPath, save, observed, dir, runner };
}

it("isolates concurrent CLI runs, pins account and MCP scope, and refuses unbound or substituted sessions", async () => {
  const { runner, cwd, home, cfg, save, observed } = fixture();
  const [a, b] = await Promise.all(["a", "b"].map(executor =>
    runner.run({ cwd, executor, prompt: "test", waitMs: 5000, effort: "high" })));
  expect([a.status, b.status]).toEqual(["completed", "completed"]);
  expect(observed("a")).toMatchObject({ ACCOUNT: "alpha", ALLOWED: "inherited", HOME: path.join(home, "profiles/a/home") });
  expect(observed("b")).toMatchObject({ ACCOUNT: "beta", HOME: path.join(home, "profiles/b/home") });
  expect(observed("b")).not.toHaveProperty("ALLOWED");
  expect(observed("a").args).toContain("--ignore-user-config");
  expect(observed("a").args).toContain('model_reasoning_effort="high"');
  expect(observed("a").pid).not.toBe(observed("b").pid);
  expect(JSON.stringify(loadTask(a.taskId, home)?.sessionOwner)).not.toContain("alpha");
  const resume = { taskId: a.taskId, prompt: "go", waitMs: 5000 };
  expect((await runner.resume(resume)).status).toBe("completed");
  expect(observed("a").args).toContain("native-alpha");
  await expect(runner.resume({ ...resume, executor: "b" })).rejects.toThrow(/isolated/);
  await expect(runner.resume({ ...resume, sessionId: b.sessionId })).rejects.toThrow(/matching/);
  await expect(runner.resume({ cwd, sessionId: a.sessionId, prompt: "go" })).rejects.toThrow(/task_id/);
  vi.stubEnv("ALLOWED", "other-account");
  await expect(runner.resume(resume)).rejects.toThrow(/scope/);
  vi.stubEnv("ALLOWED", "inherited");
  cfg.executors.a.mcpServers = [{ type: "stdio", name: "only", command: "test-server" }];
  save();
  await expect(runner.resume(resume)).rejects.toThrow(/scope/);
  await runner.run({ cwd, prompt: "mounted" });
  expect(observed("a").args.join(" ")).toContain("mcp_servers.only");
  cfg.executors.a.mcpServers = undefined;
  cfg.executors.a.executionMode = "session";
  save();
  await expect(runner.resume(resume)).rejects.toThrow(/transport/);
  cfg.executors.a.executionMode = undefined;
  cfg.executors.a.trustProfile = undefined;
  cfg.executors.a.envAllowlist = undefined;
  save();
  await expect(runner.resume(resume)).rejects.toThrow(/isolated/);
  await expect(runner.resume({ cwd, sessionId: a.sessionId, prompt: "go" })).rejects.toThrow(/task_id/);
}, 15_000);

it("checks each account through MCP and signs in with the actual isolated doctor environment", async () => {
  const { home, runner, dir, cwd } = fixture();
  const doctor = (...args: string[]) => execFileSync(process.execPath, ["--import", "tsx", "src/index.ts", "doctor", ...args],
    { encoding: "utf8", env: { ...process.env, MARSHAI_HOME: home } });
  const before = await runner.run({ cwd, prompt: "before login" });
  doctor("--sign-in", "a");
  await expect(runner.resume({ taskId: before.taskId, prompt: "go" })).rejects.toThrow(/isolated account/);
  expect(fs.readFileSync(path.join(dir("a"), "auth"), "utf8")).toBe("alpha");
  const report = doctor();
  expect(report).toContain("75% remaining");
  expect(report).toContain("marshai doctor --sign-in 'b'");
  expect(report).not.toContain("private-host-value");
  const alternate = fs.realpathSync.native(makeTempDir());
  const configPath = path.join(alternate, "config.json");
  fs.copyFileSync(path.join(home, "config.json"), configPath);
  const server = createMarshaiServer({ configPath });
  const client = new Client({ name: "isolated", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(st), client.connect(ct)]);
    const result = await client.callTool({ name: "marshai_list", arguments: { check_health: true } });
    const text = (result.content as { text: string }[])[0].text;
    expect(JSON.parse(text).executors).toMatchObject([
      { name: "a", health: { status: "ready", quotaSummary: "75% remaining" } },
      { name: "b", health: { status: "needs_auth" } },
    ]);
    expect(text).not.toMatch(/private-host-value|alpha|beta/);
    const task = await client.callTool({ name: "marshai_run", arguments: { cwd, executor: "a", prompt: "go" } });
    expect(JSON.parse((task.content as { text: string }[])[0].text)).toMatchObject({ status: "completed" });
    expect(fs.existsSync(path.join(alternate, "profiles"))).toBe(false);
  } finally {
    await client.close();
    await server.close();
  }
}, 15_000);

it("rejects traversal, overlap, intermediate links and post-load profile replacement", async () => {
  const { cfg, home, cwd, configPath, save } = fixture();
  for (const dir of ["../outside", "x/../inside", home, cwd, "profiles/b", "profiles/b/subdir"]) {
    cfg.executors.a.profileDir = dir;
    expect(save).toThrow(/profileDir/);
  }
  cfg.executors.a.profileDir = "nested/account";
  save();
  const profile = loadConfig(configPath).executors.a;
  fs.symlinkSync(cwd, path.join(home, "nested"), "dir");
  expect(() => loadConfig(configPath)).toThrow(/symlink/);
  expect(await getAdapter("codex").healthcheck(profile)).toMatchObject({ status: "unavailable" });
  expect(fs.readdirSync(cwd)).toEqual([]);
});

it("delegates unmanaged CLI flags, workspace plugins and Cursor Keychain guards to Exogent", async () => {
  const { cfg, save, runner, cwd, configPath } = fixture();
  cfg.executors.a.extraArgs = ["--config", "unmanaged"];
  save();
  await expect(runner.run({ cwd, prompt: "test" })).rejects.toThrow(/Unmanaged/);
  cfg.executors.a.extraArgs = undefined;
  cfg.executors.a.adapter = "antigravity";
  save();
  fs.mkdirSync(path.join(cwd, ".agents/plugins"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".agents/plugins/unmanaged"), "");
  await expect(runner.run({ cwd, prompt: "test" })).rejects.toThrow(/Unmanaged plugins/);
  if (process.platform === "darwin") {
    cfg.executors.a.adapter = "cursor";
    save();
    const health = await getAdapter("cursor").healthcheck(loadConfig(configPath).executors.a);
    expect(health).toMatchObject({ status: "unavailable", message: expect.stringContaining("Keychain") });
  }
});

it("starts distinct ACP processes per account and mounted tool scope and pins native resume", async () => {
  const { cfg, cwd, home, save, runner } = fixture();
  const peer = path.join(home, "peer.cjs");
  fs.writeFileSync(peer, String.raw`
const send = obj => console.log(JSON.stringify({ jsonrpc:"2.0", ...obj }));
const sessionId = "same-native-id";
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  const reply = result => send({id, result});
  if (method === "initialize") reply({protocolVersion:1, agentCapabilities:{loadSession:true}});
  else if (method === "session/new" || method === "session/load") {
    require("node:fs").writeFileSync(process.env.HOME+"/seen", JSON.stringify({
      method, servers:params.mcpServers, pid:process.pid, host:process.env.HOST_ONLY
    }));
    reply({sessionId});
  } else if (method === "session/prompt") {
    send({method:"session/update", params:{sessionId, update:{
      sessionUpdate:"agent_message_chunk", content:{type:"text", text:"done"}
    }}});
    reply({stopReason:"end_turn"});
  }
});
`);
  for (const p of Object.values(cfg.executors)) Object.assign(p, { adapter: "acp", command: process.execPath, extraArgs: [peer] });
  cfg.executors.b.mcpServers = [{ name: "only-b", type: "stdio", command: "b" }];
  save();
  const seen = (name: string) => JSON.parse(fs.readFileSync(path.join(home, "profiles", name, "home/seen"), "utf8"));
  const run = (executor: string) => runner.run({ executor, cwd, prompt: "go", waitMs: 5000 });
  const [a, b] = await Promise.all([run("a"), run("b")]);
  expect([a.status, b.status]).toEqual(["completed", "completed"]);
  expect(seen("a").servers).toEqual([]);
  expect(seen("b").servers).toMatchObject([{ name: "only-b" }]);
  expect(seen("b").host).toBeUndefined();
  const first = seen("a").pid;
  expect(first).not.toBe(seen("b").pid);
  expect(a.sessionOwner?.binding?.scope).not.toEqual(b.sessionOwner?.binding?.scope);
  expect((await runner.resume({ taskId: a.taskId, prompt: "continue" })).status).toBe("completed");
  expect(seen("a").method).toBe("session/load");
  expect(seen("a").pid).not.toBe(first);
  cfg.executors.a.mcpServers = cfg.executors.b.mcpServers;
  save();
  await expect(runner.resume({ taskId: a.taskId, prompt: "continue" })).rejects.toThrow(/scope/);
  expect((await run("a")).status).toBe("completed");
  expect(seen("a").servers).toMatchObject([{ name: "only-b" }]);
});

it("moves a Mission worker to a ready sibling on quota and starts a fresh handoff", async () => {
  const { home, cfg, save, cwd, runner, dir, observed } = fixture();
  cfg.executors.a.env!.FAIL_QUOTA = "1";
  save();
  const engine = new LegionEngine({ marshaiHome: home, runner });
  try {
    const { legion: { legionId } } = engine.createLegion({ title: "accounts", cwd });
    const { tasks: [task] } = await engine.addWorker({ legionId, name: "builder", brief: "build", waitMs: 5000 });
    expect(task.status).toBe("failed");
    const change = { legionId, name: "builder", failover: true };
    await expect(engine.switchModel(change)).rejects.toThrow(/No ready/);
    fs.writeFileSync(path.join(dir("b"), "auth"), "beta");
    const switched = await engine.switchModel({ ...change, wake: true });
    expect(switched.member.executor).toBe("b");
    expect(switched.woken).toContain("builder");
    await runner.awaitCompletion(switched.member.lastTaskId!);
    expect(observed("b").args).not.toContain("resume");
    expect(observed("b").args).not.toContain("native-alpha");
  } finally {
    await engine.flushBackgroundWatchers();
    engine.dispose();
  }
}, 15_000);

it.each([true, false])("hands a Wargame checkout to another isolated profile without resuming (failover=%s)", async failover => {
  const { home, cfg, save, cwd, runner, dir, observed } = fixture();
  initRepo(cwd);
  fs.mkdirSync(path.join(cwd, ".marshai"));
  fs.writeFileSync(path.join(cwd, ".marshai/setup.json"), JSON.stringify({
    env: { HOST_ONLY: "unexpected-default" },
    setup: [{ command: process.execPath, args: ["-e", "if (process.env.HOST_ONLY !== 'unexpected-default') process.exit(1)"] }],
  }));
  updateSetupTrust(home, cwd, inspectSetup(cwd)!);
  cfg.executors.a.env!.FAIL_QUOTA = "1";
  save();
  const engine = new LegionEngine({ marshaiHome: home, runner });
  try {
    const { legion: { legionId }, wargame } = await engine.createWargame({ goal: "build", cwd, candidates: ["a"] });
    const original = wargame.candidates[0].taskId!;
    await runner.awaitCompletion(original);
    await engine.reconcileWargame(legionId);
    const parent = loadTask(original, home)!;
    expect(parent).toMatchObject({ status: "failed", worktreeSetup: { status: "completed" } });
    fs.mkdirSync(dir("b"), { recursive: true });
    fs.writeFileSync(path.join(dir("b"), "auth"), "beta");
    const next = await engine.reviseWargameCandidate({
      legionId, candidate: "cand-1", feedback: "finish", ...(failover ? { failover } : { executor: "b" }),
    });
    const id = next.wargame.candidates[0].taskId!;
    expect(id).not.toBe(original);
    await runner.awaitCompletion(id);
    const revised = loadTask(id, home)!;
    expect(revised).toMatchObject({
      executor: "b", kind: "run", parentTaskId: original, worktreePath: parent.worktreePath, status: "completed",
    });
    expect(observed("b").args).not.toContain("resume");
    expect(observed("b").args).not.toContain("native-alpha");
    expect(observed("b").args).toContain("--ignore-user-config");
    expect(gitCmd(revised.worktreePath!, "branch", "--show-current")).toBe(wargame.candidates[0].worktreeBranch);
    await engine.reconcileWargame(legionId);
    saveConfig({ ...cfg, executors: { ...cfg.executors, host: getDefaultConfig().executors["codex-readonly"] } });
    await expect(engine.judgeWargame({ legionId, judgeExecutor: "host" })).rejects.toThrow(/Unknown executor/);
  } finally {
    await engine.flushBackgroundWatchers();
    engine.dispose();
  }
}, 15_000);

it("launches isolated reviews without host MCP or plugin flags and rejects task environment overrides", async () => {
  const { cfg, cwd, save, runner, observed } = fixture();
  initRepo(cwd);
  expect((await runner.review({ cwd, uncommitted: true, waitMs: 5000 })).status).toBe("completed");
  expect(observed("a").args).toContain("--ignore-user-config");
  expect(observed("a").args.join(" ")).not.toContain("mcp_servers.");
  await expect(runner.run({ cwd, prompt: "test", extraEnv: { CODEX_HOME: cwd } })).rejects.toThrow(/environment/);
  cfg.executors.a.adapter = "claude";
  cfg.executors.a.mcpServers = [{ type: "stdio", name: "mounted", command: "only" }];
  save();
  const spec = getAdapter("claude").buildReviewSpec({ cwd, uncommitted: true }, loadConfig().executors.a,
    { taskDir: cwd, logPath: "", outputPath: "", metaPath: "" });
  expect(spec.args).toContain("--strict-mcp-config");
  expect(spec.args[spec.args.indexOf("--setting-sources") + 1]).toBe("");
  expect(JSON.parse(spec.args[spec.args.indexOf("--mcp-config") + 1])).toEqual({
    mcpServers: { mounted: { type: "stdio", command: "only" } },
  });
});

it("blocks tasks throughout interactive sign-in and rotates bindings even on login failure", async () => {
  const { home, cfg, save, cwd, runner, dir } = fixture();
  cfg.executors.a.env!.DELAY_LOGIN = "1";
  save();
  const parent = await runner.run({ cwd, prompt: "before" });
  const login = promisify(execFile)(process.execPath, ["--import", "tsx", "src/index.ts", "doctor", "--sign-in", "a"],
    { env: { ...process.env, MARSHAI_HOME: home } });
  try {
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir("a"), "auth-pending"))).toBe(true), { timeout: 5000 });
    await expect(runner.run({ cwd, prompt: "during" })).rejects.toThrow(/sign-in is pending/);
    await expect(runner.resume({ taskId: parent.taskId, prompt: "during" })).rejects.toThrow(/sign-in is pending/);
  } finally {
    fs.writeFileSync(path.join(dir("a"), "auth-release"), "");
    await expect(login).rejects.toThrow(/sign-in failed/);
  }
  await expect(runner.resume({ taskId: parent.taskId, prompt: "after" })).rejects.toThrow(/isolated account/);
  expect((await runner.run({ cwd, prompt: "new" })).status).toBe("completed");
}, 15000);

it("rejects unbound native session selectors on built-in isolated profiles", () => {
  const { cfg, save } = fixture();
  for (const [adapter, flag] of [
    ["codex", "resume"], ["claude", "--continue"], ["claude", "-r123"], ["cursor", "--resume=x"],
    ["antigravity", "--conversation"], ["opencode", "-s"], ["opencode", "--session=x"],
  ] as const) {
    Object.assign(cfg.executors.a, { adapter, extraArgs: [flag] });
    expect(save).toThrow(/session selectors/);
  }
});

it("rejects a deferred Mission failover after changing the selected account's grants", async () => {
  const { home, cfg, save, cwd, runner, dir } = fixture();
  cfg.executors.a.env!.FAIL_QUOTA = "1";
  save();
  const engine = new LegionEngine({ marshaiHome: home, runner });
  try {
    const { legion: { legionId } } = engine.createLegion({ title: "accounts", cwd });
    await engine.addWorker({ legionId, name: "builder", brief: "build", waitMs: 5000 });
    fs.mkdirSync(dir("b"), { recursive: true });
    fs.writeFileSync(path.join(dir("b"), "auth"), "beta");
    await engine.switchModel({ legionId, name: "builder", failover: true });
    cfg.executors.b.mcpServers = [{ type: "stdio", name: "unexpected", command: "other" }];
    save();
    const wake = () => engine.postMessage({ legionId, author: "coordinator", text: "@builder continue", wake: true });
    expect((await wake()).woken).toEqual([]);
    cfg.executors.b.trustProfile = undefined;
    cfg.executors.b.mcpServers = undefined;
    save();
    expect((await wake()).woken).toEqual([]);
    expect(fs.existsSync(path.join(dir("b"), "observed"))).toBe(false);
  } finally {
    await engine.flushBackgroundWatchers();
    engine.dispose();
  }
});

it("pins Wargame revision grants while waiting for dispatch", async () => {
  const { home, cfg, save, cwd, runner, dir } = fixture();
  initRepo(cwd);
  const engine = new LegionEngine({ marshaiHome: home, runner });
  try {
    const { legion: { legionId }, wargame } = await engine.createWargame({ goal: "go", cwd, candidates: ["a"] });
    await runner.awaitCompletion(wargame.candidates[0].taskId!);
    await engine.reconcileWargame(legionId);
    const dispatch = vi.spyOn(engine, "reconcileWargame").mockImplementationOnce(async () => engine.getWargameStatus(legionId));
    await engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "finish", executor: "b" });
    dispatch.mockRestore();
    cfg.executors.b.mcpServers = [{ type: "stdio", name: "unexpected", command: "other" }];
    save();
    const result = await engine.reconcileWargame(legionId);
    expect(result.wargame.candidates[0]).toMatchObject({ status: "failed", launchFailed: true });
    expect(fs.existsSync(path.join(dir("b"), "observed"))).toBe(false);
  } finally {
    await engine.flushBackgroundWatchers();
    engine.dispose();
  }
});

it("initializes sibling accounts concurrently in detached supervisors on first use", async () => {
  const { home, cwd, observed } = fixture();
  const runner = new TaskRunner({ marshaiHome: home, supervision: "dispatch", env: {} });
  const tasks = await Promise.all(["a", "b"].map(executor =>
    runner.run({ cwd, executor, prompt: "first use", waitMs: 10000 })));
  expect(tasks.map(task => task.status)).toEqual(["completed", "completed"]);
  expect(observed("a").HOME).not.toBe(observed("b").HOME);
  if (process.platform !== "win32") expect(tasks.every(task => task.detached)).toBe(true);
}, 15000);

it("skips a signed-in sibling during reauthentication and selects the next ready account", async () => {
  const { home, cfg, cwd, runner, dir } = fixture();
  cfg.executors.a.env!.FAIL_QUOTA = "1";
  saveConfig({ ...cfg, executors: { ...cfg.executors, c: { ...cfg.executors.b, env: { ACCOUNT: "gamma" } } } });
  for (const name of ["b", "c"]) {
    fs.mkdirSync(dir(name), { recursive: true });
    fs.writeFileSync(path.join(dir(name), "auth"), name);
  }
  const engine = new LegionEngine({ marshaiHome: home, runner });
  const { legion: { legionId } } = engine.createLegion({ title: "accounts", cwd });
  await engine.addWorker({ legionId, name: "builder", brief: "build", waitMs: 5000 });
  const login = prepareIsolatedSignIn(loadConfig().executors.b);
  try {
    const list = await engine.listModels({ checkHealth: true });
    expect(list.executors.find(entry => entry.name === "b")?.health).toMatchObject({
      status: "unavailable", available: false, message: expect.stringContaining("sign-in is pending"),
    });
    const switched = await engine.switchModel({ legionId, name: "builder", failover: true });
    expect(switched.member.executor).toBe("c");
  } finally {
    login.finish();
    await engine.flushBackgroundWatchers();
    engine.dispose();
  }
});
