import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import {
  captureProcessStartTime,
  inspectRecordedProcess,
  reconcileStaleRunningTask,
  type ProcessProbeFn,
} from "../src/liveness.js";
import { TaskRunner } from "../src/runner.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { createMarshaiServer } from "../src/server.js";
import { loadTask, saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import { waitForTasks } from "../src/wait.js";

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

function makeTempDir(prefix = "marshai-liveness-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function spawnSleeper(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
    stdio: "ignore",
  });
  spawnedChildren.push(child);
  return child;
}

function seedRunningTask(
  home: string,
  taskId: string,
  overrides: Partial<TaskRecord> = {},
  options?: { partialOutput?: string }
): TaskRecord {
  const taskDir = path.join(home, "tasks", taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const logPath = path.join(taskDir, "output.log");
  const outputPath = path.join(taskDir, "last-message.txt");
  fs.writeFileSync(logPath, '{"type":"thread.started"}\n{"type":"turn_aborted","reason":"interrupted"}\n', "utf8");
  if (options?.partialOutput !== undefined) {
    fs.writeFileSync(outputPath, options.partialOutput, "utf8");
  }
  const createdAt = overrides.createdAt ?? new Date(Date.now() - 60_000).toISOString();
  const updatedAt = overrides.updatedAt ?? createdAt;
  const touchDate = new Date(Date.parse(updatedAt));
  fs.utimesSync(logPath, touchDate, touchDate);
  const record: TaskRecord = {
    taskId,
    kind: "run",
    executor: "codex",
    adapter: "codex",
    cwd: home,
    status: "running",
    createdAt,
    updatedAt,
    logPath,
    outputPath,
    ...overrides,
  };
  saveTask(record, home);
  return record;
}

afterEach(() => {
  for (const child of spawnedChildren.splice(0)) {
    try {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      // Ignore already exited child.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Stale running task liveness, reconciliation, cross-process cancel & status hints (PR #31)", () => {
  it("reconciles dead, zombie, and PID-reused running tasks immediately in waitForTasks instead of hanging", async () => {
    const home = makeTempDir();
    const deadPid = 999_991;
    const zombiePid = 999_992;
    const reusedPid = 999_993;

    seedRunningTask(
      home,
      "tsk_dead",
      { pid: deadPid, pidStartedAt: "darwin:Mon Dec 28 01:00:00 2026", ownerPid: 999_990 },
      { partialOutput: "Partial audit output before abort" }
    );
    seedRunningTask(home, "tsk_zombie", { pid: zombiePid, ownerPid: 999_990 });
    seedRunningTask(home, "tsk_reused", {
      pid: reusedPid,
      pidStartedAt: "darwin:Mon Dec 28 01:00:00 2026",
      ownerPid: 999_990,
    });

    const probeFn: ProcessProbeFn = (pid) => {
      if (pid === zombiePid) {
        return { alive: false, state: "zombie", canSignal: false };
      }
      if (pid === reusedPid) {
        return {
          alive: true,
          state: "running",
          startedAt: "darwin:Mon Dec 28 11:30:00 2026",
          startMs: Date.now(),
          canSignal: true,
        };
      }
      return { alive: false, state: "exited", canSignal: false };
    };

    const res = await waitForTasks({
      taskIds: ["tsk_dead", "tsk_zombie", "tsk_reused"],
      mode: "all",
      timeoutMs: 5_000,
      pollIntervalMs: 25,
      marshaiHome: home,
      probeFn,
    });

    expect(res.timedOut).toBe(false);
    expect(res.tasks.map((t) => t.status)).toEqual(["failed", "failed", "failed"]);
    expect(res.tasks[0]?.error).toMatch(/exited unexpectedly/i);
    expect(res.tasks[0]?.raw_last_message).toBe("Partial audit output before abort");
    expect(res.tasks[0]?.log_tail).toContain("turn_aborted");
    expect(res.tasks[1]?.error).toMatch(/zombie/i);
    expect(res.tasks[2]?.error).toMatch(/PID reused/i);

    // Persisted meta.json is converged to terminal failed on disk
    expect(loadTask("tsk_dead", home)?.status).toBe("failed");
    expect(loadTask("tsk_zombie", home)?.status).toBe("failed");
    expect(loadTask("tsk_reused", home)?.status).toBe("failed");
  });

  it("detects PID reuse on legacy tasks without pidStartedAt via OS process startMs vs createdAt", () => {
    const oldCreated = "2026-12-27T09:00:00.000Z";
    const reusedLater = inspectRecordedProcess({
      pid: 3017,
      createdAt: oldCreated,
      probeFn: () => ({
        alive: true,
        state: "running",
        startedAt: "darwin:Mon Dec 28 10:00:00 2026",
        startMs: Date.parse("2026-12-28T10:00:00.000Z"),
        canSignal: true,
      }),
    });
    expect(reusedLater).toEqual({ status: "dead", reason: "pid_reused" });

    const reusedEarlierDaemon = inspectRecordedProcess({
      pid: 3017,
      createdAt: oldCreated,
      probeFn: () => ({
        alive: true,
        state: "running",
        startedAt: "darwin:Sun Dec 27 08:00:00 2026",
        startMs: Date.parse("2026-12-27T08:00:00.000Z"),
        canSignal: true,
      }),
    });
    expect(reusedEarlierDaemon).toEqual({ status: "dead", reason: "pid_reused" });

    const matchingLegacy = inspectRecordedProcess({
      pid: 3017,
      createdAt: oldCreated,
      probeFn: () => ({
        alive: true,
        state: "running",
        startedAt: "darwin-utc:Sun Dec 27 09:00:02 2026",
        startMs: Date.parse("2026-12-27T09:00:02.000Z"),
        canSignal: true,
      }),
    });
    // Legacy records without pidStartedAt NEVER escalate to alive_verified (protects against PID reuse inside window).
    expect(matchingLegacy).toEqual({ status: "alive_unverified", canSignal: true });

    // Long-lived owner MCP server started hours BEFORE createdAt must NOT be classified dead/pid_reused!
    const longLivedOwner = inspectRecordedProcess({
      pid: 4001,
      createdAt: oldCreated,
      role: "owner",
      probeFn: () => ({
        alive: true,
        state: "running",
        startedAt: "darwin-utc:Sat Dec 26 01:00:00 2026",
        startMs: Date.parse("2026-12-26T01:00:00.000Z"),
        canSignal: true,
      }),
    });
    expect(longLivedOwner).toEqual({ status: "alive_unverified", canSignal: true });
  });

  it("respects finalization grace window even when stdout/stderr was silent long before exit so clean completion is never clobbered", async () => {
    const home = makeTempDir();
    // Simulate a task whose output.log was quiet for 10 minutes before the child exited cleanly
    // while its live owner MCP server (booted 2 hours earlier, no ownerPidStartedAt) is running git status.
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const rec = seedRunningTask(home, "tsk_grace", {
      pid: 888_001,
      ownerPid: 888_002,
      createdAt: tenMinAgo,
      updatedAt: tenMinAgo,
    });

    const probeFn: ProcessProbeFn = (pid) => {
      if (pid === 888_002) {
        return {
          alive: true,
          state: "running",
          startedAt: "darwin-utc:owner-alive",
          startMs: Date.now() - 2 * 3600_000,
          canSignal: true,
        };
      }
      return { alive: false, state: "exited", canSignal: false };
    };

    // First dead observation stamps .dead-seen and MUST NOT immediately fail the task despite 10m-old log
    const withinGrace = reconcileStaleRunningTask(rec, {
      marshaiHome: home,
      graceMs: 3_000,
      probeFn,
    });
    expect(withinGrace.reconciled).toBe(false);
    expect(withinGrace.record.status).toBe("running");

    // Simulate live owner finishing finalizeExecutionSnapshot() 80ms later
    setTimeout(() => {
      saveTask(
        {
          ...rec,
          status: "completed",
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          result: {
            status: "completed",
            summary: "Cleanly finalized by owner",
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          },
        },
        home
      );
    }, 80);

    const waited = await waitForTasks({
      taskIds: ["tsk_grace"],
      timeoutMs: 2_000,
      pollIntervalMs: 25,
      staleGraceMs: 500,
      marshaiHome: home,
      probeFn,
    });
    expect(waited.timedOut).toBe(false);
    expect(waited.tasks[0]?.status).toBe("completed");
    expect(waited.tasks[0]?.result?.summary).toBe("Cleanly finalized by owner");
  });

  it("reconciles no-PID running tasks immediately when ownerPid died before post-spawn PID persistence", async () => {
    const home = makeTempDir();
    seedRunningTask(home, "tsk_dead_owner_nopid", {
      ownerPid: 777_999,
      ownerPidStartedAt: "darwin-utc:dead-owner",
    });

    const res = await waitForTasks({
      taskIds: ["tsk_dead_owner_nopid"],
      timeoutMs: 2_000,
      pollIntervalMs: 25,
      marshaiHome: home,
      probeFn: () => ({ alive: false, state: "exited", canSignal: false }),
    });
    expect(res.timedOut).toBe(false);
    expect(res.tasks[0]?.status).toBe("failed");
    expect(res.tasks[0]?.error).toMatch(/owning MarshAI server process exited/i);
    expect(loadTask("tsk_dead_owner_nopid", home)?.status).toBe("failed");
  });

  it("handles cross-restart marshai_cancel: cleans dead/reused tasks safely, kills real live orphans, and never emits contradictory messages", async () => {
    const home = makeTempDir();
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    // 1. Dead task across restart -> reconciled to cancelled, signalSent=false, no contradictory message
    seedRunningTask(home, "tsk_stale_cancel", { pid: 777_001, ownerPid: 777_000 });
    // 2. PID-reused task -> NEVER sends OS signal to unrelated process, reconciles to cancelled
    seedRunningTask(home, "tsk_reused_cancel", {
      pid: 777_002,
      pidStartedAt: "darwin:old-process",
      ownerPid: 777_000,
    });
    // 3. Unverified PID / EPERM -> refuses to signal, non-contradictory message
    seedRunningTask(home, "tsk_eperm_cancel", { pid: 777_003 });
    // 4. Missing PID -> refuses to signal, non-contradictory message
    seedRunningTask(home, "tsk_nopid_cancel", {});

    const signalsSent: Array<{ pid: number; signal: string }> = [];
    const terminalEvents: TaskRecord[] = [];
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      crossProcessKillGraceMs: 120,
      probeFn: (pid) => {
        if (pid === 777_002) {
          return {
            alive: true,
            state: "running",
            startedAt: "darwin:brand-new-unrelated-process",
            canSignal: true,
          };
        }
        if (pid === 777_003) {
          return { alive: true, state: "running", canSignal: false };
        }
        return { alive: false, state: "exited", canSignal: false };
      },
      signalFn: (pid, signal) => {
        signalsSent.push({ pid, signal });
      },
      onTaskTerminal: (rec) => terminalEvents.push(rec),
    });

    const staleRes = await runner.cancel("tsk_stale_cancel");
    expect(staleRes.signalSent).toBe(false);
    expect(staleRes.task.status).toBe("cancelled");
    expect(staleRes.message).not.toMatch(/is not running \(status: running\)/i);
    expect(loadTask("tsk_stale_cancel", home)?.status).toBe("cancelled");

    const reusedRes = await runner.cancel("tsk_reused_cancel");
    expect(reusedRes.signalSent).toBe(false);
    expect(reusedRes.task.status).toBe("cancelled");
    expect(signalsSent).toEqual([]);

    const epermRes = await runner.cancel("tsk_eperm_cancel");
    expect(epermRes.signalSent).toBe(false);
    expect(epermRes.task.status).toBe("running");
    expect(epermRes.message).not.toMatch(/is not running \(status: running\)/i);
    expect(signalsSent).toEqual([]);

    const noPidRes = await runner.cancel("tsk_nopid_cancel");
    expect(noPidRes.signalSent).toBe(false);
    expect(noPidRes.task.status).toBe("running");
    expect(noPidRes.message).not.toMatch(/is not running \(status: running\)/i);

    expect(terminalEvents.map((t) => t.taskId).sort()).toEqual([
      "tsk_reused_cancel",
      "tsk_stale_cancel",
    ]);

    // 5. Real live orphaned child process killed by a fresh TaskRunner (empty this.active) on POSIX
    const orphanChild = spawnSleeper();
    await new Promise<void>((resolve, reject) => {
      orphanChild.once("spawn", () => resolve());
      orphanChild.once("error", reject);
    });
    const orphanPid = orphanChild.pid!;
    const orphanStartedAt = captureProcessStartTime(orphanPid);
    seedRunningTask(home, "tsk_live_orphan", {
      pid: orphanPid,
      ...(orphanStartedAt ? { pidStartedAt: orphanStartedAt } : {}),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const freshRunner = new TaskRunner({ marshaiHome: home, configPath });
    expect(freshRunner.isActive("tsk_live_orphan")).toBe(false);
    const killRes = await freshRunner.cancel("tsk_live_orphan");
    if (process.platform === "win32" || !orphanStartedAt) {
      // Without OS start-time fingerprinting, cancel safely refuses to signal an unverified PID.
      expect(killRes.signalSent).toBe(false);
    } else {
      expect(killRes.signalSent).toBe(true);
      expect(killRes.task.status).toBe("cancelled");
      expect(loadTask("tsk_live_orphan", home)?.status).toBe("cancelled");
    }

    // 6. Legacy in-window task without pidStartedAt refuses to send SIGTERM/SIGKILL (no PID-reuse kill)
    seedRunningTask(home, "tsk_legacy_unverified", {
      pid: 777_004,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const legacySignals: string[] = [];
    const legacyRunner = new TaskRunner({
      marshaiHome: home,
      configPath,
      probeFn: () => ({
        alive: true,
        state: "running",
        startedAt: "darwin-utc:in-window",
        startMs: Date.now(),
        canSignal: true,
      }),
      signalFn: (_pid, sig) => legacySignals.push(sig),
    });
    const legacyCancelRes = await legacyRunner.cancel("tsk_legacy_unverified");
    expect(legacyCancelRes.signalSent).toBe(false);
    expect(legacyCancelRes.task.status).toBe("running");
    expect(legacySignals).toEqual([]);
  });

  it("escalates SIGTERM to SIGKILL when a verified cross-process task ignores SIGTERM", async () => {
    const home = makeTempDir();
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    seedRunningTask(home, "tsk_stubborn", {
      pid: 666_100,
      pidStartedAt: "darwin:stubborn",
      ownerPid: 666_000,
    });

    let alive = true;
    const signals: string[] = [];
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      crossProcessKillGraceMs: 120,
      probeFn: (pid) => {
        if (pid === 666_100 && alive) {
          return { alive: true, state: "running", startedAt: "darwin:stubborn", canSignal: true };
        }
        return { alive: false, state: "exited", canSignal: false };
      },
      signalFn: (_pid, sig) => {
        signals.push(sig);
        if (sig === "SIGKILL") {
          alive = false;
        }
      },
    });

    const res = await runner.cancel("tsk_stubborn");
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(res.signalSent).toBe(true);
    expect(res.task.status).toBe("cancelled");
  }, 10_000);

  it("never misleads callers with 'marshai wait' hints in marshai_status for dead/grace/no-pid tasks and updates DashboardService accurately", async () => {
    const home = makeTempDir();
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const nowIso = new Date().toISOString();
    // 1. Dead task with dead owner -> auto-reconciled to failed on marshai_status
    seedRunningTask(home, "tsk_status_dead", { pid: 555_001, ownerPid: 555_000 });
    // 2. Dead task inside grace window (live owner) -> process_alive: false, NO 'marshai wait' hint
    seedRunningTask(home, "tsk_status_grace", {
      pid: 555_002,
      ownerPid: 555_010,
      ownerPidStartedAt: "darwin:live-owner",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    // 3. Running task with no recorded PID -> process_alive: null, warning hint (no unbounded marshai wait)
    seedRunningTask(home, "tsk_status_nopid", { createdAt: nowIso, updatedAt: nowIso });
    // 4. Cross-process live verified task -> status: running, is_active: false, process_alive: true
    seedRunningTask(home, "tsk_status_cross_live", {
      pid: 555_003,
      pidStartedAt: "darwin:cross-live",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const probeFn: ProcessProbeFn = (pid) => {
      if (pid === 555_010) {
        return { alive: true, state: "running", startedAt: "darwin:live-owner", canSignal: true };
      }
      if (pid === 555_003) {
        return { alive: true, state: "running", startedAt: "darwin:cross-live", canSignal: true };
      }
      return { alive: false, state: "exited", canSignal: false };
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      staleGraceMs: 60_000,
      probeFn,
    });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "status-test", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const deadRes = JSON.parse(
        (
          (await client.callTool({ name: "marshai_status", arguments: { task_id: "tsk_status_dead" } }))
            .content[0] as { text: string }
        ).text
      ) as { status: string; is_active: boolean; hint?: string; error?: string };
      expect(deadRes.status).toBe("failed");
      expect(deadRes.is_active).toBe(false);
      expect(deadRes.hint).toBeUndefined();
      expect(deadRes.error).toMatch(/exited unexpectedly/i);

      const graceRes = JSON.parse(
        (
          (await client.callTool({ name: "marshai_status", arguments: { task_id: "tsk_status_grace" } }))
            .content[0] as { text: string }
        ).text
      ) as { status: string; is_active: boolean; process_alive?: boolean | null; hint?: string };
      expect(graceRes.status).toBe("running");
      expect(graceRes.is_active).toBe(false);
      expect(graceRes.process_alive).toBe(false);
      expect(graceRes.hint).not.toContain("marshai wait");
      expect(graceRes.hint).toMatch(/marshai_cancel/i);

      const noPidRes = JSON.parse(
        (
          (await client.callTool({ name: "marshai_status", arguments: { task_id: "tsk_status_nopid" } }))
            .content[0] as { text: string }
        ).text
      ) as { status: string; is_active: boolean; process_alive?: boolean | null; hint?: string };
      expect(noPidRes.status).toBe("running");
      expect(noPidRes.is_active).toBe(false);
      expect(noPidRes.process_alive).toBeNull();
      expect(noPidRes.hint).not.toContain("run 'marshai wait");

      const liveRes = JSON.parse(
        (
          (await client.callTool({ name: "marshai_status", arguments: { task_id: "tsk_status_cross_live" } }))
            .content[0] as { text: string }
        ).text
      ) as { status: string; is_active: boolean; process_alive?: boolean | null; hint?: string };
      expect(liveRes.status).toBe("running");
      expect(liveRes.is_active).toBe(false);
      expect(liveRes.process_alive).toBe(true);
      expect(liveRes.hint).toContain("another local process");
      expect(liveRes.hint).toContain("marshai wait");

      // marshai_cancel on un-cancellable no-PID task must NOT emit misleading "run 'marshai wait'" hint
      const cancelNoPidRes = JSON.parse(
        (
          (await client.callTool({ name: "marshai_cancel", arguments: { task_id: "tsk_status_nopid" } }))
            .content[0] as { text: string }
        ).text
      ) as { signal_sent: boolean; message: string; task: { status: string; hint?: string } };
      expect(cancelNoPidRes.signal_sent).toBe(false);
      expect(cancelNoPidRes.task.status).toBe("running");
      expect(cancelNoPidRes.task.hint).not.toContain("run 'marshai wait");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }

    // DashboardService in MCP mode marks cross-process verified task as cancellable & reconciles dead ones
    seedRunningTask(home, "tsk_dash_dead", { pid: 555_099, ownerPid: 555_000 });
    const mcpService = new MarshaiDashboardService({
      marshaiHome: home,
      configPath,
      runner,
      mode: "mcp",
      runtimeInfoFn: () => inspectServerRuntime(),
    });
    const list = mcpService.listTasks({ status: "all" });
    const dashDead = list.tasks.find((t) => t.task_id === "tsk_dash_dead");
    const dashLive = list.tasks.find((t) => t.task_id === "tsk_status_cross_live");
    expect(dashDead?.status).toBe("failed");
    expect(dashLive?.status).toBe("running");
    expect(dashLive?.cancellable).toBe(true);

    // DashboardService in read-only HTTP mode never mutates disk, yet flags dead task as orphaned
    seedRunningTask(home, "tsk_http_dead", { pid: 999_999_991 });
    const httpService = new MarshaiDashboardService({
      marshaiHome: home,
      configPath,
      mode: "http",
      runtimeInfoFn: () => inspectServerRuntime(),
    });
    const httpList = httpService.listTasks({ status: "all" });
    const httpDead = httpList.tasks.find((t) => t.task_id === "tsk_http_dead");
    expect(httpDead?.status).toBe("running");
    expect(httpDead?.liveness).toBe("orphaned");
    expect(loadTask("tsk_http_dead", home)?.status).toBe("running");
  });

  it("reconciles a real exited OS process via live probeLocalProcess and fails closed on symlinked task dirs", async () => {
    const home = makeTempDir();
    // Spawn a real process, record its real OS PID + start fingerprint, then let it exit cleanly.
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    const realPid = child.pid!;
    const realStartedAt = captureProcessStartTime(realPid);
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("close", () => resolve());
    });

    // Leave meta.json stuck in "running" as if the MCP host died before finalizing.
    const oldTime = new Date(Date.now() - 25_000).toISOString();
    seedRunningTask(home, "tsk_real_dead_os", {
      pid: realPid,
      ...(realStartedAt ? { pidStartedAt: realStartedAt } : {}),
      createdAt: oldTime,
      updatedAt: oldTime,
    });

    const res = await waitForTasks({
      taskIds: ["tsk_real_dead_os"],
      timeoutMs: 3_000,
      pollIntervalMs: 25,
      marshaiHome: home,
    });
    expect(res.timedOut).toBe(false);
    expect(res.tasks[0]?.status).toBe("failed");
    expect(loadTask("tsk_real_dead_os", home)?.status).toBe("failed");

    // Symlinked taskDir and symlinked meta.json must fail closed (never write outside MARSHAI_HOME)
    if (process.platform !== "win32") {
      const outsideDir = makeTempDir("marshai-outside-");
      const symTaskId = "tsk_symlink_escape";
      fs.mkdirSync(path.join(home, "tasks"), { recursive: true });
      fs.symlinkSync(outsideDir, path.join(home, "tasks", symTaskId));
      const fakeRec: TaskRecord = {
        taskId: symTaskId,
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: home,
        status: "running",
        createdAt: oldTime,
        updatedAt: oldTime,
        logPath: path.join(outsideDir, "output.log"),
        outputPath: path.join(outsideDir, "last-message.txt"),
        pid: realPid,
      };
      const symRes = reconcileStaleRunningTask(fakeRec, {
        marshaiHome: home,
        forceImmediate: true,
      });
      expect(symRes.reconciled).toBe(false);
      expect(fs.existsSync(path.join(outsideDir, ".reconcile.lock"))).toBe(false);
      expect(fs.existsSync(path.join(outsideDir, "meta.json"))).toBe(false);

      // Symlinked meta.json inside a real taskDir also fails closed
      const symMetaTaskId = "tsk_symlink_meta";
      const symMetaDir = path.join(home, "tasks", symMetaTaskId);
      fs.mkdirSync(symMetaDir, { recursive: true });
      const outsideMeta = path.join(outsideDir, "target-meta.json");
      fs.writeFileSync(outsideMeta, JSON.stringify({ ...fakeRec, taskId: symMetaTaskId }), "utf8");
      fs.symlinkSync(outsideMeta, path.join(symMetaDir, "meta.json"));
      const symMetaRes = reconcileStaleRunningTask(
        { ...fakeRec, taskId: symMetaTaskId },
        { marshaiHome: home, forceImmediate: true }
      );
      expect(symMetaRes.reconciled).toBe(false);
      expect(JSON.parse(fs.readFileSync(outsideMeta, "utf8")).status).toBe("running");
    }
  });
});
