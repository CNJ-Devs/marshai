import childProcess, { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestCancellation } from "../src/detached.js";
import { inspectTaskProcessState, type ProcessProbeFn } from "../src/liveness.js";
import { TaskRunner } from "../src/runner.js";
import { createTaskDir, listTasks, loadTask, saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { waitForTasks } from "../src/wait.js";
import { createTempTracker, FakeChildProcess, setupWorktreeRunner } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

function running(home: string): TaskRecord {
  const taskId = "tsk_supervised";
  const { logPath, outputPath } = createTaskDir(taskId, home);
  const createdAt = new Date().toISOString();
  const task: TaskRecord = {
    taskId, status: "running", kind: "run", cwd: home, executor: "codex", adapter: "codex",
    logPath, outputPath, createdAt, updatedAt: createdAt, detached: true, sessionId: "saved",
    ownerPid: 909001, ownerPidStartedAt: "supervisor", pid: 909002, pidStartedAt: "executor",
  };
  saveTask(task, home);
  return task;
}

const dead = { alive: false, state: "exited", canSignal: false } as const;
const live = (startedAt: string) => ({ alive: true, state: "running", canSignal: true, startedAt } as const);

describe("detached supervision", () => {
  it("protects finalization even after the executor exits, then detects reuse of both PIDs", async () => {
    const home = makeTempDir();
    const task = running(home);
    let finalizing = true;
    const probeFn: ProcessProbeFn = pid => live(pid === task.ownerPid && finalizing ? "supervisor" : "reused");
    const signalFn = vi.fn();
    const runner = new TaskRunner({ marshaiHome: home, probeFn, signalFn, staleGraceMs: 0 });
    expect(runner.getStatus(task.taskId)).toMatchObject({ isActive: true, task: { status: "running" } });
    expect(await waitForTasks({ taskIds: [task.taskId], marshaiHome: home, probeFn, timeoutMs: 30 }))
      .toMatchObject({ timedOut: true, tasks: [{ status: "running", is_active: true }] });
    finalizing = false;
    expect(await runner.cancel(task.taskId)).toMatchObject({
      signalSent: false, task: { status: "failed", recoverable: true },
    });
    expect(signalFn).not.toHaveBeenCalled();
    expect(loadTask(task.taskId, home)?.sessionId).toBe("saved");
  });

  it("retains a live orphan and targets only its verified process group", async () => {
    const home = makeTempDir();
    const task = running(home);
    let alive = true;
    const probeFn: ProcessProbeFn = pid => pid === task.pid && alive ? live("executor") : dead;
    const signalFn = vi.fn(() => { alive = false; });
    const runner = new TaskRunner({ marshaiHome: home, probeFn, signalFn });
    expect(inspectTaskProcessState(task, probeFn).status).toBe("alive_verified");
    expect(await runner.cancel(task.taskId)).toMatchObject({ signalSent: true, task: { status: "cancelled" } });
    expect(signalFn).toHaveBeenCalledExactlyOnceWith(-task.pid!, "SIGTERM");
    expect(loadTask(task.taskId, home)?.recoverable).toBeUndefined();
  });

  it("falls back exactly once when detached spawn is forbidden before handoff", async () => {
    const { home, repo } = setupWorktreeRunner(makeTempDir);
    const child = new FakeChildProcess();
    const spawnFn = vi.fn(() => child as unknown as ChildProcess);
    const runner = new TaskRunner({ supervision: "dispatch", marshaiHome: home, spawnFn });
    const refused = vi.spyOn(childProcess, "fork").mockImplementationOnce(() => {
      throw Object.assign(new Error("detached spawn denied"), { code: "EPERM" });
    });
    const task = await runner.run({ cwd: repo, prompt: "Edit", waitMs: 0 });
    refused.mockRestore();
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(task.detached).toBeUndefined();
    await runner.shutdownAll();
    expect(listTasks(10, home)).toMatchObject([{ status: "cancelled", taskId: task.taskId }]);
  });

  it("rejects traversal and redirected cancellation requests", () => {
    const home = makeTempDir();
    const task = running(home);
    const outside = path.join(makeTempDir(), "outside");
    fs.writeFileSync(outside, "untouched");
    fs.symlinkSync(outside, path.join(home, "tasks", task.taskId, ".cancel"));
    expect(() => requestCancellation(task.taskId, home)).toThrow();
    expect(() => requestCancellation("../escape", home)).toThrow();
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched");
  });
});
