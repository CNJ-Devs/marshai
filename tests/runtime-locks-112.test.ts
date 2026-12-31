import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SessionAdapter } from "../src/adapters/acp.js";
import {
  isStructuredTaskResult,
  parseJsonEnvelopeOutput,
  parseOutputFile,
  tryParseStructuredFromText,
} from "../src/adapters/parse.js";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import {
  getLegionPaths,
  withLegionFileLock,
  withLegionFileLockSync,
} from "../src/legion/store.js";
import {
  acquireTaskStateLock,
  captureCurrentProcessIdentity,
  TaskStateLockContentionError,
  withTaskStateLock,
} from "../src/liveness.js";
import { TaskRunner } from "../src/runner.js";
import {
  createTaskDir,
  createTaskId,
  loadTask,
  saveTask,
  saveTaskPrompt,
} from "../src/store.js";
import type { SpawnFn, TaskRecord } from "../src/types.js";
import { inspectSetup, updateSetupTrust } from "../src/worktree-setup.js";
import {
  cleanupRepoTemplate,
  createTempTracker,
  FakeChildProcess,
  gitCmd,
  initRepo,
  isolatedRunnerEnv,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
const spawnedChildren: ChildProcess[] = [];

function spawnSleeper(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
    stdio: "ignore",
  });
  spawnedChildren.push(child);
  return child;
}

function makeTaskRecord(home: string, taskId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  const paths = createTaskDir(taskId, home);
  const now = new Date().toISOString();
  return {
    taskId,
    kind: "run",
    executor: "codex",
    adapter: "codex",
    cwd: home,
    status: "running",
    createdAt: now,
    updatedAt: now,
    logPath: paths.logPath,
    outputPath: paths.outputPath,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const child of spawnedChildren.splice(0)) {
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {
      // Ignore already exited child.
    }
  }
  cleanupTempDirs();
});

afterAll(() => {
  cleanupRepoTemplate();
});

describe("Issue #112 — Legion lock mutual exclusion & recovery", () => {
  it("uses atomic directory+token lock and never breaks a live holder even when age >= 30s", async () => {
    const home = makeTempDir("marshai-112-legion-");
    const legionId = "live_holder";
    const paths = getLegionPaths(legionId, home);

    let observedLockIsDir = false;
    let observedTokenCount = 0;
    const holder = spawnSleeper();
    await new Promise<void>((resolve, reject) => {
      holder.once("spawn", () => resolve());
      holder.once("error", reject);
    });

    // Verify normal acquire creates a directory with a single token and cleans up on release.
    withLegionFileLockSync(
      legionId,
      () => {
        const stat = fs.lstatSync(paths.lockPath);
        observedLockIsDir = stat.isDirectory();
        observedTokenCount = fs.readdirSync(paths.lockPath).length;
      },
      home
    );
    expect(observedLockIsDir).toBe(true);
    expect(observedTokenCount).toBe(1);
    expect(fs.existsSync(paths.lockPath)).toBe(false);

    // Seed a live child's directory+token lock backdated by 120 seconds (> 30s).
    fs.mkdirSync(paths.lockPath, { recursive: true });
    const liveToken = `${holder.pid}-11111111-1111-4111-8111-111111111111`;
    const tokenPath = path.join(paths.lockPath, liveToken);
    fs.writeFileSync(tokenPath, "", { mode: 0o600 });
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(tokenPath, oldTime, oldTime);
    fs.utimesSync(paths.lockPath, oldTime, oldTime);

    expect(() =>
      withLegionFileLockSync(legionId, () => "should-not-run", home, { waitMs: 80 })
    ).toThrow(/Timed out acquiring legion state lock/);
    await expect(
      withLegionFileLock(legionId, () => "should-not-run", home, { waitMs: 80 })
    ).rejects.toThrow(/Timed out acquiring legion state lock/);

    // Live holder's lock and token must still be completely intact.
    expect(fs.lstatSync(paths.lockPath).isDirectory()).toBe(true);
    expect(fs.readdirSync(paths.lockPath)).toEqual([liveToken]);

    // Once the holder dies, stale recovery cleans up its exact token and acquires cleanly.
    holder.kill("SIGKILL");
    await new Promise<void>((resolve) => {
      if (holder.exitCode !== null || holder.signalCode !== null) resolve();
      else holder.once("close", () => resolve());
    });

    const recovered = await withLegionFileLock(legionId, () => "acquired-after-exit", home, {
      waitMs: 500,
    });
    expect(recovered).toBe("acquired-after-exit");
    expect(fs.existsSync(paths.lockPath)).toBe(false);
  });

  it("never lets a delayed stale-lock recoverer delete a newly acquired successor lock", async () => {
    const home = makeTempDir("marshai-112-successor-");
    const legionId = "successor_safety";
    const paths = getLegionPaths(legionId, home);
    fs.mkdirSync(paths.lockPath, { recursive: true });

    // Seed a dead owner's token.
    const deadToken = `999999999-22222222-2222-4222-8222-222222222222`;
    fs.writeFileSync(path.join(paths.lockPath, deadToken), "", { mode: 0o600 });

    // Intercept the stale token removal inside recoverer A right before it deletes deadToken,
    // simulating recoverer B winning recovery and installing a live successor token first.
    const successorToken = `${process.pid}-33333333-3333-4333-8333-333333333333`;
    const rawRmSync = fs.rmSync;
    let swappedToSuccessor = false;
    const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((target, opts) => {
      const targetStr = String(target);
      if (!swappedToSuccessor && targetStr === path.join(paths.lockPath, deadToken)) {
        swappedToSuccessor = true;
        // Peer B recovers deadToken and immediately claims .lock with live successorToken.
        rawRmSync(targetStr, { force: true });
        fs.rmdirSync(paths.lockPath);
        const successorPending = path.join(paths.legionDir, `.peer.${successorToken}.tmp`);
        fs.mkdirSync(successorPending, { mode: 0o700 });
        fs.writeFileSync(path.join(successorPending, successorToken), "", { flag: "wx", mode: 0o600 });
        fs.renameSync(successorPending, paths.lockPath);
      }
      rawRmSync(target, opts);
    });

    try {
      // Recoverer A must NOT unlink successorToken or remove successor's .lock directory!
      expect(() =>
        withLegionFileLockSync(legionId, () => "must-not-enter", home, { waitMs: 80 })
      ).toThrow(/Timed out acquiring legion state lock/);
      expect(swappedToSuccessor).toBe(true);
      expect(fs.lstatSync(paths.lockPath).isDirectory()).toBe(true);
      expect(fs.readdirSync(paths.lockPath)).toEqual([successorToken]);
    } finally {
      rmSpy.mockRestore();
      fs.rmSync(paths.lockPath, { recursive: true, force: true });
    }
  });

  it("migrates stale legacy regular-file locks safely without breaking live legacy holders or following symlinks", async () => {
    const home = makeTempDir("marshai-112-legacy-");
    const legionId = "legacy_lock";
    const paths = getLegionPaths(legionId, home);
    fs.mkdirSync(paths.legionDir, { recursive: true });

    // 1. Live legacy regular-file lock (backdated > 30s) must NOT be broken.
    fs.writeFileSync(paths.lockPath, `${process.pid}\n`, "utf8");
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(paths.lockPath, oldTime, oldTime);

    expect(() =>
      withLegionFileLockSync(legionId, () => "nope", home, { waitMs: 60 })
    ).toThrow(/Timed out acquiring legion state lock/);
    expect(fs.lstatSync(paths.lockPath).isFile()).toBe(true);

    // 2. Dead PID in legacy regular-file lock is cleaned and migrated to directory+token.
    fs.writeFileSync(paths.lockPath, "999999999\n", "utf8");
    let migratedToDir = false;
    await withLegionFileLock(
      legionId,
      () => {
        migratedToDir = fs.lstatSync(paths.lockPath).isDirectory();
      },
      home,
      { waitMs: 500 }
    );
    expect(migratedToDir).toBe(true);
    expect(fs.existsSync(paths.lockPath)).toBe(false);

    // 3. Symlink at .lock fails closed without touching target.
    if (process.platform !== "win32") {
      const target = path.join(home, "outside.txt");
      fs.writeFileSync(target, "keep", "utf8");
      fs.symlinkSync(target, paths.lockPath);
      expect(() =>
        withLegionFileLockSync(legionId, () => "nope", home, { waitMs: 60 })
      ).toThrow(/symlink/i);
      expect(fs.readFileSync(target, "utf8")).toBe("keep");
    }
  });

  it("serializes concurrent async lock acquisitions with strict mutual exclusion", async () => {
    const home = makeTempDir("marshai-112-mutex-");
    const legionId = "mutex_check";
    let activeHolders = 0;
    let maxConcurrent = 0;
    let completed = 0;

    await Promise.all(
      Array.from({ length: 6 }, () =>
        withLegionFileLock(
          legionId,
          async () => {
            activeHolders += 1;
            maxConcurrent = Math.max(maxConcurrent, activeHolders);
            await new Promise((resolve) => setTimeout(resolve, 15));
            completed += 1;
            activeHolders -= 1;
          },
          home,
          { waitMs: 2_000 }
        )
      )
    );

    expect(maxConcurrent).toBe(1);
    expect(completed).toBe(6);
    expect(fs.existsSync(getLegionPaths(legionId, home).lockPath)).toBe(false);
  });
});

describe("Issue #112 — Task state lock contention vs storage unavailable", () => {
  it("distinguishes acquired, contended, and unavailable lock states and fails closed on contention", () => {
    const home = makeTempDir("marshai-112-tasklock-");
    const taskId = "tsk_lock_states";
    const record = makeTaskRecord(home, taskId);
    saveTask(record, home);
    const taskDir = path.join(home, "tasks", taskId);
    const lockPath = path.join(taskDir, ".reconcile.lock");

    // 1. Normal acquire succeeds.
    const acquired = acquireTaskStateLock(taskDir, Date.now(), { waitMs: 50 });
    expect(acquired.status).toBe("acquired");

    // 2. While held by a live PID (even if backdated > 10s), second acquire returns contended and withTaskStateLock throws without calling fn().
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const contended = acquireTaskStateLock(taskDir, Date.now(), { waitMs: 40 });
    expect(contended).toEqual({ status: "contended", lockPath });

    const fn = vi.fn(() => "ran-unlocked");
    expect(() => withTaskStateLock(taskId, home, fn, { waitMs: 40 })).toThrow(
      TaskStateLockContentionError
    );
    expect(fn).not.toHaveBeenCalled();

    if (acquired.status === "acquired") acquired.release();
    expect(fs.existsSync(lockPath)).toBe(false);

    // 3. Storage unavailable (ENOSPC) returns unavailable and preserves unlocked fallback in withTaskStateLock.
    const rawOpenSync = fs.openSync;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((target, ...args) => {
      if (path.basename(String(target)) === ".reconcile.lock") {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return rawOpenSync(target, ...(args as [fs.OpenMode, fs.Mode?]));
    });
    try {
      const unavail = acquireTaskStateLock(taskDir, Date.now(), { waitMs: 40 });
      expect(unavail.status).toBe("unavailable");
      if (unavail.status === "unavailable") expect(unavail.code).toBe("ENOSPC");

      const fallbackResult = withTaskStateLock(taskId, home, () => "fallback-ran", { waitMs: 40 });
      expect(fallbackResult).toBe("fallback-ran");
    } finally {
      openSpy.mockRestore();
    }
  });

  it("refuses unlocked finalization clobber when .reconcile.lock is held by a live holder", async () => {
    const home = makeTempDir("marshai-112-finish-contend-");
    const repo = makeTempDir("marshai-112-finish-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const child = new FakeChildProcess();
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn: () => child as unknown as ChildProcess,
    });

    const started = await runner.run({ cwd: repo, prompt: "Finish", waitMs: 0 });
    const taskDir = path.join(home, "tasks", started.taskId);
    const lockPath = path.join(taskDir, ".reconcile.lock");

    // Hold .reconcile.lock with current live PID and simulate another reconciler having written failed status.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
    const reconciledOnDisk: TaskRecord = {
      ...started,
      status: "failed",
      error: "reconciled by peer",
      updatedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    };
    saveTask(reconciledOnDisk, home);

    child.stdout.end();
    child.stderr.end();
    child.emit("close", 0);

    const final = await runner.awaitCompletion(started.taskId);
    expect(final?.status).toBe("failed");
    expect(final?.error).toMatch(/contended/i);
    // Disk metadata must NOT have been overwritten unlocked by finishRecord.
    expect(loadTask(started.taskId, home)?.error).toBe("reconciled by peer");
  }, 10_000);
});

describe("Issue #112 — Persisted structured task result validation", () => {
  it("rejects partial or malformed structured results before persistence so loadTask never throws CorruptTaskMetadataError", async () => {
    const partialMissingFields = {
      status: "completed",
      summary: "Partial object missing blockers and next_steps",
      changed_files: ["src/a.ts"],
      commands_run: [],
    };
    const invalidStatus = {
      status: "SUCCESS",
      summary: "Bad enum value",
      changed_files: [],
      commands_run: [],
      blockers: [],
      next_steps: [],
    };
    const malformedCommands = {
      status: "completed",
      summary: "Wrong commands_run element type",
      changed_files: [],
      commands_run: ["pnpm test"],
      blockers: [],
      next_steps: [],
    };
    const validResult = {
      status: "completed" as const,
      summary: "All good",
      changed_files: ["src/a.ts"],
      commands_run: [{ command: "pnpm test", passed: true, notes: "ok" }],
      blockers: [],
      next_steps: [],
    };

    expect(isStructuredTaskResult(partialMissingFields)).toBe(false);
    expect(isStructuredTaskResult(invalidStatus)).toBe(false);
    expect(isStructuredTaskResult(malformedCommands)).toBe(false);
    expect(isStructuredTaskResult(validResult)).toBe(true);

    expect(tryParseStructuredFromText(JSON.stringify(partialMissingFields))).toBeUndefined();
    expect(parseJsonEnvelopeOutput(JSON.stringify({ structured_output: partialMissingFields })).result).toBeUndefined();

    const home = makeTempDir("marshai-112-schema-");
    const repo = makeTempDir("marshai-112-schema-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const outFile = path.join(home, "partial-out.json");
    fs.writeFileSync(outFile, JSON.stringify(partialMissingFields), "utf8");
    const parsedFile = parseOutputFile(outFile);
    expect(parsedFile.result).toBeUndefined();
    expect(parsedFile.rawLastMessage).toContain("Partial object");

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1]!;
      child.stdin.resume();
      child.stdin.on("end", () => {
        fs.writeFileSync(outputPath, JSON.stringify(partialMissingFields), "utf8");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn: fakeSpawn,
    });
    const record = await runner.run({ cwd: repo, prompt: "Check", waitMs: 5000 });
    expect(record.status).toBe("completed");
    expect(record.result).toBeUndefined();
    expect(record.rawLastMessage).toContain("Partial object");

    // Reloading from disk must succeed cleanly without CorruptTaskMetadataError.
    const reloaded = loadTask(record.taskId, home);
    expect(reloaded?.taskId).toBe(record.taskId);
    expect(reloaded?.result).toBeUndefined();
  });
});

describe("Issue #112 — In-process shutdown tracks pre-active startups", () => {
  it("cancels and reaps in-flight worktree setup commands and rolls back checkout on shutdownAll()", async () => {
    const home = makeTempDir("marshai-112-shutdown-home-");
    const repo = makeTempDir("marshai-112-shutdown-repo-");
    initRepo(repo);

    const pidFile = path.join(home, "setup-child.pid");
    const setupScript = path.join(repo, "slow-setup.cjs");
    fs.writeFileSync(
      setupScript,
      `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 10000);\n`,
      "utf8"
    );
    fs.mkdirSync(path.join(repo, ".marshai"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".marshai", "setup.json"),
      JSON.stringify({ setup: [{ command: process.execPath, args: ["slow-setup.cjs"] }] }),
      "utf8"
    );
    gitCmd(repo, "add", ".");
    gitCmd(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "add setup"
    );

    const realRepo = fs.realpathSync.native(repo);
    const plan = inspectSetup(realRepo)!;
    updateSetupTrust(home, realRepo, plan);

    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);
    const spawnFn = vi.fn(() => new FakeChildProcess() as unknown as ChildProcess);
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn,
    });

    const beforeWorktrees = gitCmd(repo, "worktree", "list", "--porcelain");
    const runPromise = runner.run({
      cwd: repo,
      prompt: "Edit in worktree",
      worktree: true,
      waitMs: 5000,
    });

    await vi.waitFor(() => {
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.readFileSync(pidFile, "utf8").trim()).toMatch(/^\d+$/);
    }, { timeout: 5000 });

    const setupPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    await runner.shutdownAll();

    await expect(runPromise).rejects.toThrow(/aborted|shutting down/i);
    expect(spawnFn).not.toHaveBeenCalled();

    // Setup child process must be dead (ESRCH) and worktree rolled back cleanly.
    expect(() => process.kill(setupPid, 0)).toThrow();
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(beforeWorktrees);
    expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([]);
    expect(fs.readdirSync(path.join(home, "tasks"))).toEqual([]);
  }, 10_000);

  it("aborts and drains pending SessionAdapter startup during shutdownAll()", async () => {
    const home = makeTempDir("marshai-112-session-home-");
    const repo = makeTempDir("marshai-112-session-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = getDefaultConfig();
    cfg.executors.acp_slow = {
      adapter: "acp",
      executionMode: "session",
      enabled: true,
      command: "fake-acp",
    };
    saveConfig(cfg, configPath);

    let startInvoked = false;
    let abortedObserved = false;
    const startSpy = vi
      .spyOn(SessionAdapter.prototype, "start")
      .mockImplementation((_turn, _hooks, _track, _spawnFn, signal) => {
        startInvoked = true;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              abortedObserved = true;
              setTimeout(() => reject(new Error("Session startup aborted.")), 20);
            },
            { once: true }
          );
        });
      });

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
    });

    const runPromise = runner.run({
      cwd: repo,
      executor: "acp_slow",
      prompt: "Slow session handshake",
      waitMs: 5000,
    });

    await vi.waitFor(() => expect(startInvoked).toBe(true), { timeout: 2000 });
    await runner.shutdownAll();

    expect(abortedObserved).toBe(true);
    await expect(runPromise).rejects.toThrow(/aborted|shutting down/i);
    expect(fs.readdirSync(path.join(home, "tasks"))).toEqual([]);
    startSpy.mockRestore();
  });
});

describe("Issue #112 — Failed saveTask/saveTaskPrompt rename cleanup & unique temps", () => {
  it("cleans up temp files on rename failure and never poisons subsequent saves with EEXIST", () => {
    const home = makeTempDir("marshai-112-save-");
    const taskId = "tsk_unique_tmp";
    const record = makeTaskRecord(home, taskId);
    const taskDir = path.join(home, "tasks", taskId);

    const rawRename = fs.renameSync;
    const rawUnlink = fs.unlinkSync;
    let failedMetaRenames = 0;
    let failedPromptRenames = 0;

    // Case 1: renameSync fails once; finally unlinks temp file and next save succeeds cleanly.
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const destName = path.basename(String(to));
      if (destName === "meta.json" && failedMetaRenames === 0) {
        failedMetaRenames += 1;
        throw Object.assign(new Error("ENOSPC: simulated meta rename failure"), { code: "ENOSPC" });
      }
      if (destName === "prompt.txt" && failedPromptRenames === 0) {
        failedPromptRenames += 1;
        throw Object.assign(new Error("ENOSPC: simulated prompt rename failure"), { code: "ENOSPC" });
      }
      rawRename(from, to);
    });

    expect(() => saveTask(record, home)).toThrow(/ENOSPC/);
    expect(fs.readdirSync(taskDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    expect(() => saveTaskPrompt(taskId, "hello prompt", home)).toThrow(/ENOSPC/);
    expect(fs.readdirSync(taskDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Next saves succeed immediately.
    saveTask(record, home);
    saveTaskPrompt(taskId, "hello prompt", home);
    expect(loadTask(taskId, home)?.taskId).toBe(taskId);
    expect(fs.readFileSync(path.join(taskDir, "prompt.txt"), "utf8")).toBe("hello prompt");

    // Case 2: even if unlinkSync also fails leaving a stale .tmp file behind, unique UUID temp prevents EEXIST.
    renameSpy.mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: rename failed"), { code: "EIO" });
    });
    const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: unlink failed"), { code: "EIO" });
    });
    expect(() => saveTask(record, home)).toThrow(/EIO/);
    unlinkSpy.mockRestore();
    renameSpy.mockRestore();

    const leftoverTmps = fs.readdirSync(taskDir).filter((f) => f.endsWith(".tmp"));
    expect(leftoverTmps.length).toBe(1);

    // Subsequent save uses a new UUID temp file and succeeds without EEXIST.
    const updated = { ...record, status: "completed" as const, updatedAt: new Date().toISOString() };
    saveTask(updated, home);
    expect(loadTask(taskId, home)?.status).toBe("completed");
    rawUnlink(path.join(taskDir, leftoverTmps[0]!));
  });
});

describe("Issue #112 — Expired waitForTask() calls retain zero listeners", () => {
  it("cleans up waiter subscriptions immediately on timeout across 1,000 expired waits", async () => {
    const home = makeTempDir("marshai-112-waiters-");
    const repo = makeTempDir("marshai-112-waiters-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.stdout.end();
      child.stderr.end();
      child.emit("close", null);
      return true;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn: () => child as unknown as ChildProcess,
    });

    const started = await runner.run({ cwd: repo, prompt: "Long task", waitMs: 0 });
    const activeMap = (
      runner as unknown as {
        active: Map<string, { waiters: Set<(record: TaskRecord) => void> }>;
      }
    ).active;
    const entry = activeMap.get(started.taskId)!;
    expect(entry).toBeDefined();

    // Run 1,000 expiring waitForTask() calls in parallel batches.
    for (let batch = 0; batch < 10; batch += 1) {
      await Promise.all(
        Array.from({ length: 100 }, () => runner.waitForTask(started.taskId, 1))
      );
    }

    expect(entry.waiters.size).toBe(0);

    // An active waiter still resolves immediately upon task completion.
    const finalWait = runner.waitForTask(started.taskId, 5_000);
    expect(entry.waiters.size).toBe(1);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", 0);
    const { task, isActive } = await finalWait;
    expect(task.status).toBe("completed");
    expect(isActive).toBe(false);
    expect(entry.waiters.size).toBe(0);
  }, 15_000);
});

describe("Issue #112 — Review P2 hardening (PID reuse startedAt, orphan sweep, non-masking release, failReservedStartup)", () => {
  it("recovers stale legion and task locks carrying process.pid when startedAt mismatches (PID reuse / container restart)", async () => {
    const self = captureCurrentProcessIdentity();
    // Skip only on exotic platforms where OS start-time fingerprinting is unavailable.
    if (!self.startedAt) return;

    const home = makeTempDir("marshai-112-pidreuse-");
    const legionId = "pid_reuse_legion";
    const paths = getLegionPaths(legionId, home);
    fs.mkdirSync(paths.lockPath, { recursive: true });

    // 1. Legion lock carrying current process.pid with a stale mismatched startedAt must be recovered.
    const recycledToken = `${process.pid}-44444444-4444-4444-8444-444444444444`;
    fs.writeFileSync(
      path.join(paths.lockPath, recycledToken),
      JSON.stringify({ pid: process.pid, startedAt: "recycled-previous-boot", at: Date.now() }),
      { mode: 0o600 }
    );
    expect(
      withLegionFileLockSync(legionId, () => "recovered-legion-lock", home, { waitMs: 200 })
    ).toBe("recovered-legion-lock");
    expect(fs.existsSync(paths.lockPath)).toBe(false);

    // 2. Legion lock carrying current process.pid with matching startedAt must NOT be broken.
    fs.mkdirSync(paths.lockPath, { recursive: true });
    const liveToken = `${process.pid}-55555555-5555-4555-8555-555555555555`;
    const liveTokenPath = path.join(paths.lockPath, liveToken);
    fs.writeFileSync(
      liveTokenPath,
      JSON.stringify({ pid: process.pid, startedAt: self.startedAt, at: Date.now() }),
      { mode: 0o600 }
    );
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(liveTokenPath, oldTime, oldTime);
    fs.utimesSync(paths.lockPath, oldTime, oldTime);
    expect(() =>
      withLegionFileLockSync(legionId, () => "should-not-enter", home, { waitMs: 60 })
    ).toThrow(/Timed out acquiring legion state lock/);
    fs.rmSync(paths.lockPath, { recursive: true, force: true });

    // 3. Task .reconcile.lock carrying current process.pid with a stale mismatched startedAt must be recovered.
    const taskId = "tsk_pid_reuse_lock";
    const rec = makeTaskRecord(home, taskId);
    saveTask(rec, home);
    const taskDir = path.join(home, "tasks", taskId);
    const reconcileLock = path.join(taskDir, ".reconcile.lock");
    fs.writeFileSync(
      reconcileLock,
      JSON.stringify({ pid: process.pid, startedAt: "recycled-previous-boot", at: Date.now() }),
      "utf8"
    );
    const acquired = acquireTaskStateLock(taskDir, Date.now(), { waitMs: 200 });
    expect(acquired.status).toBe("acquired");
    if (acquired.status === "acquired") acquired.release();
    expect(fs.existsSync(reconcileLock)).toBe(false);
  });

  it("sweeps stale dead .lock.*.tmp orphan dirs while keeping live pending dirs and never masks callback results/errors on release failure", async () => {
    const home = makeTempDir("marshai-112-orphan-");
    const legionId = "orphan_sweep";
    const paths = getLegionPaths(legionId, home);
    fs.mkdirSync(paths.legionDir, { recursive: true });

    // Seed a stale dead orphan pending dir (>30s old) and a live pending dir (current PID).
    const deadToken = `999999999-66666666-6666-4666-8666-666666666666`;
    const deadPending = path.join(paths.legionDir, `.lock.${deadToken}.tmp`);
    fs.mkdirSync(deadPending, { mode: 0o700 });
    const deadTokenPath = path.join(deadPending, deadToken);
    fs.writeFileSync(deadTokenPath, JSON.stringify({ pid: 999999999, at: Date.now() - 120_000 }));
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(deadTokenPath, oldTime, oldTime);
    fs.utimesSync(deadPending, oldTime, oldTime);

    const self = captureCurrentProcessIdentity();
    const liveToken = `${process.pid}-77777777-7777-4777-8777-777777777777`;
    const livePending = path.join(paths.legionDir, `.lock.${liveToken}.tmp`);
    fs.mkdirSync(livePending, { mode: 0o700 });
    const liveTokenPath = path.join(livePending, liveToken);
    fs.writeFileSync(
      liveTokenPath,
      JSON.stringify({ pid: process.pid, ...(self.startedAt ? { startedAt: self.startedAt } : {}), at: Date.now() })
    );
    fs.utimesSync(liveTokenPath, oldTime, oldTime);
    fs.utimesSync(livePending, oldTime, oldTime);

    const value = withLegionFileLockSync(legionId, () => "swept", home, { waitMs: 500 });
    expect(value).toBe("swept");
    expect(fs.existsSync(deadPending)).toBe(false);
    expect(fs.existsSync(livePending)).toBe(true);
    fs.rmSync(livePending, { recursive: true, force: true });

    // Non-masking release: unexpected EIO during rmdirSync must log to console.error without masking return or thrown error.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rawRmdir = fs.rmdirSync;
    const rmdirSpy = vi.spyOn(fs, "rmdirSync").mockImplementation((target) => {
      if (String(target) === paths.lockPath) {
        throw Object.assign(new Error("EIO: simulated release failure"), { code: "EIO" });
      }
      rawRmdir(target);
    });
    try {
      expect(withLegionFileLockSync(legionId, () => "success-value", home, { waitMs: 200 })).toBe(
        "success-value"
      );
      expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/failed to release legion state lock.*EIO/i));
      // Clean up the empty lock dir left by the mocked EIO failure.
      rawRmdir(paths.lockPath);

      await expect(
        withLegionFileLock(
          legionId,
          async () => {
            throw new Error("primary callback failure");
          },
          home,
          { waitMs: 200 }
        )
      ).rejects.toThrow("primary callback failure");
      rawRmdir(paths.lockPath);
    } finally {
      rmdirSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("preserves original startup error when failReservedStartup encounters TaskStateLockContentionError", async () => {
    const home = makeTempDir("marshai-112-reserved-home-");
    const repo = makeTempDir("marshai-112-reserved-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const taskId = createTaskId();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: isolatedRunnerEnv(home),
      spawnFn: () => {
        // By the time spawnFn runs, meta.json has already been persisted by spawnSpec().
        // Simulate a peer reconciler holding .reconcile.lock right when spawn fails.
        const lockPath = path.join(home, "tasks", taskId, ".reconcile.lock");
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
        throw new Error("primary spawn failure");
      },
    });

    try {
      await expect(
        runner.run({
          taskId,
          cwd: repo,
          prompt: "Reserved DAG task",
          legionContext: { legionId: "lgn_test", memberName: "worker" },
          waitMs: 0,
        })
      ).rejects.toThrow("primary spawn failure");

      expect(errSpy).toHaveBeenCalledWith(
        expect.stringMatching(/failed to acquire task state lock while failing reserved startup/i)
      );
      // Task metadata directory must remain intact (not deleted out from under the contending reconciler).
      expect(loadTask(taskId, home)?.taskId).toBe(taskId);
    } finally {
      errSpy.mockRestore();
    }
  }, 10_000);
});
