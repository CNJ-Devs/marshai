import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { formatCompactTaskOutcome, waitForTasks } from "../src/wait.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-wait-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRecord(
  home: string,
  taskId: string,
  status: TaskRecord["status"]
): TaskRecord {
  const taskDir = path.join(home, "tasks", taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const logPath = path.join(taskDir, "output.log");
  fs.writeFileSync(logPath, "line 1\nline 2\nline 3\n", "utf8");
  const now = new Date().toISOString();
  const record: TaskRecord = {
    taskId,
    kind: "run",
    executor: "codex",
    adapter: "codex",
    cwd: "/repo",
    status,
    createdAt: now,
    updatedAt: now,
    logPath,
    outputPath: path.join(taskDir, "last-message.txt"),
    ...(status === "completed"
      ? {
          result: {
            status: "completed",
            summary: `Done ${taskId}`,
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          },
        }
      : {}),
    ...(status === "failed" ? { error: "Boom" } : {}),
  };
  saveTask(record, home);
  return record;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("waitForTasks", () => {
  it("returns immediately for terminal tasks and omits log_tail on clean structured completion", async () => {
    const home = makeTempDir();
    makeRecord(home, "tsk_done", "completed");
    makeRecord(home, "tsk_err", "failed");

    const doneRes = await waitForTasks({
      taskIds: ["tsk_done"],
      marshaiHome: home,
    });
    expect(doneRes.timedOut).toBe(false);
    expect(doneRes.tasks[0]?.status).toBe("completed");
    expect(doneRes.tasks[0]?.result?.summary).toBe("Done tsk_done");
    expect(doneRes.tasks[0]?.log_tail).toBeUndefined();

    const errRes = await waitForTasks({
      taskIds: ["tsk_err"],
      marshaiHome: home,
    });
    expect(errRes.tasks[0]?.status).toBe("failed");
    expect(errRes.tasks[0]?.log_tail).toContain("line 3");
  });

  it("waits until running tasks complete in both all and any modes", async () => {
    const home = makeTempDir();
    const rec1 = makeRecord(home, "tsk_1", "running");
    const rec2 = makeRecord(home, "tsk_2", "running");

    setTimeout(() => {
      saveTask(
        {
          ...rec1,
          status: "completed",
          result: {
            status: "completed",
            summary: "First done",
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          },
        },
        home
      );
    }, 35);

    const anyRes = await waitForTasks({
      taskIds: ["tsk_1", "tsk_2"],
      mode: "any",
      timeoutMs: 2000,
      pollIntervalMs: 30,
      marshaiHome: home,
    });
    expect(anyRes.timedOut).toBe(false);
    expect(anyRes.tasks[0]?.status).toBe("completed");
    expect(anyRes.tasks[1]?.status).toBe("running");

    setTimeout(() => {
      saveTask(
        {
          ...rec2,
          status: "completed",
          result: {
            status: "completed",
            summary: "Second done",
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          },
        },
        home
      );
    }, 35);

    const allRes = await waitForTasks({
      taskIds: ["tsk_1", "tsk_2"],
      mode: "all",
      timeoutMs: 2000,
      pollIntervalMs: 30,
      marshaiHome: home,
    });
    expect(allRes.timedOut).toBe(false);
    expect(allRes.tasks.every((t) => t.status === "completed")).toBe(true);
  });

  it("returns timedOut=true when timeoutMs expires while still running", async () => {
    const home = makeTempDir();
    makeRecord(home, "tsk_slow", "running");

    const res = await waitForTasks({
      taskIds: ["tsk_slow"],
      timeoutMs: 60,
      pollIntervalMs: 25,
      marshaiHome: home,
    });
    expect(res.timedOut).toBe(true);
    expect(res.tasks[0]?.status).toBe("running");
  });

  it("throws when given an unknown task_id", async () => {
    const home = makeTempDir();
    await expect(
      waitForTasks({ taskIds: ["tsk_missing"], marshaiHome: home })
    ).rejects.toThrow(/Task not found: tsk_missing/);
  });

  it("exposes worktree_path only when worktreePathVerified is true and keeps unverified paths diagnostic", () => {
    const home = makeTempDir();
    const base = makeRecord(home, "tsk_wt", "completed");

    const rejected = formatCompactTaskOutcome({
      ...base,
      worktree: true,
      worktreePath: "/tmp/rejected-wt",
      worktreePathVerified: false,
    });
    expect(rejected.worktree_path).toBeNull();
    expect(rejected.worktree_path_verified).toBe(false);
    expect(rejected.reported_worktree_path).toBe("/tmp/rejected-wt");

    const legacyOrRunning = formatCompactTaskOutcome({
      ...base,
      worktree: true,
      worktreePath: "/tmp/unverified-wt",
      worktreePathVerified: undefined,
    });
    expect(legacyOrRunning.worktree_path).toBeNull();
    expect(legacyOrRunning.worktree_path_verified).toBe(false);
    expect(legacyOrRunning.reported_worktree_path).toBe("/tmp/unverified-wt");

    const verified = formatCompactTaskOutcome({
      ...base,
      worktree: true,
      worktreePath: "/tmp/verified-wt",
      worktreePathVerified: true,
    });
    expect(verified.worktree_path).toBe("/tmp/verified-wt");
    expect(verified.worktree_path_verified).toBe(true);
    expect(verified.reported_worktree_path).toBeUndefined();
  });

  it("isolates raw_last_message on clean structured completions and surfaces it when requested or non-clean", async () => {
    const home = makeTempDir();
    const clean = makeRecord(home, "tsk_fw_clean", "completed");
    clean.rawLastMessage = "Verbose clean raw payload";
    saveTask(clean, home);

    const blocked = makeRecord(home, "tsk_fw_blocked", "completed");
    blocked.result = {
      status: "blocked",
      summary: "Blocked on missing key.",
      changed_files: [],
      commands_run: [],
      blockers: ["missing key"],
      next_steps: [],
    };
    blocked.rawLastMessage = "Blocked raw payload";
    saveTask(blocked, home);

    const noRawFallback = makeRecord(home, "tsk_fw_disk", "completed");
    fs.writeFileSync(noRawFallback.outputPath, "Disk fallback raw output", "utf8");
    saveTask(noRawFallback, home);

    const defaultWait = await waitForTasks({
      taskIds: ["tsk_fw_clean"],
      marshaiHome: home,
    });
    expect(defaultWait.tasks[0]?.raw_last_message).toBeUndefined();
    expect(defaultWait.tasks[0]?.log_tail).toBeUndefined();

    const optInWait = await waitForTasks({
      taskIds: ["tsk_fw_clean", "tsk_fw_disk"],
      marshaiHome: home,
      includeRaw: true,
    });
    expect(optInWait.tasks[0]?.raw_last_message).toBe("Verbose clean raw payload");
    expect(optInWait.tasks[1]?.raw_last_message).toBe("Disk fallback raw output");

    const blockedWait = await waitForTasks({
      taskIds: ["tsk_fw_blocked"],
      marshaiHome: home,
    });
    expect(blockedWait.tasks[0]?.raw_last_message).toBe("Blocked raw payload");
    expect(blockedWait.tasks[0]?.log_tail).toContain("line 3");
  });
});
