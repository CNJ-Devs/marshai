import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import type { HighRiskConfirmationRequest } from "../src/hosts/primitives.js";
import { LegionEngine } from "../src/legion/engine.js";
import {
  getLegionPaths, loadMembers, loadWargame, readBoardMessages, saveWargame,
} from "../src/legion/store.js";
import { registerLegionTools, type RegisterLegionToolsOptions } from "../src/legion/tools.js";
import { TaskRunner, type ResumeTaskParams, type RunTaskParams } from "../src/runner.js";
import { createTaskId, derivePromptPreview, getTaskPaths, listTasks, loadTask, saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { acquireWorktreeLease, activeWorktreeLease } from "../src/worktree-lease.js";
import { createManagedWorktree } from "../src/worktree.js";
import { createTempTracker, gitCmd, initRepo, setupWorktreeRunner, useRepoTemplate } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
const clients: { client: Client; server: McpServer }[] = [];

afterEach(async () => {
  for (const { client, server } of clients.splice(0)) {
    await client.close();
    await server.close();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

function commit(dir: string, file: string, contents: string) {
  fs.writeFileSync(path.join(dir, file), contents);
  gitCmd(dir, "add", "--", file);
  gitCmd(dir, "commit", "-qm", "fixture");
  return gitCmd(dir, "rev-parse", "HEAD");
}

const initWargameRepo = useRepoTemplate(repo => {
  initRepo(repo);
  gitCmd(repo, "config", "user.name", "Test");
  gitCmd(repo, "config", "user.email", "test@example.com");
  return commit(repo, "tracked", "keep\nold\n");
});

function createRepo() {
  const repo = fs.realpathSync.native(makeTempDir("marshai-wg-repo-"));
  return { repo, base: initWargameRepo(repo) };
}

function fixture({ worktrees = false, immediate = false } = {}) {
  const home = fs.realpathSync.native(makeTempDir("marshai-wg-"));
  const { repo, base } = createRepo();
  const configPath = path.join(home, "config.json");
  saveConfig(getDefaultConfig(), configPath);
  function persist(id: string, fields: Partial<TaskRecord>) {
    const now = new Date().toISOString();
    const paths = getTaskPaths(id, home);
    const task: TaskRecord = {
      taskId: id, kind: "run", executor: "codex", adapter: "codex", cwd: repo,
      logPath: paths.logPath, outputPath: paths.outputPath, createdAt: now, updatedAt: now,
      status: immediate ? "completed" : "running", detached: true, sessionId: "session-" + id,
      ...fields,
    };
    saveTask(task, home);
    return task;
  }
  const run = vi.fn(async (input: RunTaskParams) => {
    const id = input.taskId!;
    const checkout = worktrees ? createManagedWorktree(input.cwd, id, home, {
      branchName: input.worktreeBranch, baseRef: input.baseRef,
    }) : undefined;
    return persist(id, {
      executor: input.executor!, sandbox: input.sandbox, model: input.model,
      worktree: true, worktreePath: checkout?.worktreePath, worktreePathVerified: !!checkout,
    });
  });
  const resume = vi.fn(async (input: ResumeTaskParams) => {
    const parent = loadTask(input.taskId!, home)!;
    return persist(createTaskId(), {
      kind: "resume", parentTaskId: parent.taskId, executor: parent.executor, sandbox: parent.sandbox,
      sessionId: parent.sessionId, worktree: true, worktreePath: parent.worktreePath, worktreePathVerified: true,
    });
  });
  const cancel = vi.fn(async (id: string) => {
    const task = { ...loadTask(id, home)!, status: "cancelled" as const };
    saveTask(task, home);
    return { task, signalSent: true, message: "Cancelled." };
  });
  function restart() {
    const runner = new TaskRunner({ marshaiHome: home, env: {} });
    vi.spyOn(runner, "run").mockImplementation(run);
    vi.spyOn(runner, "resume").mockImplementation(resume);
    vi.spyOn(runner, "cancel").mockImplementation(cancel);
    return new LegionEngine({ marshaiHome: home, runner });
  }
  const engine = restart();
  const create = (count = 2, maxConcurrency?: number) => engine.createWargame({
    goal: "Implement and verify the goal.", cwd: repo, maxConcurrency,
    candidates: Array.from({ length: count }, (_, i) => ({
      executor: ["codex", "claude", "antigravity"][i % 3], model: "model-" + i,
    })),
  });
  const game = (id: string) => loadWargame(id, home)!;
  function taskFor(id: string, index: number) {
    return loadTask(game(id).candidates[index].taskId!, home)!;
  }
  function finish(id: string, index: number, fields: Partial<TaskRecord> = {}) {
    const task = { ...taskFor(id, index), status: "completed" as const, ...fields };
    saveTask(task, home);
    return task;
  }
  return { home, repo, base, configPath, engine, restart, run, resume, cancel, create, game, taskFor, finish };
}

async function connect(engine: LegionEngine, options?: RegisterLegionToolsOptions) {
  const server = new McpServer({ name: "legion", version: "1" });
  registerLegionTools(server, engine, options);
  const client = new Client({ name: "wargame", version: "1" });
  clients.push({ client, server });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return async (action: string, args: Record<string, unknown> = {}, name = "marshai_wargame") => {
    const result = await client.callTool({ name, arguments: { action, ...args } });
    const text = (result.content as { text: string }[])[0].text;
    return { failed: !!result.isError, text, data: result.isError ? undefined : JSON.parse(text) };
  };
}

describe("Wargame scheduling and persistence", () => {
  it("counts only semantic successes on the Board while retaining candidate process outcomes", async () => {
    const { create, finish, engine, game, home } = fixture();
    const { legion: { legionId } } = await create(3, 3);
    const statuses = ["partial", "blocked", "completed"] as const;
    statuses.forEach((status, index) => finish(legionId, index, {
      result: { status, summary: "Candidate report", changed_files: [], commands_run: [], blockers: [], next_steps: [] },
    }));
    await engine.reconcileWargame(legionId);
    expect(game(legionId).candidates.map(c => c.status)).toEqual(["completed", "completed", "completed"]);
    const signals = readBoardMessages(legionId, undefined, home).filter(m => m.kind === "completion");
    expect(signals.map(m => m.tags)).toEqual([["checkpoint"], ["checkpoint"], ["done"]]);
    expect(signals.map(m => m.text)).toEqual(statuses.map(status =>
      `[${status === "completed" ? "done" : "checkpoint"}] ${status} Candidate report`));
    expect(engine.getStatus(legionId).counts.doneCount).toBe(1);
  });

  it("pins one base and reserves two of four anonymous checkouts, advancing once per completion across engines", async () => {
    const { create, engine, run, home, repo, base, game, restart, finish } = fixture({ worktrees: true });
    const { legion, wargame } = await create(4, 2);
    const id = legion.legionId;
    expect(legion.kind).toBe("wargame");
    expect(wargame.config).toMatchObject({ maxConcurrency: 2, judge: true });
    expect(wargame.candidates.map(c => c.status)).toEqual(["running", "running", "queued", "queued"]);
    expect(run).toHaveBeenCalledTimes(2);
    commit(repo, "later", "new head\n");
    const first = finish(id, 0);
    await Promise.all([
      engine.completeWorkerTask(id, "cand-1", first),
      restart().completeWorkerTask(id, "cand-1", first),
      restart().reconcileWargame(id),
    ]);
    expect(run).toHaveBeenCalledTimes(3);
    expect(game(id).candidates.map(c => c.status)).toEqual(["completed", "running", "running", "queued"]);
    finish(id, 1, { status: "failed" });
    await restart().reconcileWargame(id);
    expect(run).toHaveBeenCalledTimes(4);
    expect(game(id).candidates.map(c => c.status)).toEqual(["completed", "failed", "running", "running"]);
    expect(readBoardMessages(id, undefined, home).filter(m => m.kind === "completion")).toHaveLength(2);
    const members = loadMembers(id, home).filter(m => m.role === "candidate");
    expect(members.map(m => m.name)).toEqual(["cand-1", "cand-2", "cand-3", "cand-4"]);
    expect(new Set(members.map(m => m.worktreePath)).size).toBe(4);
    for (const [i, member] of members.entries()) {
      const input = run.mock.calls[i][0];
      expect(input).toMatchObject({ worktree: true, baseRef: base, waitMs: 0, worktreeBranch: member.worktreeBranch });
      expect(member.worktreeBranch).toMatch(new RegExp("^marshai/wg-[a-f0-9]+-c" + (i + 1) + "$"));
      expect([member.name, member.worktreeBranch, member.worktreePath].join(" ")).not.toMatch(/codex|claude|antigravity|model-/i);
      expect(member.worktreePath).toBe(path.join(home, "worktrees", input.taskId!));
      expect(gitCmd(member.worktreePath!, "branch", "--show-current")).toBe(member.worktreeBranch);
      expect(gitCmd(member.worktreePath!, "rev-parse", "HEAD")).toBe(base);
      expect(input.prompt).toContain("Implement and verify the goal.");
      expect(input.prompt.replace(member.name, "")).not.toMatch(/@peers|cand-\d|model-|@all/);
      expect(input.extraEnv).toMatchObject({ MARSHAI_LEGION_ID: id, MARSHAI_MEMBER_NAME: member.name });
    }
  }, 15_000);

  it("counts startup claims against the default of three and recovers a failed launch without duplicate work", async () => {
    const { run, restart, create, game, finish } = fixture();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    run.mockImplementationOnce(async () => {
      await barrier;
      throw new Error("private startup details");
    });
    const creating = create(4);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    const id = run.mock.calls[0][0].extraEnv!.MARSHAI_LEGION_ID;
    expect(game(id).config.maxConcurrency).toBe(3);
    await restart().reconcileWargame(id);
    expect(run).toHaveBeenCalledTimes(3);
    release();
    await creating;
    expect(run).toHaveBeenCalledTimes(4);
    expect(game(id).candidates[0]).toMatchObject({ status: "failed", launchFailed: true });
    expect(JSON.stringify(restart().buildWargameMatrix(id))).not.toContain("private startup details");
    const failed = finish(id, 1, { status: "timed_out" });
    await restart().completeWorkerTask(id, "cand-2", failed);
    expect(game(id).candidates[1].status).toBe("timed_out");
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("rejects unsafe, cross-legion and malformed snapshots while legacy Missions need no Wargame state", async () => {
    const { home, repo, engine, create, run } = fixture();
    const mission = engine.createLegion({ title: "Legacy", cwd: repo }).legion;
    expect(loadWargame(mission.legionId, home)).toBeNull();
    expect(() => loadWargame("../escape", home)).toThrow(/Invalid/);
    await expect(create(4, 0)).rejects.toThrow();
    await expect(engine.createWargame({ cwd: repo, goal: "Try", candidates: ["missing-executor"] }))
      .rejects.toThrow(/Unknown executor/);
    expect(engine.listWargames()).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
    const { wargame } = await create();
    const id = wargame.legionId;
    const { wargamePath } = getLegionPaths(id, home);
    expect(() => saveWargame(mission.legionId, wargame, home)).toThrow(/Mismatched/);
    expect(() => saveWargame(id, { ...wargame, candidates: [wargame.candidates[0], wargame.candidates[0]] }, home)).toThrow();
    fs.writeFileSync(wargamePath, JSON.stringify({ ...wargame, legionId: mission.legionId }));
    expect(() => loadWargame(id, home)).toThrow(/Mismatched/);
    const outside = path.join(repo, "sentinel");
    fs.writeFileSync(outside, "untouched");
    fs.unlinkSync(wargamePath);
    fs.symlinkSync(outside, wargamePath);
    expect(() => loadWargame(id, home)).toThrow(/symlink/);
    expect(() => saveWargame(id, wargame, home)).toThrow(/symlink/);
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched");
  });

  it("runs real in-process workers with a private prompt and reuses the session and checkout on revision", async () => {
    const { home, repo, runner } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const resume = vi.spyOn(runner, "resume");
    const { legion: { legionId } } = await engine.createWargame({
      goal: "Implement.", cwd: repo, candidates: ["codex", "codex"], maxConcurrency: 1,
    });
    await engine.flushBackgroundWatchers();
    const before = loadWargame(legionId, home)!.candidates;
    expect(before.map(c => c.status)).toEqual(["completed", "completed"]);
    const first = loadTask(before[0].taskId!, home)!;
    const second = loadTask(before[1].taskId!, home)!;
    await engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "Fix edge cases" });
    await engine.flushBackgroundWatchers();
    const after = loadWargame(legionId, home)!.candidates;
    const revised = loadTask(after[0].taskId!, home)!;
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0][0]).toMatchObject({ taskId: first.taskId, sessionId: first.sessionId,
      prompt: expect.stringContaining("Fix edge cases") });
    expect(resume.mock.calls[0][0].prompt).not.toMatch(/cand-2|@peers/);
    expect(revised).toMatchObject({ kind: "resume", status: "completed", parentTaskId: first.taskId,
      sessionId: first.sessionId, worktreePath: first.worktreePath, worktreePathVerified: true });
    expect(after[1].taskId).toBe(second.taskId);
    await engine.completeWorkerTask(legionId, "cand-1", first);
    expect(loadWargame(legionId, home)!.candidates[0].taskId).toBe(revised.taskId);
    expect(engine.buildWargameMatrix(legionId).rows[0].files_changed).toBe(0);
  }, 15_000);
});

describe("Wargame Board and Matrix", () => {
  it("filters reads before limiting, isolates waits and completion events, and blocks direct and expanded broadcasts", async () => {
    const { engine, create, finish, run, home } = fixture();
    const { legion: { legionId } } = await create();
    const post = (author: string, text: string) => engine.postMessage({ legionId, author, text });
    await post("coordinator", "Welcome");
    await post("system", "Ready");
    await post("cand-1", "My update");
    await post("cand-2", "Private idea");
    await engine.completeWorkerTask(legionId, "cand-2", finish(legionId, 1, {
      result: { status: "completed", summary: "Private solution", changed_files: [], commands_run: [], blockers: [], next_steps: [] },
    }));
    const commander = engine.readBoard({ legionId });
    expect(commander.messages.map(m => m.text).join(" ")).toContain("Private solution");
    expect(commander.latestSeq).toBe(5);
    const call = await connect(engine);
    vi.stubEnv("MARSHAI_LEGION_ID", legionId);
    vi.stubEnv("MARSHAI_MEMBER_NAME", "cand-1");
    vi.spyOn(engine, "getSessionContext").mockReturnValue({ role: "executor", depth: 1, maxDepth: 1, taskId: "worker" });
    const board = (action: string, args: Record<string, unknown> = {}) => call(action, args, "marshai_board");
    const read = await board("read");
    expect(read.data.messages.map((m: { text: string }) => m.text)).toEqual(["Welcome", "Ready", "My update"]);
    expect(read.data.latestSeq).toBe(3);
    expect((await board("read", { limit: 1 })).data.messages[0].text).toBe("My update");
    expect((await board("read", { author: "cand-2" })).data.messages).toEqual([]);
    expect((await board("wait", { since_seq: 3, timeout_ms: 30 })).data)
      .toEqual({ messages: [], timedOut: true, latestSeq: 3 });
    const waiting = board("wait", { since_seq: 3, timeout_ms: 1000 });
    await post("cand-2", "More private work");
    await post("coordinator", "Visible");
    expect((await waiting).data).toMatchObject({ timedOut: false, messages: [{ text: "Visible" }] });
    for (const text of ["@cand-2 leak", "@ALL leak", "@cand leak", "@#main leak", "@#other leak"]) {
      expect((await board("post", { text, wake: true })).failed).toBe(true);
    }
    expect((await board("post", { text: "leak", author: "coordinator" })).failed).toBe(true);
    expect((await board("post", { text: "@coordinator question" })).data).toMatchObject({
      message: { author: "cand-1" }, recipients: ["coordinator"], woken: [],
    });
    expect(readBoardMessages(legionId, undefined, home).some(m => m.text.includes("leak"))).toBe(false);
    expect((await post("coordinator", "@all update")).woken).toEqual([]);
    expect(run).toHaveBeenCalledTimes(2);
    expect((await call("matrix", { legion_id: legionId })).failed).toBe(true);
    expect((await call("overview", { legion_id: legionId }, "marshai_mission")).failed).toBe(true);
  });

  it("compares committed, staged, working and untracked changes without returning any log text or attribution", async () => {
    const { create, engine, taskFor, finish, repo, home, base } = fixture({ worktrees: true });
    const { legion: { legionId } } = await create(3, 2);
    const dir = taskFor(legionId, 0).worktreePath!;
    commit(dir, "tracked", "keep\nnew\nextra\n");
    fs.appendFileSync(path.join(dir, "tracked"), "staged\n");
    gitCmd(dir, "add", "tracked");
    fs.appendFileSync(path.join(dir, "tracked"), "working\n");
    fs.writeFileSync(path.join(dir, "untracked"), "one\ntwo\n");
    commit(repo, "source-only", "independent change\n");
    const complete = finish(legionId, 0, {
      tokensUsed: 1234, durationMs: 2750, rawLastMessage: "SECRET RAW",
      result: {
        status: "partial", summary: "Implemented part.", changed_files: ["reported"],
        commands_run: [
          { command: "pnpm test", passed: true, notes: "SECRET NOTES" },
          { command: "test SECRET", passed: false, notes: "private" },
        ], blockers: [], next_steps: [],
      },
    });
    fs.writeFileSync(complete.logPath, "SECRET LOG");
    finish(legionId, 1, {
      status: "failed", error: "HTTP 429: rate_limit_exceeded SECRET", rawLastMessage: "SECRET OTHER",
      createdAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:02Z",
    });
    const matrix = engine.buildWargameMatrix(legionId);
    expect(matrix).toMatchObject({ legion_id: legionId, base_commit: base });
    expect(matrix.rows[0]).toEqual({
      candidate: "cand-1", task_id: complete.taskId, status: "completed", result: { status: "partial" },
      duration_ms: 2750, tokens_used: 1234, quota_hit: false, commands_run: { total: 2, passed: 1, failed: 1 },
      changed_files_count: 1, files_changed: 2, insertions: 6, deletions: 1, dirty_files: 2, summary: "Implemented part.",
    });
    expect(matrix.rows[1]).toMatchObject({
      status: "failed", result: null, quota_hit: true, duration_ms: 2000, summary: null, files_changed: 0, dirty_files: 0,
    });
    expect(matrix.rows[2]).toMatchObject({ status: "queued", task_id: null, duration_ms: null, dirty_files: null });
    const raw = JSON.stringify(matrix);
    expect(raw).not.toMatch(/raw_last_message|rawLastMessage|log_tail|logPath|SECRET|codex|claude|antigravity|model-|diff_text|verdict/);
    expect(raw).not.toContain(home);
    saveTask({ ...complete, worktreePath: repo }, home);
    expect(engine.buildWargameMatrix(legionId).rows[0]).toMatchObject({ files_changed: null, dirty_files: null });
  });

  it("counts more than 120 tracked edits and leaves incomplete Git totals unknown", async () => {
    const { engine, create, taskFor } = fixture({ immediate: true, worktrees: true });
    const { legion: { legionId } } = await create(1);
    const dir = taskFor(legionId, 0).worktreePath!;
    for (let i = 0; i < 125; i++) fs.writeFileSync(path.join(dir, "file-" + i), "a\nb\n");
    gitCmd(dir, "add", ".");
    const row = () => engine.buildWargameMatrix(legionId).rows[0];
    expect(row()).toMatchObject({ files_changed: 125, insertions: 250, deletions: 0, dirty_files: 125 });
    fs.writeFileSync(path.join(dir, "oversized"), Buffer.alloc(300_000, "a"));
    expect(row()).toMatchObject({ files_changed: null, insertions: null, deletions: null });
  });

  it("scopes list limits before slicing, reserves judge config, pins sandbox choices and blocks Mission mutations", async () => {
    const { home, engine, repo, run, finish, game, configPath } = fixture();
    const call = await connect(engine);
    const legacy = engine.createLegion({ title: "Legacy", cwd: repo }).legion;
    const cfg = getDefaultConfig();
    delete cfg.executors.codex.sandbox;
    saveConfig(cfg, configPath);
    const created = await call("create", {
      cwd: repo, goal: "Try", candidates: ["claude", { model: "alpha" }], max_concurrency: 1,
      judge: false, judges: ["codex-readonly", { executor: "claude", model: "judge" }],
    });
    expect(created.failed).toBe(false);
    const id = created.data.legion_id;
    const target = { legion_id: id };
    expect(created.data).toMatchObject({ judge: false, max_concurrency: 1, candidates: [
      { name: "cand-1", status: "running" }, { name: "cand-2", status: "queued" },
    ] });
    expect(created.text).not.toMatch(/verdict|codex|claude|alpha/);
    expect(game(id).config.judges).toEqual([{ executor: "codex-readonly" }, { executor: "claude", model: "judge" }]);
    expect((await call("list", { limit: 1 }, "marshai_mission")).data.legions)
      .toMatchObject([{ kind: "mission", legionId: legacy.legionId }]);
    expect((await call("list", { limit: 1 })).data.wargames).toMatchObject([{ kind: "wargame", legionId: id }]);
    expect((await call("status", { legion_id: legacy.legionId })).failed).toBe(true);
    expect((await call("kill", { ...target, name: "cand-1", force: true }, "marshai_mission")).failed).toBe(true);
    expect((await call("add", { ...target, name: "other", brief: "read" }, "marshai_mission")).failed).toBe(true);
    cfg.defaultExecutor = "claude";
    cfg.executors.codex.sandbox = "danger-full-access";
    saveConfig(cfg, configPath);
    finish(id, 0);
    expect((await call("status", target)).data.candidates[1].status).toBe("running");
    expect(run.mock.calls[1][0]).toMatchObject({ executor: "codex", model: "alpha", sandbox: "workspace-write" });
    expect((await call("matrix", target)).data.rows).toHaveLength(2);
    expect(loadWargame(legacy.legionId, home)).toBeNull();
  });
});

describe("Wargame decisions", () => {
  it("requires fail-closed approval for inherited and explicit unrestricted execution, revision and forced dismissal", async () => {
    const { repo, engine, run, resume, game, taskFor, configPath } = fixture({ immediate: true, worktrees: true });
    const cfg = getDefaultConfig();
    cfg.executors.claude.sandbox = "danger-full-access";
    saveConfig(cfg, configPath);
    const input = { cwd: repo, goal: "Goal", candidates: ["codex", "claude"], max_concurrency: 1 };
    const noPrompt = await connect(engine);
    expect((await noPrompt("create", input)).failed).toBe(true);
    expect((await noPrompt("create", { ...input, candidates: ["codex"], sandbox: "danger-full-access" })).failed).toBe(true);
    let approved = false;
    const confirm = vi.fn(async (_request: HighRiskConfirmationRequest) =>
      ({ allowed: true, source: approved ? "elicitation" as const : "skipped" as const }));
    const call = await connect(engine, { confirmHighRiskAction: confirm });
    expect((await call("create", input)).failed).toBe(true);
    expect(engine.listWargames()).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
    approved = true;
    const { data } = await call("create", input);
    const id = data.legion_id;
    const target = { legion_id: id, candidate: "cand-2" };
    expect(game(id).candidates[1].sandbox).toBe("danger-full-access");
    expect(data.judge).toBe(true);
    expect(run.mock.calls[1][0].sandbox).toBe("danger-full-access");
    const dir = taskFor(id, 1).worktreePath!;
    fs.writeFileSync(path.join(dir, "dirty"), "work");
    approved = false;
    expect((await call("revise", { ...target, feedback: "Change this" })).failed).toBe(true);
    expect(resume).not.toHaveBeenCalled();
    expect((await call("dismiss", { ...target, force: true })).failed).toBe(true);
    expect((await call("dismiss", target)).text).toMatch(/dirty/);
    expect(fs.existsSync(dir)).toBe(true);
    approved = true;
    expect((await call("revise", { ...target, feedback: "Change this" })).failed).toBe(false);
    expect(resume).toHaveBeenCalledTimes(1);
    expect((await call("dismiss", { ...target, force: true })).data).toMatchObject({
      candidate: "cand-2", status: "dismissed", worktreeCleaned: true,
    });
    expect(fs.existsSync(dir)).toBe(false);
    expect((await call("revise", { ...target, feedback: "again" })).failed).toBe(true);
    expect(confirm.mock.calls.every(([request]) => request.mode === "fail-closed")).toBe(true);
  }, 15_000);

  it("does not apply a delayed force approval to a replacement attempt", async () => {
    const { engine, create, taskFor } = fixture({ immediate: true, worktrees: true });
    const { legion: { legionId } } = await create(1);
    const first = taskFor(legionId, 0);
    const draft = path.join(first.worktreePath!, "draft");
    const call = await connect(engine, { confirmHighRiskAction: async () => {
      await engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "Update" });
      fs.writeFileSync(draft, "preserve");
      return { allowed: true, source: "elicitation" };
    } });
    const result = await call("dismiss", { legion_id: legionId, candidate: "cand-1", force: true });
    expect(result.failed).toBe(true);
    expect(result.text).toMatch(/changed while awaiting approval/);
    expect(taskFor(legionId, 0).taskId).not.toBe(first.taskId);
    expect(fs.readFileSync(draft, "utf8")).toBe("preserve");
  });

  it("protects active dirty work and frees a slot exactly once after a clean cancellation", async () => {
    const { engine, create, taskFor, run, cancel, game } = fixture({ worktrees: true });
    const { legion: { legionId } } = await create(3, 1);
    const first = taskFor(legionId, 0);
    const draft = path.join(first.worktreePath!, "draft");
    fs.writeFileSync(draft, "work");
    const dismiss = () => engine.dismissWargameCandidate({ legionId, candidate: "cand-1" });
    await expect(dismiss()).rejects.toThrow(/dirty/);
    expect(cancel).not.toHaveBeenCalled();
    fs.unlinkSync(draft);
    await expect(dismiss()).resolves.toMatchObject({ status: "dismissed", worktreeCleaned: true });
    expect(cancel).toHaveBeenCalledWith(first.taskId);
    expect(fs.existsSync(first.worktreePath!)).toBe(false);
    await engine.completeWorkerTask(legionId, "cand-1", taskFor(legionId, 0));
    expect(game(legionId).candidates.map(c => c.status)).toEqual(["dismissed", "running", "queued"]);
    expect(run).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("merges the previewed candidate only after approval and dismisses only safe checkouts", async () => {
    const { create, engine, taskFor, home, repo, base, game } = fixture({ immediate: true, worktrees: true });
    const { legion: { legionId } } = await create(3);
    const [winner, clean, dirty] = [0, 1, 2].map(i => taskFor(legionId, i).worktreePath!);
    const head = commit(winner, "winner", "chosen\n");
    commit(clean, "other", "alternate\n");
    fs.writeFileSync(path.join(dirty, "draft"), "preserve");
    const args = { legion_id: legionId, candidate: "cand-1", mode: "merge", strategy: "ff", dismiss_others: true };
    const noPrompt = await connect(engine);
    expect((await noPrompt("promote", { ...args, confirm: true })).failed).toBe(true);
    expect(gitCmd(repo, "rev-parse", "HEAD")).toBe(base);
    expect(fs.existsSync(clean)).toBe(true);
    let held: string | undefined;
    const confirm = vi.fn(async () => {
      held = activeWorktreeLease(winner, home);
      return { allowed: true, source: "elicitation" as const };
    });
    const call = await connect(engine, { confirmHighRiskAction: confirm });
    const promoted = await call("promote", args);
    expect(promoted.data).toMatchObject({
      mode: "merge", promoted: true, head_commit: head, preview_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      dismissed: ["cand-2"], retained: [{ candidate: "cand-3", reason: expect.stringContaining("dirty") }],
    });
    expect(held).toBe("promote");
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ mode: "fail-closed", message: expect.stringContaining(head) }));
    expect(activeWorktreeLease(winner, home)).toBeUndefined();
    expect(gitCmd(repo, "rev-parse", "HEAD")).toBe(head);
    expect(fs.existsSync(clean)).toBe(false);
    expect(fs.readFileSync(path.join(dirty, "draft"), "utf8")).toBe("preserve");
    expect(game(legionId).candidates.map(c => c.status)).toEqual(["promoted", "dismissed", "completed"]);
    expect(loadMembers(legionId, home).find(m => m.name === "cand-2")).toMatchObject({ worktreePath: null, status: "killed" });
    expect((await call("promote", args)).failed).toBe(true);
  }, 15_000);

  it("fails closed on declined or stale PR previews, then pushes the exact approved branch to a local bare remote", async () => {
    const { create, engine, taskFor, home, repo, base, game } = fixture({ immediate: true, worktrees: true });
    const { legion: { legionId } } = await create(1);
    const dir = taskFor(legionId, 0).worktreePath!;
    commit(dir, "solution", "candidate\n");
    const remote = path.join(home, "origin.git");
    gitCmd(repo, "init", "--bare", "-q", remote);
    gitCmd(repo, "remote", "add", "origin", remote);
    const args = { legion_id: legionId, candidate: "cand-1", mode: "pr" };
    let change = true;
    let allowed = false;
    const call = await connect(engine, { confirmHighRiskAction: async request => {
      expect(request.mode).toBe("fail-closed");
      if (allowed && change) commit(dir, "late", "late\n");
      return { allowed, source: "elicitation" };
    } });
    expect((await call("promote", args)).failed).toBe(true);
    allowed = true;
    expect((await call("promote", args)).text).toMatch(/stale preview/i);
    expect(gitCmd(remote, "branch")).toBe("");
    expect(game(legionId).candidates[0].status).toBe("completed");
    change = false;
    const head = gitCmd(dir, "rev-parse", "HEAD");
    const branch = game(legionId).candidates[0].worktreeBranch;
    const promoted = await call("promote", args);
    expect(promoted.data).toMatchObject({ promoted: true, mode: "pr", branch, head_commit: head });
    expect(gitCmd(remote, "rev-parse", "refs/heads/" + branch)).toBe(head);
    expect(gitCmd(repo, "rev-parse", "HEAD")).toBe(base);
    expect(engine.getWargameStatus(legionId).legion).toMatchObject({
      status: "finished",
      outcome: "completed",
    });
  }, 15_000);

  it("refuses active leases, index locks and redirected candidate paths, even for forced cleanup", async () => {
    const { engine, create, home, taskFor, game, resume } = fixture({ immediate: true, worktrees: true });
    const { legion: { legionId } } = await create();
    const target = { legionId, candidate: "cand-1" };
    const first = taskFor(legionId, 0);
    const dir = first.worktreePath!;
    const lease = acquireWorktreeLease({ worktreePath: dir, role: "human", marshaiHome: home });
    try {
      await expect(engine.reviseWargameCandidate({ ...target, feedback: "Again" })).rejects.toThrow(/lease/);
      await expect(engine.promoteWargameCandidate({ ...target, mode: "merge" })).rejects.toThrow(/lease/);
      await expect(engine.dismissWargameCandidate({ ...target, force: true })).rejects.toThrow(/leased/);
      expect(resume).not.toHaveBeenCalled();
    } finally {
      lease.release();
    }
    const lock = path.join(gitCmd(dir, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lock, "");
    await expect(engine.dismissWargameCandidate({ ...target, force: true })).rejects.toThrow(/index_locked/);
    fs.unlinkSync(lock);
    const other = taskFor(legionId, 1).worktreePath!;
    saveTask({ ...first, worktreePath: other }, home);
    await expect(engine.dismissWargameCandidate({ ...target, force: true })).rejects.toThrow(/verified/);
    expect(fs.existsSync(other)).toBe(true);
    expect(game(legionId).candidates[0].status).toBe("completed");
    saveTask(first, home);
    expect(await engine.dismissWargameCandidate(target)).toMatchObject({ status: "dismissed", worktreeCleaned: true });
    expect(fs.existsSync(dir)).toBe(false);
  }, 15_000);

  it("queues a private revision behind an occupied slot and permits dismissal before first launch", async () => {
    const { create, engine, game, run, resume, finish, restart, home } = fixture({ worktrees: true });
    const { legion: { legionId } } = await create(3, 1);
    await engine.completeWorkerTask(legionId, "cand-1", finish(legionId, 0, { durationMs: 123, tokensUsed: 777 }));
    const revision = await engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "secret feedback" });
    expect(revision.wargame.candidates.map(c => c.status)).toEqual(["queued", "running", "queued"]);
    expect(engine.buildWargameMatrix(legionId).rows[0]).toMatchObject({
      task_id: null, status: "queued", duration_ms: null, tokens_used: null, result: null,
    });
    expect(resume).not.toHaveBeenCalled();
    await engine.dismissWargameCandidate({ legionId, candidate: "cand-3" });
    expect(run).toHaveBeenCalledTimes(2);
    await restart().completeWorkerTask(legionId, "cand-2", finish(legionId, 1));
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0][0].prompt).toContain("secret feedback");
    expect(game(legionId).candidates.map(c => c.status)).toEqual(["running", "completed", "dismissed"]);
    expect(JSON.stringify(readBoardMessages(legionId, undefined, home))).not.toContain("secret feedback");
  });

  it("keeps failed resume attempts distinct from the prior results and permits a retry", async () => {
    const { create, engine, taskFor, resume, game, finish } = fixture({ immediate: true, worktrees: true });
    const { legion: { legionId } } = await create(1);
    const parent = finish(legionId, 0, { tokensUsed: 123, durationMs: 456 });
    const target = { legionId, candidate: "cand-1", feedback: "Improve it" };
    resume.mockRejectedValueOnce(new Error("private startup details"));
    await engine.reviseWargameCandidate(target);
    expect(engine.buildWargameMatrix(legionId).rows[0]).toMatchObject({
      status: "failed", launch_failed: true, task_id: null, duration_ms: null, tokens_used: null, files_changed: 0,
    });
    await engine.reviseWargameCandidate(target);
    expect(game(legionId).candidates[0].status).toBe("completed");
    expect(taskFor(legionId, 0).parentTaskId).toBe(parent.taskId);
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it("never claims a separate resume of the same parent after a revision fails to launch", async () => {
    const { create, engine, taskFor, resume, game, home, cancel } = fixture({ immediate: true, worktrees: true });
    const { legion: { legionId } } = await create(1);
    const parent = taskFor(legionId, 0);
    const id = createTaskId();
    resume.mockImplementationOnce(async () => {
      saveTask({
        ...parent, kind: "resume", taskId: id, parentTaskId: parent.taskId, status: "running",
        promptPreview: "Independent Commander follow-up", createdAt: new Date().toISOString(),
      }, home);
      throw new Error("Worktree lease already held by agent.");
    });
    await engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "Private update" });
    expect(game(legionId).candidates[0]).toMatchObject({ status: "failed", launchFailed: true, taskId: parent.taskId });
    expect(loadMembers(legionId, home).find(m => m.name === "cand-1")?.taskIds).toEqual([parent.taskId]);
    await expect(engine.dismissWargameCandidate({ legionId, candidate: "cand-1" })).rejects.toThrow(/task_running/);
    expect(cancel).not.toHaveBeenCalled();
    expect(loadTask(id, home)?.status).toBe("running");
  });

  it("recovers only the matching revision if the host loses the supervisor reply", async () => {
    const { create, engine, taskFor, resume, home, game } = fixture({ immediate: true, worktrees: true });
    const { legion: { legionId } } = await create(1);
    const parent = taskFor(legionId, 0);
    const id = createTaskId();
    resume.mockImplementationOnce(async input => {
      const child = { ...parent, kind: "resume" as const, parentTaskId: parent.taskId, createdAt: new Date().toISOString() };
      saveTask({ ...child, taskId: id, promptPreview: derivePromptPreview(input.prompt) }, home);
      saveTask({ ...child, taskId: createTaskId(), promptPreview: "Other task", createdAt: new Date(Date.now() + 1).toISOString() }, home);
      throw new Error("Supervisor reply interrupted.");
    });
    await engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "Private update" });
    expect(game(legionId).candidates[0]).toMatchObject({ status: "completed", taskId: id });
    expect(readBoardMessages(legionId, undefined, home).map(m => m.taskId)).toEqual([parent.taskId, id]);
  });

  it("recovers a slot if startup rolls back provisional task metadata after the launcher exits", async () => {
    const { create, engine, restart, home, taskFor, game, run } = fixture({ worktrees: true });
    const { legion: { legionId } } = await create(2, 1);
    const first = taskFor(legionId, 0);
    const lease = acquireWorktreeLease({ worktreePath: first.worktreePath!, role: "agent", marshaiHome: home });
    try {
      fs.unlinkSync(getTaskPaths(first.taskId, home).metaPath);
      await restart().reconcileWargame(legionId);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      lease.release();
    }
    await restart().reconcileWargame(legionId);
    expect(run).toHaveBeenCalledTimes(2);
    expect(game(legionId).candidates.map(c => c.status)).toEqual(["failed", "running"]);
    await expect(engine.dismissWargameCandidate({ legionId, candidate: "cand-1" }))
      .resolves.toMatchObject({ worktreeCleaned: true });
  });

  it("dismisses a verified setup checkout after a crash before task metadata, preserving lease and Git guards", async () => {
    const { create, engine, run, game, home, repo, base } = fixture();
    run.mockImplementationOnce(async input => {
      createManagedWorktree(repo, input.taskId!, home, { branchName: input.worktreeBranch, baseRef: input.baseRef });
      throw new Error("Supervisor exited during worktree setup.");
    });
    const { legion: { legionId } } = await create(1);
    const item = game(legionId).candidates[0];
    const dir = path.join(home, "worktrees", item.worktreeTaskId!);
    const dismiss = (force = false) => engine.dismissWargameCandidate({ legionId, candidate: item.name, force });
    expect(item).toMatchObject({ status: "failed", launchFailed: true });
    expect(loadTask(item.taskId!, home)).toBeNull();
    const lease = acquireWorktreeLease({ worktreePath: dir, role: "human", marshaiHome: home });
    try {
      await expect(dismiss(true)).rejects.toThrow(/leased/);
    } finally {
      lease.release();
    }
    gitCmd(dir, "switch", "-qc", "unexpected-branch");
    await expect(dismiss(true)).rejects.toThrow(/verified/);
    gitCmd(dir, "switch", "-q", item.worktreeBranch);
    commit(dir, "changed", "keep");
    await expect(dismiss(true)).rejects.toThrow(/verified/);
    gitCmd(dir, "reset", "--soft", base);
    await expect(dismiss()).rejects.toThrow(/dirty/);
    gitCmd(dir, "restore", "--staged", "changed");
    fs.unlinkSync(path.join(dir, "changed"));
    await expect(dismiss()).resolves.toMatchObject({ status: "dismissed", worktreeCleaned: true });
    expect(fs.existsSync(dir)).toBe(false);
    expect(engine.getWargameStatus(legionId).legion).toMatchObject({
      status: "finished",
      outcome: "cancelled",
    });
    expect(engine.buildOverview(legionId).progressPct).toBeLessThan(100);
  }, 15_000);
});

const startupMs = 15_000;

it.runIf(process.platform !== "win32")("advances a detached Wargame after the Commander exits and omits collaborative prompt headers", async () => {
  const home = fs.realpathSync.native(makeTempDir("marshai-wg-detached-"));
  const { repo } = createRepo();
  const cfg = getDefaultConfig();
  const worker = `
    const fs = require("node:fs"), path = require("node:path");
    const name = process.env.MARSHAI_MEMBER_NAME;
    const root = process.env.FIXTURE_ROOT;
    fs.writeFileSync(path.join(root, name + ".started"), JSON.stringify({
      prompt: process.argv[1], id: process.env.MARSHAI_TASK_ID, legion: process.env.MARSHAI_LEGION_ID,
    }));
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(root, name + ".release"))) return;
      clearInterval(timer);
      process.stdout.write(JSON.stringify({ session_id: name, structured_output: {
        status: "completed", summary: "Done", blockers: [], commands_run: [], changed_files: [], next_steps: [],
      }}));
    }, 25);
  `;
  cfg.executors.fixture = {
    adapter: "custom", command: process.execPath, runArgs: ["-e", worker, "{{prompt}}"],
    enabled: true, useOutputSchema: false, sandbox: "workspace-write", env: { FIXTURE_ROOT: home },
  };
  // The first worker stays parked through Commander exit, both initial starts and its sibling's replacement.
  cfg.defaultTimeoutMs = 5 * startupMs;
  saveConfig(cfg, path.join(home, "config.json"));
  const commander = `
    import { LegionEngine } from "./src/legion/engine.ts";
    import { TaskRunner } from "./src/runner.ts";
    const [marshaiHome, cwd] = process.argv.slice(1);
    const runner = new TaskRunner({ marshaiHome, supervision: "dispatch" });
    const engine = new LegionEngine({ marshaiHome, runner });
    const { wargame } = await engine.createWargame({
      goal: "Independent work", cwd, candidates: Array(4).fill("fixture"), maxConcurrency: 2,
    });
    process.stdout.write(wargame.legionId);
  `;
  const release = (n: number) => fs.writeFileSync(path.join(home, "cand-" + n + ".release"), "");
  const started = (n: number) => path.join(home, "cand-" + n + ".started");
  try {
    const { stdout: id } = await promisify(execFile)(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e", commander, home, repo,
    ], { encoding: "utf8", timeout: 2 * startupMs });
    const game = () => loadWargame(id, home)!;
    const statuses = () => game().candidates.map(c => c.status);
    expect(statuses()).toEqual(["running", "running", "queued", "queued"]);
    // A supervisor can report running before the executor has entered its release loop.
    await vi.waitFor(() => {
      expect(fs.existsSync(started(1))).toBe(true);
      expect(fs.existsSync(started(2))).toBe(true);
    }, { timeout: startupMs });
    expect(fs.existsSync(started(3))).toBe(false);
    expect(fs.existsSync(started(4))).toBe(false);
    release(2);
    await vi.waitFor(() => expect(fs.existsSync(started(3))).toBe(true), { timeout: startupMs });
    expect(fs.existsSync(started(4))).toBe(false);
    release(1);
    await vi.waitFor(() => expect(fs.existsSync(started(4))).toBe(true), { timeout: startupMs });
    release(3);
    release(4);
    await vi.waitFor(() => expect(statuses()).toEqual(Array(4).fill("completed")), { timeout: startupMs });
    expect(listTasks(10, home)).toHaveLength(4);
    for (const [i, candidate] of game().candidates.entries()) {
      const output = JSON.parse(fs.readFileSync(started(i + 1), "utf8"));
      expect(output).toMatchObject({ id: candidate.taskId, legion: id });
      expect(output.prompt).toContain("@coordinator");
      expect(output.prompt.replaceAll(candidate.name, "")).not.toMatch(/@peers|cand-\d|@all/);
      expect(loadTask(candidate.taskId!, home)).toMatchObject({ detached: true, worktreePathVerified: true });
    }
    expect(readBoardMessages(id, undefined, home)).toHaveLength(4);
  } finally {
    for (let i = 1; i <= 4; i++) release(i);
  }
}, 7 * startupMs);
