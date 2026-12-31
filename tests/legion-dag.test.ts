import { ChildProcess, execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { newDagNode } from "../src/legion/dag.js";
import { LegionEngine } from "../src/legion/engine.js";
import {
  getLegionPaths, loadDag, loadMembers, readBoardMessages, saveDag,
} from "../src/legion/store.js";
import { registerLegionTools } from "../src/legion/tools.js";
import type { LegionDagNode, LegionDagNodeInput } from "../src/legion/types.js";
import { TaskRunner, type RunTaskParams } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import { createTaskId, getTaskPaths, listTasks, loadTask, saveTask } from "../src/store.js";
import type { StructuredTaskResult, TaskRecord } from "../src/types.js";
import { activeWorktreeLease } from "../src/worktree-lease.js";
import { createTempTracker, FakeChildProcess, gitCmd, initRepo, setupWorktreeRunner } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

function result(status: StructuredTaskResult["status"], summary = "Report"): StructuredTaskResult {
  return { status, summary, changed_files: [], commands_run: [], blockers: [], next_steps: [] };
}

function signal() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

function record(home: string, taskId: string, fields: Partial<TaskRecord> = {}): TaskRecord {
  const now = new Date().toISOString();
  const { logPath, outputPath } = getTaskPaths(taskId, home);
  return {
    taskId, kind: "run", executor: "codex", adapter: "codex", cwd: home, logPath, outputPath,
    createdAt: now, updatedAt: now, status: "running", detached: true, ...fields,
  };
}

function fixture() {
  const home = makeTempDir("marshai-dag-");
  const run = vi.fn(async (params: RunTaskParams) => {
    const task = record(home, params.taskId!);
    saveTask(task, home);
    return task;
  });
  const restart = () => {
    const runner = new TaskRunner({ marshaiHome: home, staleGraceMs: 0 });
    vi.spyOn(runner, "run").mockImplementation(run);
    return new LegionEngine({ marshaiHome: home, runner });
  };
  const engine = restart();
  const { legion: { legionId } } = engine.createLegion({ title: "DAG", cwd: home });
  const paths = getLegionPaths(legionId, home);
  const add = (...nodes: LegionDagNodeInput[]) => engine.addDagNodes({ legionId, nodes });
  const node = (id: string) => engine.getDagStatus(legionId).nodes.find(item => item.id === id)!;
  const finish = async (id: string, fields: Partial<TaskRecord> = {}) => {
    const current = node(id);
    const task = record(home, current.taskId!, { status: "completed", exitCode: 0, ...fields });
    saveTask(task, home);
    await restart().completeWorkerTask(legionId, current.memberName, task);
    return task;
  };
  const seed = (fields: Partial<LegionDagNode> = {}) => {
    const now = new Date().toISOString();
    const root: LegionDagNode = {
      ...newDagNode({ id: "root", brief: "Start" }), taskId: createTaskId(),
      status: "dispatching", attempt: 3, dispatchedAt: now, ...fields,
    };
    saveDag(legionId, { legionId, updatedAt: now, nodes: [root] }, home);
    return root.taskId!;
  };
  const board = () => readBoardMessages(legionId, undefined, home);
  const members = () => loadMembers(legionId, home);
  return { home, legionId, engine, restart, run, paths, add, node, finish, seed, board, members };
}

describe("persistent mission DAG", () => {
  it("reserves IDs and members before spawn, fans out, then joins exactly once under concurrent completion", async () => {
    const { home, legionId, paths, engine, add, finish, node, run, members, restart, board } = fixture();
    const before: unknown[] = [];
    run.mockImplementation(async params => {
      const name = params.legionContext!.memberName;
      before.push({
        node: loadDag(legionId, home)!.nodes.find(entry => entry.memberName === name),
        member: members().find(entry => entry.name === name),
        task: loadTask(params.taskId!, home), locked: fs.existsSync(paths.lockPath),
      });
      const task = record(home, params.taskId!);
      saveTask(task, home);
      return task;
    });
    await add(
      { id: "join", brief: "Merge", dependsOn: ["left", "right"] },
      { id: "left", brief: "Left", dependsOn: ["plan"] },
      { id: "right", memberName: "reviewer", brief: "Right", dependsOn: ["plan"] },
      { id: "plan", brief: "Plan" },
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(node("plan")).toMatchObject({ status: "running", attempt: 1, onUpstreamFailure: "block" });
    expect(node("join")).toMatchObject({ status: "pending", attempt: 0 });
    await finish("plan");
    expect(run).toHaveBeenCalledTimes(3);
    expect(node("left").status).toBe("running");
    expect(node("right").status).toBe("running");
    await finish("right", { result: result("completed") });
    expect(node("join").status).toBe("pending");
    const left = record(home, node("left").taskId!, { status: "completed", result: result("completed") });
    saveTask(left, home);
    await Promise.all([
      engine.completeWorkerTask(legionId, "left", left),
      restart().completeWorkerTask(legionId, "left", left),
      restart().reconcileDag(legionId),
    ]);
    expect(node("join").status).toBe("running");
    await finish("join");
    expect(run).toHaveBeenCalledTimes(4);
    expect(new Set(run.mock.calls.map(([params]) => params.taskId)).size).toBe(4);
    expect(board().filter(message => message.kind === "completion")).toHaveLength(4);
    expect(engine.getDagStatus(legionId).nodes.every(entry => entry.status === "completed")).toBe(true);
    for (const [index, [params]] of run.mock.calls.entries()) {
      const taskId = params.taskId;
      expect(taskId).toMatch(/^tsk_/);
      expect(before[index]).toMatchObject({
        node: { status: "dispatching", taskId, attempt: 1, dispatchedAt: expect.any(String) },
        member: { status: "working", currentTaskId: taskId, taskIds: [taskId] },
        task: null, locked: false,
      });
    }
    expect(engine.getStatus(legionId).legion.channels[0].members).toContain("reviewer");
  });

  it("rejects an invalid batch before changing any persisted graph, members or launches", async () => {
    const { add, paths, run, members, node } = fixture();
    await add({ id: "root", brief: "Ship" });
    const original = fs.readFileSync(paths.dagPath, "utf8");
    const reserved = members();
    const item = { id: "new", brief: "Implement" };
    const bad: LegionDagNodeInput[][] = [
      [{ ...item, id: "../bad" }], [{ ...item, id: "all" }], [{ ...item, memberName: "BAD" }],
      [{ ...item, id: "root" }], [item, item], [{ ...item, memberName: "coordinator" }],
      [{ ...item, memberName: "root" }], [{ ...item, dependsOn: ["absent"] }],
      [{ ...item, dependsOn: ["new"] }], [{ ...item, dependsOn: ["root", "root"] }],
      [{ ...item, onUpstreamFailure: "fail" as never }],
      [{ ...item, dependsOn: ["b"] }, { ...item, id: "b", dependsOn: ["c"] },
        { ...item, id: "c", dependsOn: ["new", "root"] }],
    ];
    for (const nodes of bad) {
      await expect(add(...nodes)).rejects.toThrow();
      expect(fs.readFileSync(paths.dagPath, "utf8")).toBe(original);
      expect(members()).toEqual(reserved);
    }
    await add({ ...item, dependsOn: ["root"] });
    expect(node("new").status).toBe("pending");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("detects a cycle through previously persisted edges before appending new nodes", async () => {
    const { paths, add, seed, run, home, legionId, engine } = fixture();
    seed();
    const invalid = engine.getDagStatus(legionId);
    invalid.nodes[0].dependsOn = ["second"];
    expect(() => saveDag(legionId, invalid, home)).toThrow(/Missing DAG dependency/);
    expect(engine.getDagStatus(legionId).nodes[0].dependsOn).toEqual([]);
    fs.writeFileSync(paths.dagPath, JSON.stringify(invalid));
    const original = fs.readFileSync(paths.dagPath, "utf8");
    await expect(add(
      { id: "second", brief: "Build", dependsOn: ["third"] },
      { id: "third", brief: "Review", dependsOn: ["root"] },
    )).rejects.toThrow(/cycle.*root, second, third/i);
    expect(fs.readFileSync(paths.dagPath, "utf8")).toBe(original);
    expect(run).not.toHaveBeenCalled();
  });

  it("replays an absent task once under overlapping reconcilers without incrementing its attempt", async () => {
    const { home, legionId, seed, restart, run, node, members } = fixture();
    const taskId = seed();
    const dispatchedAt = node("root").dispatchedAt;
    const waiting = signal();
    const entered = signal();
    run.mockImplementationOnce(async params => {
      entered.release();
      await waiting.ready;
      const task = record(home, params.taskId!);
      saveTask(task, home);
      return task;
    });
    const first = restart().reconcileDag(legionId);
    await entered.ready;
    try {
      await Promise.all(Array.from({ length: 6 }, () => restart().reconcileDag(legionId)));
      expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId }));
      expect(node("root")).toMatchObject({ status: "dispatching", taskId, dispatchedAt, attempt: 3 });
    } finally {
      waiting.release();
      await first;
    }
    await restart().reconcileDag(legionId);
    expect(node("root")).toMatchObject({ status: "running", taskId, dispatchedAt, attempt: 3 });
    expect(members()[1]).toMatchObject({ currentTaskId: taskId, taskIds: [taskId] });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("ignores a late supervisor failure after the same task ID has been reclaimed during fan-out", async () => {
    const { home, legionId, add, restart, run, node, board, finish } = fixture();
    const deadPid = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
    const handedOff = signal(), finishSibling = signal(), replacementStarted = signal(), publish = signal();
    const launch = run.getMockImplementation()!;
    run.mockImplementationOnce(async params => {
      await params.legionContext!.onSupervisorReady!(deadPid);
      handedOff.release();
      throw new Error("Supervisor exited before startup");
    }).mockImplementationOnce(async params => {
      await finishSibling.ready;
      return launch(params);
    }).mockImplementationOnce(async params => {
      replacementStarted.release();
      await publish.ready;
      return launch(params);
    });
    const first = add(
      { id: "root", brief: "Start" }, { id: "sibling", brief: "Independent" },
      { id: "join", brief: "Join", dependsOn: ["root", "sibling"] },
    );
    await handedOff.ready;
    const taskId = node("root").taskId;
    const takeover = restart().reconcileDag(legionId);
    await replacementStarted.ready;
    try {
      finishSibling.release();
      await first;
      expect(node("root")).toMatchObject({ taskId, status: "dispatching", attempt: 1 });
      await restart().reconcileDag(legionId);
      expect(node("join").status).toBe("pending");
      expect(board()).toEqual([]);
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      publish.release();
      await takeover;
    }
    expect(node("root")).toMatchObject({ taskId, status: "running", attempt: 1 });
    await finish("sibling");
    await finish("root");
    expect(node("join").status).toBe("running");
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("accepts a matching launch error after another reconciler saw provisional metadata roll back", async () => {
    const { add, home, legionId, node, restart, run } = fixture();
    run.mockImplementationOnce(async params => {
      const taskId = params.taskId!;
      saveTask(record(home, taskId), home);
      await restart().reconcileDag(legionId);
      fs.unlinkSync(getTaskPaths(taskId, home).metaPath);
      throw new Error("Launch rolled back");
    });
    await add({ id: "root", brief: "Start" });
    expect(node("root")).toMatchObject({ status: "failed", failureReason: "Launch rolled back" });
    await restart().retryDagNode({ legionId, nodeId: "root" });
    expect(node("root")).toMatchObject({ status: "running", attempt: 2 });
  });

  it("admits one cross-process launcher while the recovered task still has no metadata", async () => {
    const { home, legionId, seed, node } = fixture();
    const taskId = seed();
    const script = `
      import fs from "node:fs";
      import { setTimeout } from "node:timers/promises";
      import { LegionEngine } from "./src/legion/engine.ts";
      import { TaskRunner } from "./src/runner.ts";
      import { saveTask } from "./src/store.ts";
      const marshaiHome = process.argv[1];
      const runner = new TaskRunner({ marshaiHome, env: {} });
      runner.run = async ({ taskId }) => {
        fs.appendFileSync(marshaiHome + "/launches", taskId + "\\n");
        await setTimeout(200);
        const task = ${JSON.stringify(record(home, taskId))};
        saveTask(task, marshaiHome);
        return task;
      };
      await new LegionEngine({ marshaiHome, runner }).reconcileDag(process.argv[2]);
    `;
    await Promise.all(Array.from({ length: 3 }, () => promisify(execFile)(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e", script, home, legionId,
    ])));
    expect(fs.readFileSync(path.join(home, "launches"), "utf8")).toBe(`${taskId}\n`);
    expect(node("root")).toMatchObject({ status: "running", taskId, attempt: 3 });
  }, 10_000);

  it("recovers an interrupted member reservation without allocating another task ID", async () => {
    const { add, restart, paths, legionId, members, run, node } = fixture();
    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === paths.membersPath) throw new Error("Reservation interrupted");
      rename(from, to);
    });
    await expect(add({ id: "root", brief: "Start" })).rejects.toThrow(/Reservation interrupted/);
    fault.mockRestore();
    expect(members()).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
    const { taskId, status, dispatchOwner } = node("root");
    expect(status).toBe("dispatching");
    expect(dispatchOwner).toBeUndefined();
    await restart().reconcileDag(legionId);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId }));
    expect(node("root")).toMatchObject({ status: "running", taskId, attempt: 1 });
  });

  it("releases a live process's claim when a launch and its failure publication both fail", async () => {
    const { add, restart, paths, legionId, run, node, home } = fixture();
    run.mockRejectedValueOnce(new Error("Launch failed before task creation"));
    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === paths.dagPath && JSON.parse(fs.readFileSync(from, "utf8")).nodes[0].status === "failed") {
        throw new Error("Publication interrupted");
      }
      rename(from, to);
    });
    await expect(add({ id: "root", brief: "Start" })).rejects.toThrow(/Publication interrupted/);
    fault.mockRestore();
    const { taskId } = node("root");
    expect(loadTask(taskId!, home)).toBeNull();
    await Promise.all([restart().reconcileDag(legionId), restart().reconcileDag(legionId)]);
    expect(node("root")).toMatchObject({ status: "running", attempt: 1, taskId });
    expect(run.mock.calls.map(([params]) => params.taskId)).toEqual([taskId, taskId]);
  });

  it("keeps settled weak context across an interrupted reservation and an upstream retry", async () => {
    const { add, restart, paths, legionId, finish, node, run } = fixture();
    await add(
      { id: "a", brief: "Build" },
      { id: "b", brief: "Report", dependsOn: ["a"], onUpstreamFailure: "continue" },
    );
    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === paths.membersPath && node("b").status === "dispatching") throw new Error("Reservation interrupted");
      rename(from, to);
    });
    await expect(finish("a", { result: result("blocked", "Original reason") })).rejects.toThrow(/Reservation interrupted/);
    fault.mockRestore();
    const taskId = node("b").taskId;
    await restart().retryDagNode({ legionId, nodeId: "a" });
    expect(node("a")).toMatchObject({ status: "running", attempt: 2 });
    expect(node("b")).toMatchObject({ status: "running", taskId, attempt: 1 });
    expect(run.mock.calls.find(([params]) => params.taskId === taskId)![0].prompt)
      .toContain("[Upstream DAG Context]\n- a: blocked — Original reason");
  });

  it("recovers board appends made before a failed DAG save and re-arms stalls only on new failures", async () => {
    const { add, restart, paths, legionId, finish, board, node, run, engine } = fixture();
    await add({ id: "a", brief: "Start" }, { id: "b", brief: "Wait", dependsOn: ["a"] });
    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === paths.dagPath) throw new Error("Publication interrupted");
      rename(from, to);
    });
    await expect(finish("a", { result: result("blocked") })).rejects.toThrow(/Publication interrupted/);
    fault.mockRestore();
    expect(node("a").status).toBe("running");
    expect(board().map(message => message.kind)).toEqual(["completion", "stall"]);
    await restart().reconcileDag(legionId);
    expect(node("b").status).toBe("paused_upstream");
    expect(board().map(message => message.kind)).toEqual(["completion", "stall"]);
    const { woken } = await engine.postMessage({ legionId, author: "coordinator", text: "@all status?" });
    expect(woken).toEqual([]);
    await engine.retryDagNode({ legionId, nodeId: "a" });
    await finish("a", { result: result("blocked") });
    expect(board().filter(message => message.kind === "stall")).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("takes over a dispatch left by an exited Commander process before task creation", async () => {
    const { home, legionId, paths, restart, node, run } = fixture();
    const script = `
      import { LegionEngine } from "./src/legion/engine.ts";
      import { TaskRunner } from "./src/runner.ts";
      const marshaiHome = process.argv[1];
      const runner = new TaskRunner({ marshaiHome, env: {} });
      runner.run = async () => process.exit(0);
      const engine = new LegionEngine({ marshaiHome, runner });
      await engine.addDagNodes({ legionId: process.argv[2], nodes: [{ id: "root", brief: "Start" }] });
    `;
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, home, legionId]);
    expect(fs.existsSync(paths.lockPath)).toBe(false);
    const { taskId, attempt, status, dispatchedAt } = node("root");
    expect(status).toBe("dispatching");
    expect(loadTask(taskId!, home)).toBeNull();
    await restart().reconcileDag(legionId);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId }));
    expect(node("root")).toMatchObject({ status: "running", taskId, attempt, dispatchedAt });
  });

  it.each(["dispatching", "running"] as const)("adopts live and terminal metadata from %s without respawning", async status => {
    const { home, legionId, seed, restart, run, node, board } = fixture();
    const taskId = seed({ status });
    saveTask(record(home, taskId, { ownerPid: process.pid }), home);
    await restart().reconcileDag(legionId);
    expect(node("root")).toMatchObject({ status: "running", taskId, attempt: 3 });
    saveTask(record(home, taskId, { status: "completed", result: result("blocked", "No credentials") }), home);
    await Promise.all([restart().reconcileDag(legionId), restart().reconcileDag(legionId)]);
    expect(node("root")).toMatchObject({
      status: "blocked", taskId, attempt: 3, lastResultStatus: "blocked", failureReason: "No credentials",
    });
    expect(board().filter(message => message.taskId === taskId)).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
  });

  it("reconciles a dead owner through runner liveness without replaying the executor", async () => {
    const { home, legionId, seed, restart, run, node } = fixture();
    const taskId = seed();
    saveTask(record(home, taskId, { ownerPid: 99999999 }), home);
    await restart().reconcileDag(legionId);
    expect(loadTask(taskId, home)?.status).toBe("failed");
    expect(node("root")).toMatchObject({ status: "failed", taskId, failureReason: expect.any(String) });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["completed", undefined, "completed"],
    ["completed", "completed", "completed"],
    ["completed", "partial", "blocked"],
    ["completed", "blocked", "blocked"],
    ["completed", "failed", "failed"],
    ["failed", "completed", "failed"],
    ["cancelled", "completed", "failed"],
    ["timed_out", "completed", "failed"],
  ] as const)("gates task=%s and result=%s as %s", async (status, semantic, expected) => {
    const { home, legionId, seed, restart, run, node } = fixture();
    const taskId = seed();
    saveTask(record(home, taskId, {
      status, exitCode: status === "completed" ? 0 : 1,
      result: semantic ? result(semantic) : undefined,
    }), home);
    await restart().reconcileDag(legionId);
    expect(node("root").status).toBe(expected);
    expect(node("root").lastResultStatus).toBe(semantic);
    if (expected !== "completed") expect(node("root").failureReason).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
  });

  it("pauses default edges, deduplicates alerts across restarts and resumes automatically after retry", async () => {
    const { legionId, add, node, finish, engine, run, restart, board, members } = fixture();
    await add(
      { id: "root", brief: "Build" },
      { id: "final", dependsOn: ["check"], brief: "Deliver" },
      { id: "check", dependsOn: ["root"], brief: "Verify" },
    );
    const blocked = await finish("root", { result: result("blocked", "Missing input") });
    expect(node("root")).toMatchObject({ status: "blocked", lastResultStatus: "blocked", failureReason: "Missing input" });
    expect(node("check")).toMatchObject({ status: "paused_upstream", blockedBy: ["root"], attempt: 0 });
    expect(node("final")).toMatchObject({ status: "paused_upstream", blockedBy: ["check"], attempt: 0 });
    expect(node("check").taskId).toBeUndefined();
    expect(members().map(member => member.name)).toEqual(["coordinator", "root"]);
    await Promise.all([restart().reconcileDag(legionId), engine.reconcileDag(legionId)]);
    await restart().completeWorkerTask(legionId, "root", blocked);
    const stalls = board().filter(message => message.kind === "stall");
    expect(stalls).toHaveLength(2);
    for (const alert of stalls) {
      expect(alert.mentions).toEqual(["coordinator"]);
      expect(alert.text).toContain("[stall] @coordinator");
    }
    expect(board().some(message => message.tags.includes("done"))).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    await expect(engine.retryDagNode({ legionId, nodeId: "check" })).rejects.toThrow(/failed or blocked/);
    await restart().retryDagNode({ legionId, nodeId: "root", brief: "Use new input", model: "v2", effort: "high" });
    expect(node("root")).toMatchObject({ status: "running", attempt: 2 });
    expect(node("root").taskId).not.toBe(blocked.taskId);
    expect(run.mock.calls[1][0]).toMatchObject({ model: "v2", effort: "high", prompt: expect.stringContaining("Use new input") });
    await expect(engine.retryDagNode({ legionId, nodeId: "root" })).rejects.toThrow(/failed or blocked/);
    await finish("root", { result: result("completed") });
    expect(node("check")).toMatchObject({ status: "running", attempt: 1 });
    expect(node("check").blockedBy).toBeUndefined();
    expect(node("final").taskId).toBeUndefined();
    await finish("check");
    expect(node("final").status).toBe("running");
    await finish("final");
    await engine.completeWorkerTask(legionId, "root", blocked);
    expect(node("root").status).toBe("completed");
    expect(members()[1].taskIds).toEqual([blocked.taskId, node("root").taskId]);
    expect(members()[1].lastTaskId).toBe(node("root").taskId);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("waits for settled weak dependencies and passes compact structured context without raw output", async () => {
    const { add, node, finish, run } = fixture();
    await add(
      { id: "a", brief: "A" }, { id: "b", brief: "B" }, { id: "c", brief: "C" },
      { id: "report", brief: "Summarize", dependsOn: ["a", "b", "c"], onUpstreamFailure: "continue" },
      { id: "strict", brief: "Publish", dependsOn: ["a", "b", "c"] },
      { id: "later", brief: "Wait", dependsOn: ["strict"], onUpstreamFailure: "continue" },
    );
    await finish("a", { status: "failed", error: "Build\nfailed", rawLastMessage: "private log" });
    await finish("b", { result: result("partial", "Needs input") });
    expect(node("report").status).toBe("pending");
    expect(node("strict").blockedBy).toEqual(["a", "b"]);
    expect(run).toHaveBeenCalledTimes(3);
    await finish("c", { result: result("completed", "Passed") });
    expect(node("report").status).toBe("running");
    expect(node("later").status).toBe("pending");
    expect(run).toHaveBeenCalledTimes(4);
    const { prompt } = run.mock.calls[3][0];
    expect(prompt).toContain("[Upstream DAG Context]");
    expect(prompt).toContain("a: failed — Build failed");
    expect(prompt).toContain("b: blocked — Needs input");
    expect(prompt).toContain("c: completed — Passed");
    expect(prompt).not.toContain("private log");
  });

  it("settles synchronous outcomes and launch errors without blocking independent branches", async () => {
    const { add, node, home, run, legionId, engine } = fixture();
    run.mockRejectedValueOnce(new Error("Launcher failed"))
      .mockImplementationOnce(async params => record(home, params.taskId!, { status: "completed" }));
    await add(
      { id: "bad", brief: "Bad" }, { id: "good", brief: "Good" },
      { id: "next", brief: "Next", dependsOn: ["good"] },
      { id: "paused", brief: "Paused", dependsOn: ["bad"] },
    );
    expect(node("bad")).toMatchObject({ status: "failed", failureReason: "Launcher failed" });
    expect(node("paused").status).toBe("paused_upstream");
    expect(node("next").status).toBe("running");
    await engine.retryDagNode({ legionId, nodeId: "bad" });
    expect(node("bad").attempt).toBe(2);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("keeps legacy legions read-only and respects finished missions and reserved names", async () => {
    const { engine, paths, home, legionId, add, finish, run, node } = fixture();
    expect(loadDag(legionId, home)).toBeNull();
    expect(engine.getDagStatus(legionId).nodes).toEqual([]);
    expect((await engine.reconcileDag(legionId)).nodes).toEqual([]);
    expect(fs.existsSync(paths.dagPath)).toBe(false);
    await add({ id: "a", brief: "Run" }, { id: "b", brief: "Skip", dependsOn: ["a"] });
    await expect(engine.addWorker({ legionId, name: "b", brief: "Intruder" })).rejects.toThrow(/already exists/);
    engine.finishLegion(legionId);
    await finish("a");
    expect(node("a").status).toBe("completed");
    expect(node("b").status).toBe("pending");
    await expect(add({ id: "c", brief: "Skip" })).rejects.toThrow(/finished/);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("DAG storage and runner integration", () => {
  it("refuses traversal, symlinked homes, roots, legion directories and DAG files on reads and writes", () => {
    const { home, legionId, engine, paths } = fixture();
    const dag = engine.getDagStatus(legionId);
    const outside = makeTempDir();
    const target = path.join(outside, "target.json");
    fs.writeFileSync(target, "untouched");
    const reject = (id: string, root: string) => {
      expect(() => loadDag(id, root)).toThrow(/invalid legion_id|symlink/i);
      expect(() => saveDag(id, { ...dag, legionId: id }, root)).toThrow(/invalid legion_id|symlink/i);
    };
    reject("../escape", home);
    const symlinkedHome = path.join(makeTempDir(), "home");
    fs.symlinkSync(outside, symlinkedHome);
    reject(legionId, symlinkedHome);
    const redirectedRoot = makeTempDir();
    fs.symlinkSync(outside, path.join(redirectedRoot, "legions"));
    reject(legionId, redirectedRoot);
    fs.symlinkSync(outside, path.join(home, "legions", "other"));
    reject("other", home);
    fs.symlinkSync(target, paths.dagPath);
    reject(legionId, home);
    expect(fs.readdirSync(outside)).toEqual(["target.json"]);
    expect(fs.readFileSync(target, "utf8")).toBe("untouched");
  });

  it("preserves the previous atomic DAG when publication fails and rejects corrupt persisted IDs", async () => {
    const { home, legionId, paths, seed, restart, run } = fixture();
    seed();
    const dag = loadDag(legionId, home)!;
    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === paths.dagPath) throw new Error("No space");
      rename(from, to);
    });
    expect(() => saveDag(legionId, { ...dag, nodes: [] }, home)).toThrow(/No space/);
    fault.mockRestore();
    expect(loadDag(legionId, home)).toEqual(dag);
    expect(fs.readdirSync(paths.legionDir).filter(file => file.endsWith(".tmp"))).toEqual([]);
    dag.nodes[0].taskId = "../escape";
    fs.writeFileSync(paths.dagPath, JSON.stringify(dag));
    await expect(restart().reconcileDag(legionId)).rejects.toThrow(/invalid task_id/i);
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps a reserved startup failure durable after a reader saw running metadata before spawn", async () => {
    const { home, legionId, restart, node, board, run } = fixture();
    const repo = makeTempDir();
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    const starting = signal();
    const child = new ChildProcess();
    const runner = new TaskRunner({ marshaiHome: home, spawnFn: () => {
      starting.release();
      return child;
    } });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const launching = engine.addDagNodes({ legionId, nodes: [
      { id: "root", brief: "Start", cwd: repo, workspace: "share" },
      { id: "next", brief: "After", dependsOn: ["root"] },
    ] });
    await starting.ready;
    const taskId = node("root").taskId!;
    try {
      expect(loadTask(taskId, home)?.status).toBe("running");
      await restart().reconcileDag(legionId);
      expect(node("root").status).toBe("running");
    } finally {
      child.emit("error", new Error("spawn ENOENT"));
      await launching;
    }
    expect(loadTask(taskId, home)).toMatchObject({
      taskId, status: "failed", error: "spawn ENOENT", worktreePathVerified: false,
    });
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
    await restart().reconcileDag(legionId);
    expect(node("root")).toMatchObject({ status: "failed", failureReason: "spawn ENOENT" });
    expect(node("next")).toMatchObject({ status: "paused_upstream", attempt: 0 });
    expect(board().filter(message => message.kind === "stall")).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
    await restart().retryDagNode({ legionId, nodeId: "root", workspace: "inherit" });
    expect(node("root")).toMatchObject({ status: "running", attempt: 2 });
    expect(node("root").taskId).not.toBe(taskId);
  });

  it.skipIf(process.platform === "win32")("publishes a detached executor startup failure exactly once", async () => {
    const { home, legionId, node, board, restart, run } = fixture();
    const cfg = getDefaultConfig();
    initRepo(home);
    cfg.executors.codex.command = path.join(home, "missing-executor");
    saveConfig(cfg, path.join(home, "config.json"));
    const terminal = vi.fn();
    const runner = new TaskRunner({ marshaiHome: home, supervision: "dispatch", onTaskTerminal: terminal });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    await engine.addDagNodes({ legionId, nodes: [
      { id: "build", brief: "Build" },
      { id: "check", brief: "Check", dependsOn: ["build"] },
    ] });
    await vi.waitFor(() => expect(terminal).toHaveBeenCalledTimes(1), { timeout: 6000 });
    await restart().reconcileDag(legionId);
    const taskId = node("build").taskId!;
    expect(loadTask(taskId, home)).toMatchObject({ status: "failed", detached: true, error: expect.stringMatching(/ENOENT/) });
    expect(node("build")).toMatchObject({ taskId, status: "failed", attempt: 1 });
    expect(node("check")).toMatchObject({ status: "paused_upstream", attempt: 0 });
    expect(board().map(message => message.kind)).toEqual(["completion", "stall"]);
    expect(run).not.toHaveBeenCalled();
  }, 10_000);

  function interruptedCheckout(workspace: "share" | "branch") {
    const spawns: string[] = [];
    const { home, repo, runner } = setupWorktreeRunner(makeTempDir, cwd => spawns.push(cwd));
    initRepo(repo);
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "Checkout", cwd: repo });
    const script = `
      import fs from "node:fs";
      import path from "node:path";
      import { LegionEngine } from "./src/legion/engine.ts";
      import { TaskRunner } from "./src/runner.ts";
      const [marshaiHome, legionId, workspace] = process.argv.slice(1);
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (path.basename(to) === "meta.json" && path.dirname(path.dirname(to)) === path.join(marshaiHome, "tasks")) {
          process.exit(0);
        }
        rename(from, to);
      };
      const runner = new TaskRunner({
        marshaiHome, env: {},
        getAdapterFn: workspace === "branch" ? undefined : () => ({ kind: "codex", buildRunSpec() { process.exit(0); } }),
        spawnFn: () => { throw new Error("Unexpected spawn before simulated crash"); },
      });
      await new LegionEngine({ marshaiHome, runner }).addDagNodes({
        legionId, nodes: [{ id: "root", brief: "Start", workspace }],
      });
      throw new Error("Expected process exit during checkout allocation");
    `;
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, home, legionId, workspace]);
    const node = () => engine.getDagStatus(legionId).nodes[0];
    const taskId = node().taskId!;
    const target = fs.realpathSync.native(path.join(home, "worktrees", taskId));
    expect(node()).toMatchObject({ status: "dispatching", attempt: 1, worktreeBaseCommit: gitCmd(repo, "rev-parse", "HEAD") });
    expect(loadTask(taskId, home)).toBeNull();
    if (workspace === "branch") {
      expect(fs.readdirSync(getTaskPaths(taskId, home).taskDir)).toEqual([
        expect.stringMatching(/^meta\.json\.\d+(?:\.[0-9a-f-]+)?\.tmp$/),
      ]);
    }
    return { home, repo, engine, legionId, node, target, taskId, spawns };
  }

  it.each(["share", "branch"] as const)("recovers a leased %s checkout after exit before metadata", async workspace => {
    const { home, repo, engine, legionId, node, target, taskId, spawns } = interruptedCheckout(workspace);
    const base = node().worktreeBaseCommit;
    gitCmd(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "advance");
    await engine.reconcileDag(legionId);
    await engine.flushBackgroundWatchers();
    await engine.reconcileDag(legionId);
    expect(node()).toMatchObject({ status: "completed", taskId, attempt: 1 });
    expect(spawns).toEqual([target]);
    expect(loadTask(taskId, home)).toMatchObject({
      worktreePath: target, worktreePathVerified: true, gitSnapshot: { base_commit: base },
    });
    expect(activeWorktreeLease(target, home)).toBeUndefined();
  }, 10_000);

  it("preserves a checkout whose branch no longer matches the interrupted reservation", async () => {
    const { home, engine, legionId, node, target, taskId, spawns } = interruptedCheckout("branch");
    gitCmd(target, "checkout", "--detach");
    await engine.reconcileDag(legionId);
    expect(node()).toMatchObject({ status: "failed", failureReason: expect.stringContaining("Cannot verify") });
    expect(spawns).toEqual([]);
    expect(loadTask(taskId, home)).toBeNull();
    expect(fs.existsSync(path.join(target, ".git"))).toBe(true);
    expect(activeWorktreeLease(target, home)).toBeUndefined();
  }, 10_000);

  it("rejects unsafe and reused internal IDs and completes real in-process tasks through watchers", async () => {
    const home = makeTempDir();
    const ids: string[] = [];
    const runner = new TaskRunner({
      marshaiHome: home,
      spawnFn: (_command, args, options) => {
        const taskId = options.env!.MARSHAI_TASK_ID!;
        ids.push(taskId);
        const child = new FakeChildProcess();
        child.stdin.resume();
        child.stdin.once("end", () => {
          const out = args[args.indexOf("-o") + 1];
          fs.writeFileSync(out, JSON.stringify(result("completed", "Clean")));
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0);
        });
        return child as unknown as ChildProcess;
      },
    });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "DAG", cwd: home });
    const request = { cwd: home, prompt: "Do not run", waitMs: 0 };
    await expect(runner.run({ ...request, taskId: "../escape" })).rejects.toThrow(/invalid task_id/i);
    const reserved = { ...request, taskId: createTaskId(), legionContext: { legionId, memberName: "a" } };
    const { taskDir } = getTaskPaths(reserved.taskId, home);
    fs.mkdirSync(taskDir, { recursive: true });
    const existing = path.join(taskDir, "output.log");
    fs.writeFileSync(existing, "prior output");
    await expect(runner.run(reserved)).rejects.toThrow(/unsafe artifacts/);
    const outside = path.join(makeTempDir(), "prior.log");
    fs.renameSync(existing, outside);
    fs.symlinkSync(outside, path.join(taskDir, "meta.json.42.tmp"));
    await expect(runner.run(reserved)).rejects.toThrow(/unsafe artifacts/);
    expect(fs.readFileSync(outside, "utf8")).toBe("prior output");
    await engine.addDagNodes({ legionId, nodes: [
      { id: "a", brief: "Plan" }, { id: "b", brief: "Deliver", dependsOn: ["a"] },
    ] });
    await engine.flushBackgroundWatchers();
    const dag = engine.getDagStatus(legionId);
    expect(dag.nodes.map(node => node.status)).toEqual(["completed", "completed"]);
    expect(dag.nodes.map(node => node.taskId)).toEqual(ids);
    expect(ids).toHaveLength(2);
    await expect(runner.run({ ...request, taskId: ids[0] })).rejects.toThrow(/already exists/);
    expect(loadTask(ids[0], home)?.result?.summary).toBe("Clean");
    expect(ids).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")("continues a real detached DAG after the launching Commander exits", async () => {
    const home = makeTempDir();
    const cfg = getDefaultConfig();
    const child = `
      const fs = require("node:fs");
      const { MARSHAI_TASK_ID: id, MARSHAI_MEMBER_NAME: member } = process.env;
      fs.appendFileSync("started", member + " " + id + "\\n");
      const tick = setInterval(() => {
        if (!fs.existsSync("release")) return;
        clearInterval(tick);
        process.stdout.write(JSON.stringify({ structured_output: ${JSON.stringify(result("completed", "Ready"))} }));
      }, 20);
    `;
    cfg.defaultExecutor = "fixture";
    cfg.executors.fixture = {
      adapter: "custom", command: process.execPath, runArgs: ["-e", child], enabled: true,
      useOutputSchema: false, sandbox: "workspace-write",
    };
    cfg.defaultTimeoutMs = 8000;
    saveConfig(cfg, path.join(home, "config.json"));
    const commander = `
      import { LegionEngine } from "./src/legion/engine.ts";
      import { TaskRunner } from "./src/runner.ts";
      const marshaiHome = process.argv[1];
      const runner = new TaskRunner({ marshaiHome, supervision: "dispatch" });
      const engine = new LegionEngine({ marshaiHome, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Detached", cwd: marshaiHome });
      const dag = await engine.addDagNodes({ legionId, nodes: [
        { id: "a", brief: "Start" }, { id: "b", brief: "End", dependsOn: ["a"] },
      ] });
      process.stdout.write(JSON.stringify(dag));
    `;
    const release = path.join(home, "release");
    try {
      const dag = JSON.parse(execFileSync(process.execPath, [
        "--import", "tsx", "--input-type=module", "-e", commander, home,
      ], { encoding: "utf8", timeout: 6000 }));
      const { legionId } = dag;
      const first = dag.nodes[0].taskId;
      expect(loadTask(first, home)).toMatchObject({ taskId: first, status: "running", detached: true });
      const runner = new TaskRunner({ marshaiHome: home, supervision: "dispatch" });
      const fresh = new LegionEngine({ marshaiHome: home, runner });
      const dispatch = vi.spyOn(runner, "run");
      await fresh.reconcileDag(legionId);
      expect(dispatch).not.toHaveBeenCalled();
      fs.writeFileSync(release, "");
      await vi.waitFor(() => {
        expect(fresh.getDagStatus(legionId).nodes.map(node => node.status)).toEqual(["completed", "completed"]);
      }, { timeout: 6000 });
      const nodes = fresh.getDagStatus(legionId).nodes;
      expect(fs.readFileSync(path.join(home, "started"), "utf8").trim().split("\n"))
        .toEqual([`a ${first}`, `b ${nodes[1].taskId}`]);
      expect(listTasks(10, home)).toHaveLength(2);
      expect(nodes.every(node => node.attempt === 1 && node.lastResultStatus === "completed")).toBe(true);
    } finally {
      fs.writeFileSync(release, "");
    }
  }, 15_000);
});

describe("marshai_mission DAG action", () => {
  it("keeps internal reservations and DAG fields out of the six core tools", async () => {
    const home = makeTempDir();
    const runner = new TaskRunner({ marshaiHome: home });
    const run = vi.spyOn(runner, "run").mockResolvedValue(record(home, createTaskId()));
    const server = createMarshaiServer({ marshaiHome: home, runner });
    const client = new Client({ name: "compat", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const { tools } = await client.listTools();
      for (const suffix of ["list", "run", "resume", "review", "status", "cancel"]) {
        const schema = tools.find(tool => tool.name === `marshai_${suffix}`)!.inputSchema;
        expect(Object.keys(schema.properties!)).not.toContain("taskId");
        expect(Object.keys(schema.properties!)).not.toContain("dag_nodes");
        expect(Object.keys(schema.properties!)).not.toContain("dag_action");
        if (suffix === "run") expect(Object.keys(schema.properties!)).not.toContain("task_id");
      }
      await client.callTool({
        name: "marshai_run",
        arguments: { cwd: home, prompt: "Check", taskId: "injected", task_id: "injected", wait_ms: 0 },
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][0].taskId).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("pins the approved executor and fallback sandbox before profiles change for queued work and retries", async () => {
    const { home, add, node, finish, run, engine, legionId } = fixture();
    const cfg = getDefaultConfig();
    const configPath = path.join(home, "config.json");
    delete cfg.executors.codex.sandbox;
    cfg.executors.other = { ...cfg.executors.codex };
    saveConfig(cfg, configPath);
    await add({ id: "a", brief: "Start" }, { id: "b", brief: "Finish", dependsOn: ["a"] });
    expect(node("b")).toMatchObject({ executor: "codex", sandbox: "workspace-write", status: "pending" });
    cfg.defaultExecutor = "other";
    cfg.executors.codex.sandbox = "danger-full-access";
    saveConfig(cfg, configPath);
    await finish("a");
    expect(run.mock.calls[1][0]).toMatchObject({ executor: "codex", sandbox: "workspace-write" });
    await finish("b", { status: "failed" });
    await engine.retryDagNode({ legionId, nodeId: "b", executor: "other" });
    expect(run.mock.calls[2][0]).toMatchObject({ executor: "other", sandbox: "workspace-write" });
  });

  it("validates add, status, reconcile and retry over MCP, including Commander and sandbox checks", async () => {
    const { home, engine, legionId, node, run, paths, finish } = fixture();
    const server = new McpServer({ name: "legion", version: "1" });
    const confirm = vi.fn(async () => ({ allowed: false, reason: "Declined" }));
    registerLegionTools(server, engine, {
      confirmHighRiskAction: confirm,
      resolveEffectiveSandbox: (executor, sandbox) => sandbox ?? (executor === "danger" ? "danger-full-access" : "read-only"),
    });
    const client = new Client({ name: "commander", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = (dag_action?: string, fields: Record<string, unknown> = {}) => client.callTool({
      name: "marshai_mission", arguments: { action: "dag", dag_action, legion_id: legionId, ...fields },
    });
    try {
      const root = { id: "a", brief: "Build" };
      const child = { id: "b", member_name: "analyst", brief: "Report", depends_on: ["a"], on_upstream_failure: "continue" };
      for (const response of [
        await call(), await call("add"), await call("retry"), await call("retry", { node_id: "missing" }),
        await call("add", { dag_nodes: [{ ...root, on_upstream_failure: "fail" }] }),
        await call("add", { dag_nodes: [{ ...root, taskId: "tsk_injected" }] }),
        await call("add", { dag_nodes: [{ ...child, dependsOn: [] }] }),
        await call("add", { dag_nodes: [root, { ...child, executor: "danger" }] }),
      ]) {
        expect(response.isError).toBe(true);
      }
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(paths.dagPath)).toBe(false);
      expect(run).not.toHaveBeenCalled();
      const commander = vi.spyOn(TaskRunner.prototype, "getSessionContext").mockReturnValue({
        role: "executor", depth: 1, maxDepth: 1, taskId: "worker",
      });
      expect((await call("add", { dag_nodes: [root] })).isError).toBe(true);
      expect((await call("retry", { node_id: "a" })).isError).toBe(true);
      expect((await call("reconcile")).isError).toBe(true);
      expect((await call("status")).isError).not.toBe(true);
      commander.mockRestore();
      const added = await call("add", { dag_nodes: [root, child] });
      expect(added.isError).not.toBe(true);
      expect(node("b")).toMatchObject({
        memberName: "analyst", dependsOn: ["a"], status: "pending", sandbox: "read-only",
      });
      const first = node("a").taskId!;
      saveTask(record(home, first, { status: "completed", result: result("partial") }), home);
      const status = await call("status");
      expect(JSON.parse((status.content as { text: string }[])[0].text).nodes[0].status).toBe("running");
      expect(run).toHaveBeenCalledTimes(1);
      expect((await call("reconcile")).isError).not.toBe(true);
      expect(node("a").status).toBe("blocked");
      expect(run.mock.calls[1][0].prompt).toContain("a: blocked");
      expect(run.mock.calls[1][0].sandbox).toBe("read-only");
      expect((await call("retry", { node_id: "a", sandbox: "danger-full-access" })).isError).toBe(true);
      expect((await call("retry", { node_id: "a", executor: "danger" })).isError).toBe(true);
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(node("a").attempt).toBe(1);
      const retry = await call("retry", {
        node_id: "a", brief: "Rebuild", executor: "codex", model: "v2", timeout_ms: 3000, sandbox: "read-only",
      });
      expect(retry.isError).not.toBe(true);
      expect(run.mock.calls[2][0]).toMatchObject({
        model: "v2", timeoutMs: 3000, sandbox: "read-only", prompt: expect.stringContaining("Rebuild"),
      });
      await finish("a");
      expect(node("a").status).toBe("completed");
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
