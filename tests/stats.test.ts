import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdStats } from "../src/index.js";
import { computeTaskStats, formatStatsReport } from "../src/stats.js";
import { saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

describe("task observability stats & CLI", () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-stats-"));
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function writeTask(overrides: Partial<TaskRecord> & { taskId: string }): void {
    const nowIso = overrides.createdAt ?? new Date().toISOString();
    const taskDir = path.join(home, "tasks", overrides.taskId);
    saveTask(
      {
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: home,
        status: "completed",
        createdAt: nowIso,
        updatedAt: nowIso,
        logPath: path.join(taskDir, "output.log"),
        outputPath: path.join(taskDir, "last-message.txt"),
        ...overrides,
      },
      home
    );
  }

  function runStatsCli(args: string[], nowMs?: number) {
    const logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...parts: unknown[]) => logs.push(parts.map(String).join(" ")));
    const errSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...parts: unknown[]) => errors.push(parts.map(String).join(" ")));
    process.exitCode = undefined;
    try {
      cmdStats(args, { marshaiHome: home, nowMs });
      return {
        exitCode: process.exitCode ?? 0,
        stdout: logs.join("\n"),
        stderr: errors.join("\n"),
      };
    } finally {
      process.exitCode = undefined;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  it("aggregates empty and multi-executor task metrics accurately and fails closed on symlinks", () => {
    const empty = computeTaskStats({ marshaiHome: home });
    expect(empty.schema).toBe("marshai-stats/v1");
    expect(empty.summary).toMatchObject({
      total_tasks: 0,
      corrupt_tasks: 0,
      terminal_tasks: 0,
      success_rate: null,
      duration_ms: { count: 0, avg_ms: null, total_ms: 0 },
      tokens: { reported_tasks: 0, total: 0, avg: null },
    });
    expect(empty.by_executor).toEqual([]);
    expect(formatStatsReport(empty)).toContain("Executors:  (none)");

    const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();

    writeTask({
      taskId: "tsk_1",
      kind: "run",
      executor: "codex",
      adapter: "codex",
      status: "completed",
      createdAt: iso(-60_000),
      completedAt: iso(-59_000),
      durationMs: 1000,
      tokensUsed: 100,
      worktree: true,
      worktreePathVerified: true,
    });
    writeTask({
      taskId: "tsk_2",
      kind: "resume",
      executor: "codex",
      adapter: "codex",
      status: "failed",
      createdAt: iso(-50_000),
      updatedAt: iso(-47_000),
      completedAt: iso(-47_000),
      tokensUsed: 300,
    });
    writeTask({
      taskId: "tsk_3",
      kind: "review",
      executor: "codex-readonly",
      adapter: "codex",
      status: "completed",
      createdAt: iso(-40_000),
      completedAt: iso(-38_000),
      durationMs: 2000,
      result: {
        status: "completed",
        summary: "Found blockers",
        changed_files: [],
        commands_run: [],
        blockers: ["b1", "b2"],
        next_steps: [],
      },
    });
    writeTask({
      taskId: "tsk_4",
      kind: "review",
      executor: "codex-readonly",
      adapter: "codex",
      status: "completed",
      createdAt: iso(-30_000),
      completedAt: iso(-26_000),
      durationMs: 4000,
      result: {
        status: "blocked",
        summary: "Blocked",
        changed_files: [],
        commands_run: [],
        blockers: [],
        next_steps: [],
      },
    });
    writeTask({
      taskId: "tsk_5",
      kind: "review",
      executor: "codex-readonly",
      adapter: "codex",
      status: "running",
      createdAt: iso(-10_000),
      updatedAt: iso(-5_000),
    });
    writeTask({
      taskId: "tsk_6",
      kind: "run",
      executor: "claude",
      adapter: "claude",
      status: "timed_out",
      createdAt: iso(-20_000),
      completedAt: iso(-15_000),
      durationMs: 5000,
      tokensUsed: 500,
      worktree: true,
      worktreePathVerified: false,
    });

    const corruptDir = path.join(home, "tasks", "tsk_corrupt");
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, "meta.json"), "{broken", "utf8");

    const externalValidMeta = path.join(home, "outside-meta.json");
    fs.writeFileSync(
      externalValidMeta,
      JSON.stringify({
        taskId: "tsk_sym_meta",
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: home,
        status: "completed",
        createdAt: iso(-1_000),
        updatedAt: iso(-1_000),
        completedAt: iso(-1_000),
        durationMs: 9999,
        tokensUsed: 77777,
        logPath: "output.log",
        outputPath: "last-message.txt",
      }),
      "utf8"
    );
    const symMetaDir = path.join(home, "tasks", "tsk_sym_meta");
    fs.mkdirSync(symMetaDir, { recursive: true });
    fs.symlinkSync(externalValidMeta, path.join(symMetaDir, "meta.json"));

    const outsideDir = path.join(home, "outside-task-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, "meta.json"),
      JSON.stringify({
        taskId: "tsk_sym_dir",
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: home,
        status: "completed",
        createdAt: iso(-1_000),
        updatedAt: iso(-1_000),
        completedAt: iso(-1_000),
        durationMs: 8888,
        tokensUsed: 66666,
        logPath: "output.log",
        outputPath: "last-message.txt",
      }),
      "utf8"
    );
    fs.symlinkSync(outsideDir, path.join(home, "tasks", "tsk_sym_dir"), "dir");
    fs.mkdirSync(path.join(home, "tasks", "tsk_empty_dir"), { recursive: true });

    // Copied backup directory with mismatched taskId must not double-count valid tasks/tokens
    const copiedDir = path.join(home, "tasks", "tsk_copied_bak");
    fs.mkdirSync(copiedDir, { recursive: true });
    fs.writeFileSync(
      path.join(copiedDir, "meta.json"),
      JSON.stringify({
        taskId: "tsk_1",
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: home,
        status: "completed",
        createdAt: iso(-60_000),
        updatedAt: iso(-59_000),
        completedAt: iso(-59_000),
        durationMs: 1000,
        tokensUsed: 99999,
        logPath: "output.log",
        outputPath: "last-message.txt",
      }),
      "utf8"
    );

    // Per-record EACCES failure (both meta lstat and taskDir fstat) must skip only that record without aborting healthy totals
    const eaccesDir = path.join(home, "tasks", "tsk_eacces");
    fs.mkdirSync(eaccesDir, { recursive: true });
    const eaccesMeta = path.join(eaccesDir, "meta.json");
    fs.writeFileSync(eaccesMeta, "{}", "utf8");

    const eaccesDirFdTask = path.join(home, "tasks", "tsk_dir_fstat_err");
    fs.mkdirSync(eaccesDirFdTask, { recursive: true });
    fs.writeFileSync(path.join(eaccesDirFdTask, "meta.json"), "{}", "utf8");

    let expectedCorrupt = 6;
    if (process.platform !== "win32") {
      const fifoDir = path.join(home, "tasks", "tsk_fifo");
      fs.mkdirSync(fifoDir, { recursive: true });
      execFileSync("mkfifo", [path.join(fifoDir, "meta.json")]);
      expectedCorrupt += 1;
    }

    // Swap a real task's meta.json AND another task's directory to external symlinks after enumeration
    writeTask({ taskId: "tsk_toctou_swap", tokensUsed: 11111 });
    writeTask({ taskId: "tsk_toctou_dir", tokensUsed: 22222 });
    expectedCorrupt += 1;
    const origReaddir = fs.readdirSync;
    const origLstatErr = fs.lstatSync;
    const origOpen = fs.openSync;
    const origFstat = fs.fstatSync;
    let swappedToctou = false;
    let dirErrFd: number | undefined;
    vi.spyOn(fs, "readdirSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = origReaddir(p, opts as never);
      if (!swappedToctou && String(p) === path.join(home, "tasks")) {
        swappedToctou = true;
        const swapMeta = path.join(home, "tasks", "tsk_toctou_swap", "meta.json");
        fs.rmSync(swapMeta, { force: true });
        fs.symlinkSync(externalValidMeta, swapMeta);

        const swapDir = path.join(home, "tasks", "tsk_toctou_dir");
        fs.rmSync(swapDir, { recursive: true, force: true });
        fs.symlinkSync(outsideDir, swapDir, "dir");
      }
      return res;
    }) as typeof fs.readdirSync);
    vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      const fd = origOpen(p, flags, mode as never);
      if (String(p) === eaccesDirFdTask) {
        dirErrFd = fd;
      }
      return fd;
    }) as typeof fs.openSync);
    vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, opts?: unknown) => {
      if (dirErrFd !== undefined && fd === dirErrFd) {
        dirErrFd = undefined;
        const err = new Error("EACCES: fstat denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return origFstat(fd, opts as never);
    }) as typeof fs.fstatSync);
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (String(p) === eaccesMeta) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return origLstatErr(p, opts as never);
    }) as typeof fs.lstatSync);

    const report = computeTaskStats({ marshaiHome: home, nowMs });
    vi.restoreAllMocks();
    expect(swappedToctou).toBe(true);
    expect(report.summary).toMatchObject({
      total_tasks: 6,
      corrupt_tasks: expectedCorrupt,
      by_status: { running: 1, completed: 3, failed: 1, cancelled: 0, timed_out: 1 },
      by_kind: { run: 2, resume: 1, review: 3 },
      terminal_tasks: 5,
      success_rate: 0.6,
      duration_ms: {
        count: 5,
        min_ms: 1000,
        max_ms: 5000,
        p50_ms: 3000,
        p95_ms: 5000,
        avg_ms: 3000,
        total_ms: 15000,
      },
      tokens: { reported_tasks: 3, total: 900, avg: 300 },
      reviews: { total: 3, completed: 2, with_blockers: 2, total_blockers: 2 },
      worktrees: { total_used: 2, verified: 1 },
    });
    expect(report.by_executor.map((row) => [row.executor, row.total_tasks])).toEqual([
      ["codex-readonly", 3],
      ["codex", 2],
      ["claude", 1],
    ]);

    const human = formatStatsReport(report);
    expect(human).toContain(`Tasks:      6 (terminal=5, running=1, corrupt=${expectedCorrupt})`);
    expect(human).toContain("By Executor:");
    expect(human).toContain("codex-readonly (codex):");

    const symHome = path.join(home, "sym-home");
    fs.mkdirSync(symHome, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(symHome, "tasks"), "dir");
    expect(() => computeTaskStats({ marshaiHome: symHome })).toThrow(/symlink/i);

    // Root-level EACCES injected during per-record pinning must propagate rather than turn into corrupt_tasks
    const rootErrHome = path.join(home, "root-err-home");
    const rootErrTasks = path.join(rootErrHome, "tasks");
    saveTask(
      {
        taskId: "tsk_root_err",
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: rootErrHome,
        status: "completed",
        createdAt: iso(-5_000),
        updatedAt: iso(-4_000),
        completedAt: iso(-4_000),
        durationMs: 1000,
        logPath: path.join(rootErrTasks, "tsk_root_err", "output.log"),
        outputPath: path.join(rootErrTasks, "tsk_root_err", "last-message.txt"),
      },
      rootErrHome
    );
    const origRootLstat = fs.lstatSync;
    let rootLstatCalls = 0;
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (String(p) === rootErrTasks) {
        rootLstatCalls += 1;
        if (rootLstatCalls >= 3) {
          const err = new Error("EACCES: tasks root inaccessible") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
      }
      return origRootLstat(p, opts as never);
    }) as typeof fs.lstatSync);
    expect(() => computeTaskStats({ marshaiHome: rootErrHome })).toThrow(/EACCES/);
    expect(rootLstatCalls).toBe(3);
    vi.restoreAllMocks();

    // Concurrent atomic saveTask rename between metaPre lstat and openSync retries cleanly once
    const raceHome = path.join(home, "atomic-race-home");
    const raceTaskDir = path.join(raceHome, "tasks", "tsk_atomic");
    const baseRecord: TaskRecord = {
      taskId: "tsk_atomic",
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: raceHome,
      status: "running",
      createdAt: iso(-5_000),
      updatedAt: iso(-4_000),
      logPath: path.join(raceTaskDir, "output.log"),
      outputPath: path.join(raceTaskDir, "last-message.txt"),
    };
    saveTask(baseRecord, raceHome);
    const origLstat = fs.lstatSync;
    const targetMeta = path.join(raceTaskDir, "meta.json");
    let renamedOnce = false;
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatOptions) => {
      const stat = origLstat(p, opts as never);
      if (!renamedOnce && String(p) === targetMeta) {
        renamedOnce = true;
        saveTask(
          {
            ...baseRecord,
            status: "completed",
            completedAt: iso(-1_000),
            durationMs: 4000,
            tokensUsed: 120,
          },
          raceHome
        );
      }
      return stat;
    }) as typeof fs.lstatSync);
    const raceReport = computeTaskStats({ marshaiHome: raceHome, nowMs });
    vi.restoreAllMocks();
    expect(renamedOnce).toBe(true);
    expect(raceReport.summary).toMatchObject({
      total_tasks: 1,
      corrupt_tasks: 0,
      by_status: { completed: 1 },
      tokens: { total: 120 },
    });
  });

  it("supports CLI filters, help, text output, and strict JSON error paths", () => {
    const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const recentIso = new Date(nowMs - 30 * 60_000).toISOString();
    const oldIso = new Date(nowMs - 48 * 3_600_000).toISOString();
    const parentDir = path.join(home, "physical-parent");
    const repoA = path.join(parentDir, "repo-a");
    const repoB = path.join(home, "repo-b");
    const repoAAlias = path.join(home, "repo-a-alias");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.symlinkSync(repoA, repoAAlias, "dir");

    writeTask({
      taskId: "tsk_recent",
      kind: "review",
      executor: "codex-readonly",
      cwd: fs.realpathSync.native(repoA),
      createdAt: recentIso,
      completedAt: recentIso,
      durationMs: 800,
    });
    writeTask({
      taskId: "tsk_physical_parent_1",
      kind: "run",
      executor: "codex",
      cwd: fs.realpathSync.native(parentDir),
      createdAt: recentIso,
      completedAt: recentIso,
      durationMs: 500,
    });
    writeTask({
      taskId: "tsk_physical_parent_2",
      kind: "run",
      executor: "codex",
      cwd: fs.realpathSync.native(parentDir),
      createdAt: recentIso,
      completedAt: recentIso,
      durationMs: 600,
    });
    writeTask({
      taskId: "tsk_lexical_home",
      kind: "run",
      executor: "codex",
      cwd: fs.realpathSync.native(home),
      createdAt: recentIso,
      completedAt: recentIso,
      durationMs: 700,
    });
    writeTask({
      taskId: "tsk_old",
      kind: "review",
      executor: "codex-readonly",
      cwd: fs.realpathSync.native(repoA),
      createdAt: oldIso,
      completedAt: oldIso,
      durationMs: 900,
    });
    writeTask({
      taskId: "tsk_other",
      kind: "run",
      executor: "claude",
      adapter: "claude",
      cwd: fs.realpathSync.native(repoB),
      createdAt: recentIso,
      completedAt: recentIso,
      durationMs: 1200,
    });

    const filtered = runStatsCli(
      ["--since=24h", "--executor", "codex-readonly", "--kind=review", "--cwd", repoAAlias, "--json"],
      nowMs
    );
    expect(filtered.exitCode).toBe(0);
    expect(JSON.parse(filtered.stdout)).toMatchObject({
      ok: true,
      filters: { since: "24h", executor: "codex-readonly", kind: "review" },
      summary: { total_tasks: 1 },
    });

    // `<symlink>/..` must resolve to the symlink target's physical parent (2 tasks), NOT lexical `dirname(alias)` (`home`, 1 task)
    const dotdotRes = runStatsCli(["--cwd", `${repoAAlias}${path.sep}..`, "--json"], nowMs);
    expect(dotdotRes.exitCode).toBe(0);
    expect(JSON.parse(dotdotRes.stdout)).toMatchObject({
      ok: true,
      filters: { cwd: fs.realpathSync.native(parentDir) },
      summary: { total_tasks: 2 },
    });

    // Deleted leaf checkout beneath BOTH a plain symlink AND a literal `alias/../deleted-leaf` resolves via physical parent
    const deletedCheckout = path.join(fs.realpathSync.native(repoA), "gone-worktree");
    writeTask({
      taskId: "tsk_deleted_checkout",
      kind: "run",
      executor: "codex",
      cwd: deletedCheckout,
      createdAt: recentIso,
      completedAt: recentIso,
      durationMs: 300,
    });
    const missingLeafRes = runStatsCli(
      ["--cwd", path.join(repoAAlias, "gone-worktree"), "--json"],
      nowMs
    );
    expect(missingLeafRes.exitCode).toBe(0);
    expect(JSON.parse(missingLeafRes.stdout)).toMatchObject({
      ok: true,
      filters: { cwd: deletedCheckout },
      summary: { total_tasks: 1 },
    });

    const deletedParentLeaf = path.join(fs.realpathSync.native(parentDir), "gone-parent-leaf");
    writeTask({
      taskId: "tsk_deleted_parent_leaf",
      kind: "run",
      executor: "codex",
      cwd: deletedParentLeaf,
      createdAt: recentIso,
      completedAt: recentIso,
      durationMs: 350,
    });
    const missingParentDotdotRes = runStatsCli(
      ["--cwd", `${repoAAlias}${path.sep}..${path.sep}gone-parent-leaf`, "--json"],
      nowMs
    );
    expect(missingParentDotdotRes.exitCode).toBe(0);
    expect(JSON.parse(missingParentDotdotRes.stdout)).toMatchObject({
      ok: true,
      filters: { cwd: deletedParentLeaf },
      summary: { total_tasks: 1 },
    });

    // `--since` window checks inclusive bounds [nowMs - sinceMs, nowMs] and excludes future-dated tasks
    const windowHome = path.join(home, "window-home");
    const saveWin = (taskId: string, deltaMs: number) => {
      const ts = new Date(nowMs + deltaMs).toISOString();
      const tdir = path.join(windowHome, "tasks", taskId);
      saveTask(
        {
          taskId,
          kind: "run",
          executor: "codex",
          adapter: "codex",
          cwd: windowHome,
          status: "completed",
          createdAt: ts,
          updatedAt: ts,
          completedAt: ts,
          durationMs: 100,
          logPath: path.join(tdir, "output.log"),
          outputPath: path.join(tdir, "last-message.txt"),
        },
        windowHome
      );
    };
    saveWin("tsk_cutoff_ok", -3_600_000);
    saveWin("tsk_now_ok", 0);
    saveWin("tsk_too_old", -3_600_001);
    saveWin("tsk_future", 1_000);
    expect(
      computeTaskStats({ marshaiHome: windowHome, sinceMs: 3_600_000, nowMs }).summary.total_tasks
    ).toBe(2);

    const helpRes = runStatsCli(["--help"], nowMs);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("marshai stats [options]");

    const textRes = runStatsCli(["--since", "24h"], nowMs);
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stdout).toContain("Filters:    since=24h");

    for (const badArgs of [
      ["--since", "bad"],
      ["--kind", "invalid"],
      ["--unknown"],
      ["--unknown", "--help"],
      ["--since"],
      ["--executor"],
      ["--kind"],
      ["--cwd"],
      [""],
      ["extra-arg"],
    ]) {
      const jsonErr = runStatsCli([...badArgs, "--json"], nowMs);
      expect(jsonErr.exitCode).toBe(1);
      expect(jsonErr.stdout).not.toContain("Usage:");
      expect(JSON.parse(jsonErr.stdout)).toMatchObject({ ok: false, error: expect.any(String) });

      const textErr = runStatsCli(badArgs, nowMs);
      expect(textErr.exitCode).toBe(1);
      expect(textErr.stderr.length).toBeGreaterThan(0);
    }
  });
});
