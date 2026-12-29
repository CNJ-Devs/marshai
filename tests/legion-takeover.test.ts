import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { newDagNode } from "../src/legion/dag.js";
import { LegionEngine } from "../src/legion/engine.js";
import { detectLegionStall } from "../src/legion/monitor.js";
import {
  getLegionPaths, loadMembers, loadWargameVerdict, readBoardMessages, saveDag, saveMembers,
} from "../src/legion/store.js";
import { registerLegionTools } from "../src/legion/tools.js";
import type { LegionMember } from "../src/legion/types.js";
import { TaskRunner } from "../src/runner.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { createTaskId, getTaskPaths, loadTask, saveTask } from "../src/store.js";
import { getHumanTakeover, resumeHumanTakeover, startHumanTakeover } from "../src/takeover.js";
import type { StructuredTaskResult, TaskRecord } from "../src/types.js";
import { startDashboardHttpServer } from "../src/ui/http-server.js";
import { registerDashboardMcpApp } from "../src/ui/mcp-app.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import { acquireWorktreeLease, inspectWorktreeLease } from "../src/worktree-lease.js";
import { createManagedWorktree } from "../src/worktree.js";
import { createTempTracker, gitCmd, initRepo, setupWorktreeRunner } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

function blocked(summary = "Which branch should I use?"): StructuredTaskResult {
  return { status: "blocked", summary, commands_run: [], changed_files: [], blockers: [], next_steps: [] };
}

function record(home: string, cwd: string, fields: Partial<TaskRecord> = {}): TaskRecord {
  const taskId = fields.taskId ?? createTaskId();
  const { logPath, outputPath } = getTaskPaths(taskId, home);
  const now = new Date().toISOString();
  const task: TaskRecord = {
    taskId, kind: "run", status: "running", executor: "codex", adapter: "codex",
    detached: true, ownerPid: process.pid, sessionId: "worker-session",
    cwd, logPath, outputPath, createdAt: now, updatedAt: now, ...fields,
  };
  saveTask(task, home);
  return task;
}

function dashboard(home: string, legionEngine?: LegionEngine, mode: "mcp" | "http" = legionEngine ? "mcp" : "http") {
  return new MarshaiDashboardService({
    mode, marshaiHome: home, legionEngine, editorSchemeFn: () => "vscode", runtimeInfoFn: inspectServerRuntime,
    allowMutations: !!legionEngine,
  });
}

function fixture() {
  const home = fs.realpathSync.native(makeTempDir("marshai-human-"));
  const cwd = fs.realpathSync.native(makeTempDir("marshai-repo-"));
  initRepo(cwd);
  saveConfig(getDefaultConfig(), path.join(home, "config.json"));
  const runner = new TaskRunner({ marshaiHome: home, env: {} });
  const run = vi.spyOn(runner, "run").mockImplementation(async params =>
    record(home, params.cwd, { taskId: params.taskId ?? createTaskId() }));
  const resume = vi.spyOn(runner, "resume").mockImplementation(async params =>
    record(home, cwd, { kind: "resume", parentTaskId: params.taskId, sessionId: params.sessionId }));
  const restart = () => new LegionEngine({ marshaiHome: home, runner });
  const engine = restart();
  const { legion: { legionId } } = engine.createLegion({ title: "Handoffs", cwd });
  const target = { legionId, name: "builder" };
  const add = async () => (await engine.addWorker({ ...target, brief: "Build it.", channels: ["build"] })).tasks[0];
  const member = () => loadMembers(legionId, home).find(m => m.name === target.name)!;
  const edit = (fields: Partial<LegionMember>) => saveMembers(legionId, loadMembers(legionId, home).map(m =>
    m.name === target.name ? { ...m, ...fields } : m), home);
  const finish = async (task: TaskRecord, fields: Partial<TaskRecord> = {}) => {
    const final = record(home, cwd, { ...task, status: "completed", ...fields });
    await engine.completeWorkerTask(legionId, target.name, final);
    return final;
  };
  const board = () => readBoardMessages(legionId, undefined, home);
  const wake = (text: string) => engine.postMessage({ legionId, author: "coordinator", text, wake: true });
  const addDag = async () => {
    const dag = await engine.addDagNodes({ legionId, nodes: [
      { id: "build", memberName: target.name, brief: "Build" },
      { id: "test", brief: "Test", dependsOn: ["build"] },
    ] });
    return loadTask(dag.nodes[0].taskId!, home)!;
  };
  return { home, cwd, runner, run, resume, engine, restart, legionId, target, add, member, edit, finish, board, wake, addDag };
}

describe("Mission workers waiting for human input", () => {
  it.each([
    [{ result: blocked() }, "inline_reply", "blocked"],
    [{ rawLastMessage: "Please confirm the destination." }, "inline_reply", "confirmation_required"],
    [{ status: "failed", error: "HTTP 401 Unauthorized" }, "lightweight_auth_trust", "needs_auth"],
    [{ result: blocked("Do you trust this folder?") }, "lightweight_auth_trust", "workspace_trust"],
  ] as const)("persists %s across restarts and notifies only the coordinator", async (fields, tier, reasonCode) => {
    const { home, restart, engine, target, add, member, finish, board, wake, run, resume } = fixture();
    const final = await finish(await add(), fields);
    expect(member()).toMatchObject({ status: "waiting_for_human", lastTaskId: final.taskId });
    expect(member().currentTaskId).toBeUndefined();
    expect(getHumanTakeover(final.taskId, home)).toMatchObject({ tier, reasonCode, status: "waiting_for_human" });
    await restart().completeWorkerTask(target.legionId, target.name, final);
    expect(board().filter(m => m.kind === "takeover")).toEqual([expect.objectContaining({
      author: target.name, channel: "build", mentions: ["coordinator"], taskId: final.taskId,
      text: expect.stringContaining("@coordinator"),
    })]);
    expect(board().some(m => m.tags.includes("done"))).toBe(false);
    const overview = restart().buildOverview(target.legionId);
    expect(overview.counts).toMatchObject({ waitingForHuman: 1, waiting: 0, stopped: 0, working: 0 });
    expect(overview.humanInterventions).toEqual([expect.objectContaining({
      member: target.name, taskId: final.taskId, tier, reasonCode, activeTakeover: true,
    })]);
    for (const text of ["@builder proceed", "@all proceed", "@#build proceed"]) {
      expect((await wake(text)).woken).toEqual([]);
    }
    await expect(engine.switchModel({ ...target, model: "other", wake: true })).rejects.toThrow(/resume/i);
    await expect(engine.steerMember({ ...target, instruction: "Continue" })).rejects.toThrow(/resume/i);
    expect(run).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it("covers immediate add and wake outcomes, including answers that arrive before a delayed completion", async () => {
    const { home, cwd, add, member, engine, target, resume, run, wake, board } = fixture();
    run.mockResolvedValueOnce(record(home, cwd, { status: "completed", detached: false, result: blocked() }));
    const task = await add();
    expect(member().status).toBe("waiting_for_human");
    const released = await engine.resumeMemberTakeover({ ...target, continueRun: false });
    expect(released).toMatchObject({ takeover: { status: "resumed" }, member: { status: "waiting" } });
    expect(released.task).toBeUndefined();
    await engine.completeWorkerTask(target.legionId, target.name, task);
    expect(getHumanTakeover(task.taskId, home)?.status).toBe("resumed");
    expect(member().status).toBe("waiting");
    expect(resume).not.toHaveBeenCalled();
    const next = record(home, cwd, { status: "failed", detached: false, error: "Sign in required" });
    resume.mockResolvedValueOnce(next);
    expect((await wake("@builder resume")).woken).toEqual(["builder"]);
    expect(member()).toMatchObject({ status: "waiting_for_human", lastTaskId: next.taskId });
    expect(getHumanTakeover(next.taskId, home)?.reasonCode).toBe("needs_auth");
    expect(board().filter(m => m.kind === "takeover")).toHaveLength(3);
  });

  it("repairs a missing prompt record on replay without letting a stale completion lift the hold", async () => {
    const { home, cwd, restart, target, add, finish, member, board } = fixture();
    const task = await finish(await add(), { result: blocked() });
    fs.unlinkSync(path.join(home, "takeovers", task.taskId + ".json"));
    await restart().completeWorkerTask(target.legionId, target.name, task);
    expect(getHumanTakeover(task.taskId, home)?.status).toBe("waiting_for_human");
    const stale = record(home, cwd, { status: "completed" });
    await restart().completeWorkerTask(target.legionId, target.name, stale);
    expect(member()).toMatchObject({ status: "waiting_for_human", lastTaskId: task.taskId });
    expect(board().map(m => m.kind)).toEqual(["brief", "takeover"]);
  });

  it("respects member-only holds and historical active records even with stale member metadata", async () => {
    const { home, cwd, target, engine, run, resume, add, finish, edit, wake, member } = fixture();
    const task = await finish(await add());
    edit({ status: "waiting_for_human" });
    expect((await wake("@builder now")).woken).toEqual([]);
    const older = record(home, cwd, { status: "completed", sessionId: "prior-session" });
    await startHumanTakeover({ taskId: older.taskId, tier: "inline_reply", marshaiHome: home });
    edit({ status: "waiting", taskIds: [older.taskId, task.taskId] });
    expect((await wake("@all now")).woken).toEqual([]);
    await expect(engine.switchModel({ ...target, model: "other" })).rejects.toThrow(/resume/i);
    const result = await engine.resumeMemberTakeover({ ...target, continueRun: false });
    expect(result.takeover.taskId).toBe(older.taskId);
    expect(member()).toMatchObject({ status: "waiting", lastTaskId: task.taskId, sessionId: task.sessionId });
    expect(run).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it("does not flag an old silent worker, mention or wait while the member is waiting for a human", async () => {
    const { home, engine, target, add, member, finish, wake, board } = fixture();
    await finish(await add(), { result: blocked() });
    await wake("@builder respond");
    const members = loadMembers(target.legionId, home);
    const check = (status: LegionMember["status"]) => detectLegionStall({
      members: members.map(m => m.name === member().name ? { ...m, status } : m),
      messages: board(), marshaiHome: home, nowMs: Date.now() + 3_600_000,
    }).filter(f => f.member === target.name).map(f => f.kind);
    expect(check("waiting_for_human")).toEqual([]);
    expect(check("working")).toContain("silent_working");
    expect(check("waiting")).toEqual(["unanswered_mention", "stuck_wait"]);
    expect(engine.getStatus(target.legionId).counts.waitingForHuman).toBe(1);
  });
});

describe("DAG intervention policy", () => {
  it("does not allow an executor below the depth cap to answer a prompt by retrying", async () => {
    const { home, legionId, engine, runner, addDag, finish, run, member } = fixture();
    const task = await finish(await addDag(), { result: blocked() });
    vi.spyOn(runner, "getSessionContext").mockReturnValue({ role: "executor", depth: 1, maxDepth: 3, taskId: "worker" });
    await expect(engine.retryDagNode({ legionId, nodeId: "build" })).rejects.toThrow(/Commander/);
    expect(getHumanTakeover(task.taskId, home)?.status).toBe("waiting_for_human");
    expect(member().status).toBe("waiting_for_human");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("uses explicit retry to resolve only an inline reply (missing record=%s)", async missing => {
    const { home, legionId, engine, restart, addDag, finish, run, member, board } = fixture();
    const task = await finish(await addDag(), { rawLastMessage: "Please confirm the destination." });
    expect(engine.getDagStatus(legionId).nodes.map(n => n.status)).toEqual(["blocked", "paused_upstream"]);
    expect(member().status).toBe("waiting_for_human");
    expect(board().map(m => m.kind)).toEqual(["completion", "stall"]);
    expect(board()[0].mentions).toEqual(["coordinator"]);
    expect(getHumanTakeover(task.taskId, home)?.tier).toBe("inline_reply");
    if (missing) fs.unlinkSync(path.join(home, "takeovers", task.taskId + ".json"));
    const retried = await restart().retryDagNode({ legionId, nodeId: "build" });
    expect(retried.nodes[0]).toMatchObject({ status: "running", attempt: 2 });
    expect(getHumanTakeover(task.taskId, home)?.status).toBe(missing ? undefined : "resumed");
    expect(member().status).toBe("working");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("publishes only after DAG and member writes, then repairs a missing prompt without new messages", async () => {
    const { home, legionId, restart, addDag, finish, board, member } = fixture();
    const { dagPath } = getLegionPaths(legionId, home);
    const task = await addDag();
    const rename = fs.renameSync;
    const failure = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === dagPath) throw new Error("DAG write fault");
      rename(from, to);
    });
    await expect(finish(task, { result: blocked() })).rejects.toThrow("DAG write fault");
    failure.mockRestore();
    expect(member().status).toBe("waiting_for_human");
    expect(getHumanTakeover(task.taskId, home)).toBeNull();
    await restart().reconcileDag(legionId);
    expect(getHumanTakeover(task.taskId, home)?.status).toBe("waiting_for_human");
    fs.unlinkSync(path.join(home, "takeovers", task.taskId + ".json"));
    await restart().reconcileDag(legionId);
    expect(getHumanTakeover(task.taskId, home)?.status).toBe("waiting_for_human");
    expect(board().map(m => m.kind)).toEqual(["completion", "stall"]);
  });

  it.each(["needs_auth", "workspace_trust", "deep_takeover"])("requires explicit release before a %s retry", async tier => {
    const { home, legionId, target, engine, addDag, finish, run, member } = fixture();
    const task = await finish(await addDag(), {
      status: "failed", error: tier === "workspace_trust" ? "Workspace trust required" : "Login required",
    });
    if (tier === "deep_takeover") await engine.takeOverMember(target);
    expect(member().status).toBe("waiting_for_human");
    expect(getHumanTakeover(task.taskId, home)?.reasonCode).toBe(tier === "deep_takeover" ? "human_takeover" : tier);
    const retry = () => engine.retryDagNode({ legionId, nodeId: "build" });
    await expect(retry()).rejects.toThrow(/resume/i);
    expect(run).toHaveBeenCalledTimes(1);
    expect(engine.getDagStatus(legionId).nodes[0]).toMatchObject({ status: "failed", attempt: 1 });
    await engine.resumeMemberTakeover({ ...target, continueRun: false });
    await retry();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps unattended pending and replay dispatches blocked by member state, a record or a lease", async () => {
    const { home, cwd, target, engine, legionId, add, finish, run, edit, member, wake } = fixture();
    const task = await finish(await add());
    const node = newDagNode({ id: "build", memberName: target.name, brief: "Build", cwd });
    const reconcile = () => engine.reconcileDag(legionId);
    saveDag(legionId, { legionId, nodes: [node], updatedAt: task.updatedAt }, home);
    edit({ dagNodeId: node.id, status: "waiting_for_human" });
    expect((await reconcile()).nodes[0]).toMatchObject({ status: "pending", attempt: 0 });
    edit({ status: "stopped" });
    await startHumanTakeover({ taskId: task.taskId, tier: "inline_reply", marshaiHome: home });
    expect((await reconcile()).nodes[0].status).toBe("pending");
    await resumeHumanTakeover({ taskId: task.taskId, marshaiHome: home });
    const { worktreePath } = createManagedWorktree(cwd, task.taskId, home);
    const lease = acquireWorktreeLease({ worktreePath, marshaiHome: home, role: "human", persistent: true });
    try {
      edit({ worktreePath, dagNodeId: undefined });
      for (const text of ["@all go", "@builder go"]) expect((await wake(text)).woken).toEqual([]);
      await expect(engine.switchModel({ ...target, model: "other" })).rejects.toThrow(/resume/i);
      edit({ dagNodeId: node.id });
      expect((await reconcile()).nodes[0].status).toBe("pending");
      saveDag(legionId, { legionId, updatedAt: task.updatedAt, nodes: [{
        ...node, status: "dispatching", taskId: createTaskId(), attempt: 1,
      }] }, home);
      expect((await reconcile()).nodes[0].status).toBe("dispatching");
      expect(member().status).toBe("stopped");
      expect(run).toHaveBeenCalledTimes(1);
      lease.assertHeld();
    } finally {
      lease.release();
    }
    expect((await reconcile()).nodes[0].status).toBe("running");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each(["reservation", "launch"])("defers without a false failure if a human wins the lease at %s", async when => {
    const { home, cwd, legionId, engine, restart, target, run, board, member } = fixture();
    const { worktreePath } = createManagedWorktree(cwd, createTaskId(), home);
    const { dagPath } = getLegionPaths(legionId, home);
    const reserve = () => acquireWorktreeLease({ worktreePath, marshaiHome: home, role: "human", persistent: true });
    let lease: ReturnType<typeof reserve> | undefined;
    const rename = fs.renameSync;
    const write = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (when === "reservation" && !lease && to === dagPath && engine.getDagStatus(legionId).nodes[0].dispatchOwner) {
        lease = reserve();
      }
    });
    if (when === "launch") run.mockImplementationOnce(async () => {
      lease = reserve();
      acquireWorktreeLease({ worktreePath, marshaiHome: home, role: "agent" });
      throw new Error("Expected the agent lease to be refused.");
    });
    let taskId: string | undefined;
    try {
      const dag = await engine.addDagNodes({ legionId, nodes: [
        { id: "build", memberName: target.name, brief: "Build", cwd: worktreePath },
        { id: "test", brief: "Test", dependsOn: ["build"] },
      ] });
      taskId = dag.nodes[0].taskId;
      expect(taskId).toBeTruthy();
      expect(dag.nodes.map(n => n.status)).toEqual(["dispatching", "pending"]);
      expect(dag.nodes[0].dispatchOwner).toBeUndefined();
      expect(member().currentTaskId).toBeUndefined();
      expect(member().status).toBe("stopped");
      expect((await restart().reconcileDag(legionId)).nodes[0].status).toBe("dispatching");
      expect(run).toHaveBeenCalledTimes(when === "launch" ? 1 : 0);
      expect(board()).toEqual([]);
      lease!.assertHeld();
    } finally {
      write.mockRestore();
      lease?.release();
    }
    const retried = await restart().reconcileDag(legionId);
    expect(retried.nodes[0]).toMatchObject({ status: "running", taskId, attempt: 1 });
    expect(member().currentTaskId).toBe(taskId);
  });

  it("rejects a retry under a human lease even when the stored prompt is inline", async () => {
    const { home, cwd, legionId, engine, addDag, finish, run, edit } = fixture();
    const task = await finish(await addDag(), { result: blocked() });
    const { worktreePath } = createManagedWorktree(cwd, task.taskId, home);
    edit({ worktreePath });
    const lease = acquireWorktreeLease({ worktreePath, marshaiHome: home, role: "human", persistent: true });
    try {
      await expect(engine.retryDagNode({ legionId, nodeId: "build" })).rejects.toThrow(/resume/i);
      expect(getHumanTakeover(task.taskId, home)?.status).toBe("waiting_for_human");
      expect(run).toHaveBeenCalledTimes(1);
      lease.assertHeld();
    } finally {
      lease.release();
    }
  });

  it("tracks the continued task as the DAG execution and unblocks downstream only on success", async () => {
    const { home, engine, target, legionId, addDag, finish, run, resume, member } = fixture();
    const blockedTask = await finish(await addDag(), { result: blocked() });
    const { task } = await engine.resumeMemberTakeover({ ...target, instruction: "Use trunk" });
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({
      taskId: blockedTask.taskId, prompt: expect.stringContaining("Use trunk"),
      legionContext: expect.objectContaining({ legionId, memberName: "builder", onSupervisorExit: expect.any(Function) }),
    }));
    expect(member()).toMatchObject({ status: "working", currentTaskId: task!.taskId });
    expect(engine.getDagStatus(legionId).nodes[0]).toMatchObject({ status: "running", taskId: task!.taskId });
    await engine.completeWorkerTask(legionId, "builder", blockedTask);
    expect(run).toHaveBeenCalledTimes(1);
    await finish(task!);
    expect(engine.getDagStatus(legionId).nodes.map(n => n.status)).toEqual(["completed", "running"]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(getHumanTakeover(blockedTask.taskId, home)?.status).toBe("resumed");
  });
});

describe("Commander handoff and steering", () => {
  it.skipIf(process.platform === "win32")("hands a real detached checkout back to the same worker and records its next prompt", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    initRepo(cwd);
    const script = `
      const fs = require("node:fs");
      const { MARSHAI_TASK_ID, MARSHAI_LEGION_ID, MARSHAI_MEMBER_NAME } = process.env;
      const prompt = fs.readFileSync(0, "utf8");
      if (!fs.existsSync("human-edit")) {
        process.on("SIGTERM", () => process.exit(0));
        fs.writeFileSync("draft", MARSHAI_TASK_ID);
        setTimeout(() => process.exit(2), 15000);
      } else {
        fs.writeFileSync("continued", JSON.stringify([MARSHAI_TASK_ID, MARSHAI_LEGION_ID, MARSHAI_MEMBER_NAME, prompt]));
        process.stdout.write(JSON.stringify({ structured_output: ${JSON.stringify(blocked())} }));
      }
    `;
    saveConfig({
      ...getDefaultConfig(), defaultExecutor: "fixture",
      executors: { fixture: {
        adapter: "custom", command: process.execPath, runArgs: ["-e", script],
        enabled: true, sandbox: "workspace-write", useOutputSchema: false,
      } },
    }, path.join(home, "config.json"));
    const runner = new TaskRunner({ marshaiHome: home, supervision: "dispatch" });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "Detached", cwd });
    const target = { legionId, name: "builder" };
    const { tasks: [parent] } = await engine.addWorker({ ...target, brief: "Build", workspace: "branch", waitMs: 0 });
    const wt = parent.worktreePath!;
    try {
      expect(parent.detached).toBe(true);
      await vi.waitFor(() => expect(fs.existsSync(path.join(wt, "draft"))).toBe(true), { timeout: 6000 });
      const response = await dashboard(home, engine).runLegionAction({
        action: "take_over", legion_id: legionId, name: target.name,
      });
      expect(response.takeover).not.toHaveProperty("leaseToken");
      expect(loadTask(parent.taskId, home)?.status).toBe("cancelled");
      expect(inspectWorktreeLease(wt, home)).toMatchObject({ role: "human", persistent: true });
      fs.writeFileSync(path.join(wt, "human-edit"), "preserve");
      const { task } = await engine.resumeMemberTakeover({ ...target, instruction: "Review my changes" });
      expect(task).toMatchObject({ parentTaskId: parent.taskId, detached: true, worktreePath: wt });
      const board = () => readBoardMessages(legionId, undefined, home);
      await vi.waitFor(() => expect(board().some(m => m.taskId === task!.taskId &&
        m.kind === "takeover" && m.author === target.name)).toBe(true), { timeout: 8000 });
      expect(JSON.parse(fs.readFileSync(path.join(wt, "continued"), "utf8"))).toEqual([
        task!.taskId, legionId, target.name, expect.stringContaining("Review my changes"),
      ]);
      expect(engine.buildOverview(legionId).humanInterventions).toEqual([
        expect.objectContaining({ taskId: task!.taskId, tier: "inline_reply", activeTakeover: true }),
      ]);
      expect(board().map(m => m.kind)).toEqual(["brief", "takeover", "takeover", "takeover"]);
      expect(fs.readFileSync(path.join(wt, "human-edit"), "utf8")).toBe("preserve");
    } finally {
      for (const id of loadMembers(legionId, home).find(m => m.name === target.name)?.taskIds ?? []) {
        if (loadTask(id, home)?.status === "running") await runner.cancel(id);
      }
      engine.dispose();
    }
  }, 25_000);

  it.each([false, true])("reports the detached worker's outcome after a resume notice (blocked=%s)", async prompt => {
    const { home, cwd, engine, restart, target, add, finish, resume } = fixture();
    await finish(await add(), { result: blocked() });
    const { task } = await engine.resumeMemberTakeover({ ...target, instruction: "Continue" });
    const listener = vi.fn();
    engine.addBoardEventListener(listener);
    const final = record(home, cwd, { ...task, status: "completed", result: prompt ? blocked() : undefined });
    await restart().completeWorkerTask(target.legionId, target.name, final);
    resume.mock.calls[0][0].legionContext!.onSupervisorExit!(final.taskId);
    expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: expect.objectContaining({
        taskId: final.taskId, author: target.name, kind: prompt ? "takeover" : "completion",
      }),
    }));
  });

  it.each([true, false])("continues in the managed checkout and preserves index.lock (session=%s)", async session => {
    const environments: NodeJS.ProcessEnv[] = [];
    const { home, runner, repo } = setupWorktreeRunner(makeTempDir, (_, env) => environments.push(env));
    initRepo(repo);
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "Checkout", cwd: repo });
    const target = { legionId, name: "editor" };
    const { tasks: [parent] } = await engine.addWorker({ ...target, brief: "Edit.", workspace: "branch", waitMs: 5000 });
    if (!session) saveTask({ ...parent, sessionId: undefined }, home);
    const wt = parent.worktreePath!;
    const taken = await engine.takeOverMember({ ...target, reason: "Hand edit the settings" });
    expect(taken).toMatchObject({
      member: { status: "waiting_for_human", lastTaskId: parent.taskId },
      takeover: { tier: "deep_takeover", reason: "Hand edit the settings" }, message: { kind: "takeover" },
    });
    expect(inspectWorktreeLease(wt, home)).toMatchObject({ active: true, persistent: true, role: "human" });
    const lock = path.join(gitCmd(wt, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lock, "held by Git", { flag: "wx" });
    fs.writeFileSync(path.join(wt, "settings"), "manual edit");
    const outcome = await engine.resumeMemberTakeover({ ...target, instruction: "Check my edits", waitMs: 5000 });
    expect(outcome).toMatchObject({
      takeover: { status: "resumed" }, git_index_lock_detected: true, warning: expect.stringContaining(lock),
      message: { kind: "takeover", text: expect.stringContaining(lock) },
      task: { kind: session ? "resume" : "run", parentTaskId: parent.taskId, worktreePath: wt, status: "completed" },
      member: { status: "waiting", lastTaskId: outcome.task!.taskId, taskIds: [parent.taskId, outcome.task!.taskId] },
    });
    expect(outcome.member.currentTaskId).toBeUndefined();
    expect(outcome.gitStatus).toContain("settings");
    expect(fs.readFileSync(lock, "utf8")).toBe("held by Git");
    expect(fs.readFileSync(path.join(wt, "settings"), "utf8")).toBe("manual edit");
    expect(inspectWorktreeLease(wt, home).active).toBe(false);
    expect(environments[1]).toMatchObject({ MARSHAI_LEGION_ID: legionId, MARSHAI_MEMBER_NAME: target.name });
    await expect(engine.resumeMemberTakeover(target)).rejects.toThrow(/no active takeover/i);
  }, 15_000);

  it("interrupts a live worker, suppresses its cancellation event and can release without another launch", async () => {
    const { home, cwd, engine, runner, target, add, finish, board, member, resume } = fixture();
    const parent = await add();
    const stop = vi.spyOn(runner, "interruptForHandoff").mockImplementation(async () => {
      await engine.postMessage({ legionId: target.legionId, author: "coordinator", text: "Still responsive" });
      return finish(parent, { status: "cancelled" });
    });
    const result = await engine.takeOverMember(target);
    expect(stop).toHaveBeenCalledWith(parent.taskId, home);
    expect(result.takeover.cwd).toBe(cwd);
    expect(member().status).toBe("waiting_for_human");
    expect(board().map(m => m.kind)).toEqual(["brief", "message", "takeover"]);
    await engine.resumeMemberTakeover({ ...target, continueRun: false });
    expect(member().status).toBe("waiting");
    expect(resume).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps the worker context and watches the new steering task (session=%s)", async session => {
    const { home, cwd, runner, engine, target, add, finish, run, resume, member, board } = fixture();
    const parent = await add();
    const cancelled = { ...parent, status: "cancelled" as const, sessionId: session ? parent.sessionId : undefined };
    vi.spyOn(runner, "interruptForHandoff").mockImplementation(async () => finish(parent, cancelled));
    const next = record(home, cwd, {
      kind: session ? "resume" : "run", detached: false, parentTaskId: parent.taskId, sessionId: "new-session",
    });
    const continuation = session ? resume : run;
    continuation.mockResolvedValueOnce(next);
    let settle!: (value: { task: TaskRecord; isActive: boolean }) => void;
    const wait = vi.spyOn(runner, "waitForTask").mockImplementation(() => new Promise(resolve => { settle = resolve; }));
    const steered = await engine.steerMember({ ...target, instruction: "Keep the patch", timeoutMs: 7000 });
    expect(steered.mode).toBe(session ? "interrupt_resume" : "interrupt_fallback_run");
    expect(continuation).toHaveBeenLastCalledWith(expect.objectContaining({
      waitMs: 0, timeoutMs: 7000, prompt: expect.stringContaining("Keep the patch"),
      legionContext: expect.objectContaining({
        legionId: target.legionId, memberName: target.name, primaryChannel: "build", onSupervisorExit: expect.any(Function),
      }),
    }));
    expect(member()).toMatchObject({
      status: "working", currentTaskId: next.taskId, lastTaskId: next.taskId, sessionId: "new-session",
      taskIds: [parent.taskId, next.taskId],
    });
    expect(wait).toHaveBeenCalledWith(next.taskId, expect.any(Number));
    const terminal = record(home, cwd, { ...next, status: "completed", result: blocked() });
    settle({ task: terminal, isActive: false });
    await engine.flushBackgroundWatchers();
    await engine.completeWorkerTask(target.legionId, target.name, cancelled);
    expect(member()).toMatchObject({ status: "waiting_for_human", lastTaskId: next.taskId });
    expect(board().map(m => m.kind)).toEqual(["brief", "system", "takeover"]);
  });

  it("does not duplicate tasks or watchers on native steering and recovers from a failed control", async () => {
    const { engine, target, runner, add, member } = fixture();
    const task = await add();
    const steer = vi.spyOn(runner, "steer").mockRejectedValueOnce(new Error("Cannot interrupt"))
      .mockResolvedValueOnce({ task, mode: "native", resumed_with_session: false, git_index_lock_detected: false });
    const wait = vi.spyOn(runner, "waitForTask");
    const request = { ...target, instruction: "Preserve edits", waitMs: 100, timeoutMs: 4000 };
    await expect(engine.steerMember(request)).rejects.toThrow("Cannot interrupt");
    expect(member().handoffOwner).toBeUndefined();
    const result = await engine.steerMember(request);
    expect(steer).toHaveBeenLastCalledWith(expect.objectContaining({
      taskId: task.taskId, waitMs: 100, timeoutMs: 4000, instruction: request.instruction,
    }));
    expect(result.member).toMatchObject({ status: "working", taskIds: [task.taskId], currentTaskId: task.taskId });
    expect(wait).not.toHaveBeenCalled();
  });

  it("does not leave a phantom active takeover after a continuation spawn failure", async () => {
    const { home, engine, target, add, finish, resume, member } = fixture();
    const task = await finish(await add(), { result: blocked() });
    resume.mockRejectedValueOnce(new Error("Spawn failed"));
    await expect(engine.resumeMemberTakeover(target)).rejects.toThrow("Spawn failed");
    expect(getHumanTakeover(task.taskId, home)?.status).toBe("resumed");
    expect(member().status).toBe("waiting");
    expect(member().handoffOwner).toBeUndefined();
  });

  it("rejects the coordinator, killed workers, non-running steering and executor sessions below the depth cap", async () => {
    const { engine, runner, target, add, finish, edit, member } = fixture();
    await finish(await add());
    await expect(engine.takeOverMember({ ...target, name: "coordinator" })).rejects.toThrow(/coordinator/);
    await expect(engine.steerMember({ ...target, instruction: "continue" })).rejects.toThrow(/running/);
    edit({ status: "killed" });
    await expect(engine.takeOverMember(target)).rejects.toThrow(/killed/);
    edit({ status: "waiting" });
    vi.spyOn(runner, "getSessionContext").mockReturnValue({ role: "executor", depth: 1, maxDepth: 3, taskId: "worker" });
    for (const action of [
      () => engine.takeOverMember(target), () => engine.resumeMemberTakeover(target),
      () => engine.steerMember({ ...target, instruction: "continue" }),
    ]) await expect(action()).rejects.toThrow(/Commander/);
    expect(member().status).toBe("waiting");
  });
});

async function connect(engine: LegionEngine, service: MarshaiDashboardService) {
  const server = new McpServer({ name: "legion-test", version: "1" });
  registerLegionTools(server, engine);
  registerDashboardMcpApp(server, service);
  const client = new Client({ name: "commander", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  return { call, close: () => Promise.all([client.close(), server.close()]) };
}

describe("Dashboard and MCP intervention contracts", () => {
  it("uses the same safe editor links, counts, remediation and active flags in both dashboard modes", async () => {
    const { home, cwd, engine, target, add, finish, legionId } = fixture();
    const task = await finish(await add());
    const services = [dashboard(home, engine), dashboard(home)];
    const rawPrompt = record(home, cwd, { status: "failed", error: "Authentication required" });
    const taken = await engine.takeOverMember({ ...target, reason: "Edit locally" });
    const expected = {
      member: target.name, taskId: task.taskId, tier: "deep_takeover", status: "waiting_for_human",
      reasonCode: "human_takeover", reason: "Edit locally", activeTakeover: true, cwd,
      editorUrl: "vscode://file" + cwd, updatedAt: taken.takeover.updatedAt,
      remediation: { message: expect.any(String), command: expect.stringContaining(task.taskId) },
    };
    for (const service of services) {
      expect(service.getLegionOverview(legionId).humanInterventions).toEqual([expected]);
      expect(service.listLegions().legions[0]).toMatchObject({
        waiting_for_human_count: 1, counts: { waitingForHuman: 1, waiting: 0 },
      });
      const detail = service.getTaskDetail(task.taskId).task.human_intervention;
      expect(detail).toMatchObject({
        reason: "Edit locally", reason_code: "human_takeover", tier: "deep_takeover",
        remediation: expected.remediation, editor_url: expected.editorUrl, active_takeover: true,
      });
      expect(service.listTasks().tasks.find(t => t.task_id === task.taskId)?.human_intervention).toEqual(detail);
      expect(service.getTaskDetail(rawPrompt.taskId).task.human_intervention).toMatchObject({
        tier: "lightweight_auth_trust", reason_code: "needs_auth", active_takeover: false,
      });
      expect(getHumanTakeover(rawPrompt.taskId, home)).toBeNull();
    }
    await expect(services[1].runLegionAction({
      action: "resume_takeover", legion_id: legionId, name: target.name, continue_run: false,
    })).rejects.toThrow(/read-only/);
    await services[0].runLegionAction({
      action: "resume_takeover", legion_id: legionId, name: target.name, continue_run: false,
    });
    for (const service of services) {
      expect(service.getLegionOverview(legionId).humanInterventions).toEqual([]);
      expect(service.getTaskDetail(task.taskId).task.human_intervention).toBeUndefined();
    }
  });

  it.each(["marshai_mission", "marshai_app_legion_action"])("routes and restricts the three worker controls over %s", async tool => {
    const { engine, target, runner, home, add, finish, resume } = fixture();
    const parent = await add();
    const steer = vi.spyOn(runner, "steer").mockResolvedValue({
      mode: "native", task: { ...parent, rawLastMessage: "Private executor output" },
      resumed_with_session: false, git_index_lock_detected: false,
    });
    const { call, close } = await connect(engine, dashboard(home, engine));
    const invoke = (action: string, args = {}) => call(tool, {
      action, legion_id: target.legionId, name: target.name, ...args,
    });
    try {
      expect((await invoke("steer")).isError).toBe(true);
      const response = await invoke("steer", { instruction: "Keep my edit", wait_ms: 5, timeout_ms: 3000 });
      expect(response.isError).not.toBe(true);
      expect(JSON.stringify(response)).not.toContain("Private executor output");
      expect(steer).toHaveBeenCalledWith(expect.objectContaining({ instruction: "Keep my edit", waitMs: 5, timeoutMs: 3000 }));
      await finish(parent);
      expect((await invoke("take_over", { tier: "bad-tier" })).isError).toBe(true);
      expect((await invoke("take_over", { tier: "inline_reply", reason: "Which branch?" })).isError).not.toBe(true);
      expect(getHumanTakeover(parent.taskId, home)).toMatchObject({ tier: "inline_reply", reason: "Which branch?" });
      expect((await invoke("resume_takeover", { continue_run: false })).isError).not.toBe(true);
      expect(resume).not.toHaveBeenCalled();
      expect((await invoke("take_over")).isError).not.toBe(true);
      expect((await invoke("resume_takeover", { instruction: "Use main", wait_ms: 7 })).isError).not.toBe(true);
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining("Use main"), waitMs: 7 }));
      vi.spyOn(runner, "getSessionContext").mockReturnValue({ role: "executor", depth: 1, maxDepth: 2, taskId: "x" });
      for (const action of ["take_over", "resume_takeover", "steer"]) {
        expect((await invoke(action, { instruction: "Go" })).isError).toBe(true);
      }
      expect(steer).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
  });

  it("reads the DAG via both raw routes and accepts mutations only in interactive HTTP mode", async () => {
    const { home, engine, legionId, addDag, finish, target, member } = fixture();
    const task = await finish(await addDag(), { result: blocked() });
    const readonly = dashboard(home);
    for (const service of [readonly, dashboard(home, engine, "http")]) {
      const server = await startDashboardHttpServer({ service, port: 0 });
      try {
        for (const route of [`/api/legions/${legionId}/raw?file=dag`, `/api/legion/raw?legion_id=${legionId}&file=dag`]) {
          const raw = await fetch(server.url + route);
          expect(raw.status).toBe(200);
          expect(JSON.parse((await raw.json()).content).nodes[0].taskId).toBe(task.taskId);
        }
        const post = (continue_run: unknown) => fetch(server.url + "/api/legions/action", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "resume_takeover", legion_id: legionId, name: target.name, continue_run }),
        });
        if (service === readonly) {
          expect((await post(false)).status).toBe(409);
        } else {
          expect((await post("false")).status).toBe(400);
          expect(member().status).toBe("waiting_for_human");
          expect((await post(false)).status).toBe(200);
          expect(member().status).toBe("waiting");
        }
      } finally {
        await server.close();
      }
    }
  });

  it.each(["dag", "wargame", "verdict"] as const)("does not follow a redirected %s raw file", file => {
    const { home, legionId } = fixture();
    const paths = getLegionPaths(legionId, home);
    const target = paths[`${file}Path`];
    fs.symlinkSync(paths.metaPath, target);
    expect(dashboard(home).getLegionRaw(legionId, file)).toMatchObject({ exists: false, content: "" });
    expect(() => dashboard(home).getLegionRaw("../other", file)).toThrow(/invalid/i);
  });
});

describe("Dashboard Wargames", () => {
  it("exposes a read-only matrix, full persisted verdict and raw files, and keeps approval-only actions out of the app", async () => {
    const { home, cwd, engine, run, resume } = fixture();
    run.mockImplementation(async input => {
      if (!input.worktree) {
        expect(input.sandbox).toBe("read-only");
        expect(input.prompt).toContain("Assess coverage");
        return record(home, cwd, {
          status: "completed", executor: input.executor!, rawLastMessage: JSON.stringify({
            winner_label: "Entry A", rationale: "Covers the edge case.",
            ranking: [{ label: "Entry A", score: 95, strengths: ["Coverage"], risks: [] }],
          }),
        });
      }
      const { worktreePath } = createManagedWorktree(cwd, input.taskId!, home, {
        branchName: input.worktreeBranch, baseRef: input.baseRef,
      });
      fs.writeFileSync(path.join(worktreePath, "change.txt"), "new text\n");
      return record(home, cwd, {
        taskId: input.taskId!, status: "completed", sandbox: input.sandbox,
        worktree: true, worktreePath, worktreePathVerified: true,
        result: { ...blocked("Handled it"), status: "completed", changed_files: ["change.txt"] },
      });
    });
    const { legion: { legionId }, wargame } = await engine.createWargame({
      goal: "Handle the edge case", cwd, candidates: ["codex"], maxConcurrency: 1,
    });
    const mcp = dashboard(home, engine);
    const readonly = dashboard(home);
    expect(readonly.getLegionOverview(legionId).wargame?.verdict).toBeNull();
    expect(readonly.getLegionRaw(legionId, "verdict").exists).toBe(false);
    const { call, close } = await connect(engine, mcp);
    const app = (action: string, params = {}) => call("marshai_app_legion_action", {
      action, legion_id: legionId, ...params,
    });
    try {
      expect((await app("wargame_judge", { judge_executor: "codex-readonly", instructions: "Assess coverage" })).isError)
        .not.toBe(true);
      const verdict = loadWargameVerdict(legionId, home);
      expect(verdict?.winner).toBe("cand-1");
      const paths = getLegionPaths(legionId, home);
      const persisted = () => fs.readdirSync(paths.legionDir).sort().map(file => [
        file, fs.statSync(path.join(paths.legionDir, file)).mtimeMs,
      ]);
      const before = persisted();
      const expected = {
        base_commit: wargame.baseCommit, max_concurrency: 1, judge: true, verdict,
        matrix: engine.buildWargameMatrix(legionId),
      };
      expect(expected.matrix.rows[0]).toMatchObject({ candidate: "cand-1", files_changed: 1, dirty_files: 1, insertions: 1 });
      for (const service of [mcp, readonly]) {
        expect(service.getLegionOverview(legionId).wargame).toEqual(expected);
        for (const file of ["wargame", "verdict"] as const) {
          const raw = service.getLegionRaw(legionId, file);
          expect(raw.exists).toBe(true);
          expect(JSON.parse(raw.content)).toEqual(file === "wargame" ? wargame : verdict);
          const response = await call("marshai_app_legion_raw", { legion_id: legionId, file });
          expect(response.structuredContent).toEqual(raw);
        }
      }
      expect(persisted()).toEqual(before);
      expect(run).toHaveBeenCalledTimes(2);
      expect((await app("take_over", { name: "cand-1" })).isError).toBe(true);
      for (const action of ["promote", "dismiss", "wargame_promote", "wargame_dismiss"]) {
        expect((await app(action, { candidate: "cand-1", force: true })).isError).toBe(true);
      }
      await expect(readonly.runLegionAction({ action: "wargame_judge", legion_id: legionId })).rejects.toThrow(/read-only/);
      const revision = await app("wargame_revise", { candidate: "cand-1", feedback: "Improve tests" });
      expect(revision.isError).not.toBe(true);
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({
        taskId: wargame.candidates[0].taskId, prompt: expect.stringContaining("Improve tests"),
      }));
    } finally {
      await close();
    }
  }, 15_000);

  it("requires explicit MCP confirmation to revise an unrestricted candidate", async () => {
    const { home, cwd, engine, resume } = fixture();
    const { legion: { legionId } } = await engine.createWargame({
      cwd, goal: "Test", candidates: [{ executor: "codex", sandbox: "danger-full-access" }],
    });
    await expect(dashboard(home, engine).runLegionAction({
      action: "wargame_revise", legion_id: legionId, candidate: "cand-1", feedback: "Redo",
    })).rejects.toThrow(/confirmation/);
    expect(resume).not.toHaveBeenCalled();
  });
});
