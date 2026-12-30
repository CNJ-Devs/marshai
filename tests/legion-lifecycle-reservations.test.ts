import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { LegionEngine } from "../src/legion/engine.js";
import { loadMembers, readBoardMessages } from "../src/legion/store.js";
import { registerLegionTools } from "../src/legion/tools.js";
import { TaskRunner, type RunTaskParams } from "../src/runner.js";
import { createTaskId, getTaskPaths } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { createManagedWorktree } from "../src/worktree.js";
import { createTempTracker, initRepo } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanupTempDirs();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function fixture() {
  const home = fs.realpathSync.native(makeTempDir("marshai-reservation-"));
  const cwd = fs.realpathSync.native(makeTempDir("marshai-worker-"));
  saveConfig(getDefaultConfig(), path.join(home, "config.json"));
  const runner = new TaskRunner({ marshaiHome: home, env: {} });
  const restart = () => new LegionEngine({ marshaiHome: home, runner });
  const engine = restart();
  const { legion: { legionId } } = engine.createLegion({ title: "Reservations", cwd });
  const target = { legionId, name: "builder" };
  const task = (fields: Partial<TaskRecord> = {}): TaskRecord => {
    const taskId = createTaskId();
    const { logPath, outputPath } = getTaskPaths(taskId, home);
    const now = new Date().toISOString();
    return {
      taskId, kind: "run", status: "completed", executor: "codex", adapter: "codex",
      sessionId: `session-${taskId}`, cwd, logPath, outputPath, createdAt: now, updatedAt: now, ...fields,
    };
  };
  const run = vi.spyOn(runner, "run").mockImplementation(async () => task());
  const resume = vi.spyOn(runner, "resume").mockImplementation(async () => task({ kind: "resume" }));
  const add = () => engine.addWorker({ ...target, brief: "Build", channels: ["build"] });
  const wake = () => engine.postMessage({ legionId, author: "coordinator", text: "@builder continue" });
  const member = () => loadMembers(legionId, home).find(m => m.name === target.name);
  const board = () => readBoardMessages(legionId, undefined, home);
  return { home, cwd, runner, engine, restart, legionId, target, task, run, resume, add, wake, member, board };
}

describe("Mission lifecycle and worker reservations", () => {
  it.each(["partial", "blocked", "failed", "completed", undefined] as const)(
    "signals an immediate exit with structured status %s without changing the process status", async status => {
      const { run, engine, legionId, add, task, board } = fixture();
      run.mockResolvedValueOnce(task({
        result: status && { status, summary: "Worker report", changed_files: [], commands_run: [], blockers: [], next_steps: [] },
      }));
      expect((await add()).tasks[0].status).toBe("completed");
      const signal = board().at(-1)!;
      const done = !status || status === "completed";
      expect(signal.tags.includes("done")).toBe(done);
      expect(signal.text.includes("[done]")).toBe(done);
      expect(signal.text).toContain(status ?? "completed");
      expect(engine.getStatus(legionId).counts.doneCount).toBe(Number(done));
      expect(engine.buildOverview(legionId).counts.doneCount).toBe(Number(done));
    }
  );

  it("keeps a detached partial report a checkpoint even when the summary quotes a done tag", async () => {
    const { run, engine, target, add, task, board } = fixture();
    const running = task({ status: "running", detached: true });
    run.mockResolvedValueOnce(running);
    await add();
    await engine.completeWorkerTask(target.legionId, target.name, {
      ...running, status: "completed", result: {
        status: "partial", summary: "Cannot mark [done] yet.", changed_files: [], commands_run: [], blockers: [], next_steps: [],
      },
    });
    expect(board().at(-1)).toMatchObject({
      kind: "completion", tags: ["checkpoint"], text: expect.stringContaining("(partial)"),
    });
    expect(engine.getStatus(target.legionId).counts.doneCount).toBe(0);
  });

  it("retains quota and stall alerts in a detached report that quotes a done tag", async () => {
    const { run, engine, target, add, task, board } = fixture();
    const running = task({ status: "running", detached: true });
    run.mockResolvedValueOnce(running);
    await add();
    await engine.completeWorkerTask(target.legionId, target.name, {
      ...running, status: "completed", result: {
        status: "partial", summary: "[quota] [stall] Cannot mark [done] yet.",
        changed_files: [], commands_run: [], blockers: [], next_steps: [],
      },
    });
    expect(board().at(-1)?.tags).toEqual(["checkpoint", "quota", "stall"]);
    expect(board().at(-1)?.text).not.toContain("[done]");
    expect(engine.getStatus(target.legionId).counts.doneCount).toBe(0);
  });

  it("checks for finish inside the add lock before reserving members, channels or briefs", async () => {
    const { engine, legionId, add, run, board } = fixture();
    const pending = add();
    engine.finishLegion(legionId);
    await expect(pending).rejects.toThrow(/finished/i);
    await expect(add()).rejects.toThrow(/finished/i);
    expect(run).not.toHaveBeenCalled();
    const { members, legion } = engine.getStatus(legionId);
    expect(members.map(m => m.name)).toEqual(["coordinator"]);
    expect(legion.channels.map(c => c.members)).toEqual([["coordinator"]]);
    expect(board().map(m => m.kind)).toEqual(["system"]);
  });

  it("keeps Board posts but skips wakes when finish wins between posting and claiming", async () => {
    const { engine, legionId, restart, add, wake, run, resume, member } = fixture();
    await add();
    const before = member();
    const unsubscribe = engine.addBoardEventListener(() => restart().finishLegion(legionId));
    expect(await wake()).toMatchObject({ recipients: ["builder"], woken: [] });
    unsubscribe();
    expect(await wake()).toMatchObject({ recipients: ["builder"], woken: [] });
    expect(member()).toEqual(before);
    expect(run).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it.each(["completed", "running", "blocked"] as const)(
    "discards a %s launch and delayed supervisor callbacks after same-name replacement", async outcome => {
      const { runner, run, restart, target, task, add, member, board } = fixture();
      const stale = task(outcome === "running" ? { status: "running", detached: true }
        : outcome === "blocked" ? { rawLastMessage: "Please confirm the destination." } : {});
      const cancel = vi.spyOn(runner, "cancel").mockResolvedValue({ task: stale, signalSent: true, message: "" });
      vi.spyOn(runner, "isActive").mockReturnValue(true);
      let replacement: ReturnType<typeof member>;
      run.mockImplementationOnce(async () => {
        await restart().killMember(target);
        await add();
        replacement = member();
        return stale;
      });
      const original = await add();
      expect(original.added[0].status).toBe("killed");
      expect(member()).toEqual(replacement);
      expect(cancel.mock.calls).toEqual(outcome === "running" ? [[stale.taskId]] : []);
      const final = { ...stale, status: "completed" as const };
      await restart().completeWorkerTask(target.legionId, target.name, final, run.mock.calls[0][0].legionContext?.reservationId);
      await restart().completeWorkerTask(target.legionId, target.name, final);
      expect(member()).toEqual(replacement);
      expect(board().some(m => m.taskId === stale.taskId)).toBe(false);
    }
  );

  it("ignores stale progress, completion and rollback while the replacement is still launching", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { engine, restart, target, run, add, task, member } = fixture();
    const first = deferred<RunTaskParams>();
    const second = deferred<RunTaskParams>();
    const stale = deferred<TaskRecord>();
    const fresh = deferred<TaskRecord>();
    run.mockImplementationOnce(params => { first.resolve(params); return stale.promise; })
      .mockImplementationOnce(params => { second.resolve(params); return fresh.promise; });
    const adding = add();
    const pending = await first.promise;
    await engine.killMember(target);
    const replacing = add();
    await second.promise;
    const reserved = member();
    const late = task();
    pending.onProgress!({ taskId: late.taskId, executor: "codex", progress: 1, elapsedMs: 0, message: "" });
    stale.reject(new Error("old launch failed"));
    await expect(adding).rejects.toThrow("old launch failed");
    expect(member()).toEqual(reserved);
    await restart().completeWorkerTask(target.legionId, target.name, late, pending.legionContext?.reservationId);
    await restart().completeWorkerTask(target.legionId, target.name, late);
    expect(member()).toEqual(reserved);
    const latest = task();
    fresh.resolve(latest);
    await replacing;
    expect(member()).toMatchObject({ taskIds: [latest.taskId], sessionId: latest.sessionId, status: "waiting" });
    expect(engine.requireMission(target.legionId).channels.every(c => c.members.includes(target.name))).toBe(true);
  });

  it.each(["success", "failure"])("discards a late wake %s after replacement", async outcome => {
    const { engine, target, resume, add, wake, member, task } = fixture();
    await add();
    let replacement: ReturnType<typeof member>;
    resume.mockImplementationOnce(async () => {
      await engine.killMember(target);
      await add();
      replacement = member();
      if (outcome === "failure") throw new Error("old wake failed");
      return task({ kind: "resume" });
    });
    expect((await wake()).woken).toEqual([]);
    expect(member()).toEqual(replacement);
  });

  it("ignores an in-process watcher that settles after a replacement has completed", async () => {
    const { runner, run, engine, target, add, member, task, board } = fixture();
    const first = task({ status: "running" });
    const cancelled = { ...first, status: "cancelled" as const };
    const finished = deferred<TaskRecord>();
    run.mockResolvedValueOnce(first);
    const watcher = vi.spyOn(runner, "awaitCompletion").mockReturnValueOnce(finished.promise);
    vi.spyOn(runner, "cancel").mockResolvedValueOnce({ task: cancelled, signalSent: true, message: "" });
    await add();
    expect(watcher).toHaveBeenCalledWith(first.taskId);
    await engine.killMember(target);
    await add();
    const replacement = member();
    finished.resolve(cancelled);
    await engine.flushBackgroundWatchers();
    expect(member()).toEqual(replacement);
    expect(board().some(m => m.taskId === first.taskId)).toBe(false);
  });

  it("accepts detached completions before the add and resume calls return", async () => {
    const { restart, target, run, resume, add, wake, member, task, board } = fixture();
    const finishEarly = async ({ legionContext }: Pick<RunTaskParams, "legionContext">) => {
      const final = task({ detached: true });
      await restart().completeWorkerTask(target.legionId, target.name, final, legionContext?.reservationId);
      return { ...final, status: "running" as const };
    };
    run.mockImplementationOnce(finishEarly);
    resume.mockImplementationOnce(finishEarly);
    await add();
    expect(member()?.status).toBe("waiting");
    expect((await wake()).woken).toEqual(["builder"]);
    expect(member()?.status).toBe("waiting");
    expect(member()?.currentTaskId).toBeUndefined();
    expect(member()?.taskIds).toHaveLength(2);
    expect(board().filter(m => m.kind === "completion").map(m => m.taskId)).toEqual(member()?.taskIds);
  });

  it.each(["add", "wake"])("reports a completed %s even if another wake already claimed the worker", async action => {
    const { home, engine, restart, legionId, run, resume, add, wake, task } = fixture();
    const early = task({ detached: true, kind: action === "add" ? "run" : "resume" });
    const next = task({ kind: "resume", status: "running", detached: true });
    const name = action === "add" ? "builder-1" : "builder";
    const finishAndWake = async ({ legionContext }: Pick<RunTaskParams, "legionContext">) => {
      await restart().completeWorkerTask(legionId, name, early, legionContext?.reservationId);
      await engine.postMessage({ legionId, author: "coordinator", text: `@${name} continue` });
      return { ...early, status: "running" as const };
    };
    if (action === "add") {
      run.mockImplementationOnce(finishAndWake);
      resume.mockResolvedValueOnce(next);
      const result = await engine.addWorker({ legionId, name: "builder", n: 2, brief: "Build" });
      expect(result.outcomes?.[0]).toEqual({ name, status: "launched", taskId: early.taskId });
      expect(result.added[0].status).toBe("working");
    } else {
      await add();
      resume.mockImplementationOnce(finishAndWake).mockResolvedValueOnce(next);
      expect((await wake()).woken).toEqual([name]);
    }
    const latest = loadMembers(legionId, home).find(m => m.name === name);
    expect(latest).toMatchObject({ status: "working", currentTaskId: next.taskId, sessionId: next.sessionId });
    expect(latest?.taskIds.slice(-2)).toEqual([early.taskId, next.taskId]);
  });

  it.skipIf(process.platform === "win32")("carries the reservation through a real supervisor before linking", async () => {
    const { home, target, member, board } = fixture();
    saveConfig({
      ...getDefaultConfig(), defaultExecutor: "fixture",
      executors: { fixture: {
        adapter: "custom", command: process.execPath, enabled: true, useOutputSchema: false,
        runArgs: ["-e", 'process.stdin.resume(); process.stdout.write(JSON.stringify({session_id:"fast",text:"Done"}))'],
      } },
    }, path.join(home, "config.json"));
    const runner = new TaskRunner({ marshaiHome: home, supervision: "dispatch" });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const launch = runner.run.bind(runner);
    vi.spyOn(runner, "run").mockImplementationOnce(async params => {
      const started = await launch(params);
      expect(started.detached).toBe(true);
      await vi.waitFor(() => expect(board().some(m => m.taskId === started.taskId)).toBe(true), { timeout: 6000 });
      return started;
    });
    const { tasks: [task] } = await engine.addWorker({ ...target, brief: "Finish immediately" });
    expect(member()).toMatchObject({ sessionId: "fast", status: "waiting", taskIds: [task.taskId] });
    expect(member()?.currentTaskId).toBeUndefined();
  }, 10_000);

  it("finishes cleaning the killed checkout without clearing the replacement checkout", async () => {
    const { home, cwd, runner, engine, target, run, add, member, task } = fixture();
    initRepo(cwd);
    const old = task({ status: "running", detached: true });
    old.worktreePath = createManagedWorktree(cwd, old.taskId, home).worktreePath;
    const fresh = task();
    fresh.worktreePath = createManagedWorktree(cwd, fresh.taskId, home).worktreePath;
    run.mockResolvedValueOnce(old).mockResolvedValueOnce(fresh);
    await add();
    vi.spyOn(runner, "cancel").mockImplementationOnce(async () => {
      await add();
      return { task: { ...old, status: "cancelled" }, signalSent: true, message: "" };
    });
    const killed = await engine.killMember(target);
    expect(killed.worktreeCleaned).toBe(true);
    expect(killed.member).toMatchObject({ status: "killed", worktreePath: null });
    expect(fs.existsSync(old.worktreePath)).toBe(false);
    expect(member()).toMatchObject({ worktreePath: fresh.worktreePath, lastTaskId: fresh.taskId });
    expect(fs.existsSync(fresh.worktreePath)).toBe(true);
  });
});

describe("sharded worker launch outcomes", () => {
  it.each([{ n: 3 }, { tasks: ["one", "two", "three"] }])(
    "reports every shard and removes failed subscriptions for %j through MCP", async batch => {
      const { engine, home, legionId, run, task } = fixture();
      const sibling = task({ status: "running", detached: true });
      run.mockImplementation(async params => {
        const name = params.legionContext!.memberName;
        if (name === "audit-2") return sibling;
        throw new Error(`Cannot launch ${name}`);
      });
      const server = new McpServer({ name: "mission", version: "1" });
      registerLegionTools(server, engine);
      const client = new Client({ name: "commander", version: "1" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const res = await client.callTool({
          name: "marshai_mission",
          arguments: { action: "add", legion_id: legionId, name: "audit", brief: "Review", channels: ["a", "b"], ...batch },
        });
        expect(res.isError).not.toBe(true);
        const result = JSON.parse((res.content as { text: string }[])[0].text);
        expect(result.outcomes).toEqual([
          { name: "audit-1", status: "failed", error: "Cannot launch audit-1" },
          { name: "audit-2", status: "launched", taskId: sibling.taskId },
          { name: "audit-3", status: "failed", error: "Cannot launch audit-3" },
        ]);
        expect(result.added).toMatchObject([{ name: "audit-2", currentTaskId: sibling.taskId, status: "working" }]);
        expect(result.tasks).toEqual([sibling]);
        expect(result.briefMessages).toMatchObject([{ mentions: ["audit-2"] }]);
        expect(loadMembers(legionId, home).map(m => m.name)).toEqual(["coordinator", "audit-2"]);
        expect(engine.requireMission(legionId).channels.map(c => c.members)).toEqual([
          ["coordinator", "audit-2"], ["audit-2"], ["audit-2"],
        ]);
      } finally {
        await client.close();
        await server.close();
      }
    }
  );

  it("keeps single-worker errors and removes the failed reservation from every channel", async () => {
    const { engine, legionId, run, add, member } = fixture();
    run.mockRejectedValueOnce(new Error("spawn failed"));
    await expect(add()).rejects.toThrow("spawn failed");
    expect(member()).toBeUndefined();
    expect(engine.requireMission(legionId).channels.map(c => c.members)).toEqual([["coordinator"], []]);
  });

  it("reports all failed shard names in the error when no worker launches", async () => {
    const { engine, legionId, run } = fixture();
    run.mockRejectedValueOnce(new Error("unavailable")).mockRejectedValueOnce(new Error("offline"));
    await expect(engine.addWorker({ legionId, name: "audit", n: 2, brief: "Review" }))
      .rejects.toThrow(/audit-1.*unavailable[\s\S]*audit-2.*offline/);
    expect(engine.getStatus(legionId).members.map(m => m.name)).toEqual(["coordinator"]);
    expect(engine.requireMission(legionId).channels[0].members).toEqual(["coordinator"]);
  });
});
