import { spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { listTasks, saveTask } from "../src/store.js";
import {
  cleanManagedWorktrees,
  createManagedWorktree,
  listManagedWorktrees,
  removeManagedWorktreeSafe,
} from "../src/worktree.js";
import { acquireWorktreeLease, activeWorktreeLease, WorktreeLeaseConflictError, type WorktreeLease } from "../src/worktree-lease.js";
import {
  cleanupRepoTemplate, createTempTracker, FakeChildProcess, gitCmd, initRepo,
  setupFinalSaveFailure, setupWorktreeRunner,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

afterAll(cleanupRepoTemplate);

describe("TaskRunner worktree leases", () => {
  it("keeps the real executor protected after its server exits and recovers once both have exited", async () => {
    const { repo, home } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const owner = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs from "node:fs";
      import { spawn } from "node:child_process";
      import { TaskRunner } from "./src/runner.ts";
      const [marshaiHome, cwd] = process.argv.slice(1);
      const runner = new TaskRunner({
        marshaiHome,
        spawnFn: (_cmd, _args, opts) => spawn(process.execPath, ["-e",
          "setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) process.exit(0) }, 20);" +
          "setTimeout(() => process.exit(1), 15000)", marshaiHome + "/stop"], opts),
      });
      const task = await runner.run({ cwd, prompt: "Hold", worktree: true, waitMs: 0 });
      fs.writeFileSync(1, JSON.stringify({ worktreePath: task.worktreePath }));
      process.exit(0);
    `, home, repo], { encoding: "utf8", timeout: 10000 });
    expect(owner.status, owner.stderr).toBe(0);
    const { worktreePath } = JSON.parse(owner.stdout);
    try {
      expect(activeWorktreeLease(worktreePath, home)).toBe("agent");
      expect(() => removeManagedWorktreeSafe(worktreePath, repo, home)).toThrow(WorktreeLeaseConflictError);
    } finally {
      fs.writeFileSync(path.join(home, "stop"), "");
    }
    await vi.waitFor(() => expect(activeWorktreeLease(worktreePath, home)).toBeUndefined(), { timeout: 5000 });
    expect(removeManagedWorktreeSafe(worktreePath, repo, home)).toBe(true);
  }, 15000);

  it("holds from allocation through background completion and blocks every entry path", async () => {
    const { home, repo, runner: other } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const child = new FakeChildProcess();
    const runner = new TaskRunner({
      marshaiHome: home,
      spawnFn: (_cmd, _args, opts) => {
        expect(activeWorktreeLease(String(opts.cwd), home)).toBe("agent");
        return child as unknown as ChildProcess;
      },
    });
    const task = await runner.run({ cwd: repo, prompt: "Edit", worktree: true, waitMs: 0 });
    const wt = task.worktreePath!;
    child.stdout.write('{"type":"thread.started","thread_id":"first"}\n');
    const nested = path.join(wt, "subdir");
    fs.mkdirSync(nested);
    const alias = path.join(home, "alias");
    fs.symlinkSync(nested, alias, "dir");
    expect(activeWorktreeLease(wt, home)).toBe("agent");
    await expect(other.run({ cwd: alias, prompt: "Other session" })).rejects.toThrow(WorktreeLeaseConflictError);
    await expect(other.resume({ taskId: task.taskId, prompt: "Same session" })).rejects.toThrow(WorktreeLeaseConflictError);
    await expect(other.resume({ sessionId: "second", cwd: nested, prompt: "Other" })).rejects.toThrow(WorktreeLeaseConflictError);
    await expect(other.review({ cwd: wt, uncommitted: true })).rejects.toThrow(WorktreeLeaseConflictError);
    expect(listTasks(10, home).map((t) => t.taskId)).toEqual([task.taskId]);
    expect(cleanManagedWorktrees({ marshaiHome: home, all: true, force: true })).toMatchObject({
      removed_count: 0, skipped_count: 1, results: [{ reasons: expect.arrayContaining(["leased"]) }],
    });
    child.emit("error", new Error("failed to signal child"));
    expect(activeWorktreeLease(wt, home)).toBe("agent");
    child.emit("close", 1);
    expect(await runner.awaitCompletion(task.taskId)).toMatchObject({ status: "failed" });
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
    expect(await other.resume({ taskId: task.taskId, prompt: "Retry", waitMs: 5000 })).toMatchObject({
      status: "completed", worktreePath: wt,
    });
  });

  it("does not serialize ordinary shared cwd tasks", async () => {
    const { repo, home } = setupWorktreeRunner(makeTempDir);
    const runner = new TaskRunner({
      marshaiHome: home, spawnFn: () => new FakeChildProcess() as unknown as ChildProcess,
    });
    const run = () => runner.run({ cwd: repo, prompt: "Shared", waitMs: 0 });
    const tasks = await Promise.all([run(), run()]);
    expect(tasks.map((t) => t.status)).toEqual(["running", "running"]);
    expect(fs.existsSync(path.join(home, "leases"))).toBe(false);
    await runner.shutdownAll();
  });

  it("releases after setup rejection, cancellation, timeout and terminal storage failure", async () => {
    const { repo, home, runner } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const parent = await runner.run({ cwd: repo, worktree: true, prompt: "Start", waitMs: 5000 });
    const request = { taskId: parent.taskId, prompt: "Edit", waitMs: 0 };
    const failed = new TaskRunner({ marshaiHome: home, spawnFn: () => { throw new Error("spawn failed"); } });
    await expect(failed.resume(request)).rejects.toThrow(/spawn failed/);
    expect(activeWorktreeLease(parent.worktreePath!, home)).toBeUndefined();
    const waiting = new TaskRunner({
      marshaiHome: home, spawnFn: () => new FakeChildProcess() as unknown as ChildProcess,
    });
    const task = await waiting.resume(request);
    expect((await waiting.cancel(task.taskId)).task.status).toBe("cancelled");
    expect(activeWorktreeLease(parent.worktreePath!, home)).toBeUndefined();
    const timeout = await waiting.resume({ ...request, waitMs: 5000, timeoutMs: 20 });
    expect(timeout.status).toBe("timed_out");
    expect(activeWorktreeLease(parent.worktreePath!, home)).toBeUndefined();

    const broken = setupFinalSaveFailure(makeTempDir);
    initRepo(broken.repo);
    const final = await broken.runner.run({ cwd: broken.repo, worktree: true, prompt: "Fail", waitMs: 5000 });
    expect(final).toMatchObject({ status: "failed", error: expect.stringMatching(/ENOSPC/) });
    expect(fs.readdirSync(path.join(path.dirname(path.dirname(final.worktreePath!)), "leases"))).toEqual([]);
  });

  it("rejects a tampered parent pointing at an otherwise valid Git checkout outside MARSHAI_HOME", async () => {
    const { home, repo, runner } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const parent = await runner.run({ cwd: repo, worktree: true, prompt: "Start", waitMs: 5000 });
    const outside = path.join(fs.realpathSync.native(makeTempDir()), "outside");
    gitCmd(repo, "worktree", "add", "--detach", outside);
    saveTask({ ...parent, worktreePath: outside }, home);
    await expect(runner.resume({ taskId: parent.taskId, prompt: "Edit" })).rejects.toThrow(/invalid worktree/);
    expect(listTasks(10, home)).toHaveLength(1);
  });
});

describe("Legion takeover and checkout cleanup", () => {
  it("restores a waiting member when a human takes over after the wake preflight", async () => {
    const { home, repo, runner } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "Wake race", cwd: repo });
    const { added: [worker] } = await engine.addWorker({
      legionId, name: "worker", workspace: "share", brief: "Start", waitMs: 5000,
    });
    const resume = runner.resume.bind(runner);
    let takeover: WorktreeLease | undefined;
    vi.spyOn(runner, "resume").mockImplementationOnce((request) => {
      takeover = acquireWorktreeLease({ worktreePath: worker.worktreePath!, role: "human", marshaiHome: home });
      return resume(request);
    });
    const post = () => engine.postMessage({ legionId, author: "coordinator", text: "@worker continue" });
    expect((await post()).woken).toEqual([]);
    expect(takeover).toBeDefined();
    expect(engine.getStatus(legionId).members.find((m) => m.name === "worker")).toMatchObject({
      status: "waiting", autoWakeHops: worker.autoWakeHops, taskIds: worker.taskIds, sessionId: worker.sessionId,
    });
    takeover!.release();
    expect((await post()).woken).toEqual(["worker"]);
    await engine.flushBackgroundWatchers();
    engine.dispose();
  });

  it("rechecks exclusivity during forced cleanup after a clean enumeration", () => {
    const { home, repo } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const { worktreePath } = createManagedWorktree(repo, "race", home);
    const rename = fs.renameSync;
    let takeover: WorktreeLease | undefined;
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      takeover = acquireWorktreeLease({ worktreePath, role: "human", marshaiHome: home });
      rename(from, to);
    });
    const clean = cleanManagedWorktrees({ taskIds: ["race"], marshaiHome: home, force: true });
    expect(clean).toMatchObject({ ok: false, removed_count: 0 });
    expect(activeWorktreeLease(worktreePath, home)).toBe("human");
    expect(fs.existsSync(worktreePath)).toBe(true);
    takeover!.release();
  });

  it("suppresses warm wakes, fresh handoffs and forced removal while a human owns the worktree", async () => {
    const spawn = vi.fn();
    const { home, repo, runner } = setupWorktreeRunner(makeTempDir, spawn);
    initRepo(repo);
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "Takeover", cwd: repo });
    const member = { legionId, name: "worker" };
    const added = await engine.addWorker({ ...member, workspace: "branch", brief: "Start", waitMs: 5000 });
    const wt = added.tasks[0].worktreePath!;
    const post = () => engine.postMessage({ legionId, author: "coordinator", text: "@worker continue" });
    const current = () => engine.getStatus(legionId).members.find((m) => m.name === member.name)!;
    const before = current();
    expect(before.status).toBe("waiting");
    const human = acquireWorktreeLease({ worktreePath: wt, role: "human", marshaiHome: home });
    expect((await post()).woken).toEqual([]);
    expect(current()).toEqual(before);
    await expect(runner.resume({ taskId: before.lastTaskId, prompt: "Edit" })).rejects.toThrow(/lease.*human/i);
    await expect(engine.killMember({ ...member, force: true })).rejects.toThrow(/lease.*human/i);
    expect(fs.existsSync(wt)).toBe(true);
    const switched = await engine.switchModel({ ...member, executor: "codex-readonly", wake: true });
    expect(switched.woken).toEqual([]);
    expect(current().pendingHandoff).toBeTruthy();
    expect(spawn).toHaveBeenCalledTimes(1);
    human.release();
    expect((await post()).woken).toEqual(["worker"]);
    await engine.flushBackgroundWatchers();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1][0]).toBe(wt);
    expect(current().pendingHandoff).toBeUndefined();
    expect((await engine.killMember({ ...member, force: true })).worktreeCleaned).toBe(true);
    engine.dispose();
  });

  it("does not steal a promotion or delete a linked Git index.lock, even with --force", () => {
    const { home, repo } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const { worktreePath } = createManagedWorktree(repo, "managed", home);
    const gitDir = gitCmd(worktreePath, "rev-parse", "--absolute-git-dir");
    const lock = path.join(gitDir, "index.lock");
    const promote = acquireWorktreeLease({ worktreePath, role: "promote", marshaiHome: home });
    const clean = (dryRun: boolean) => cleanManagedWorktrees({
      taskIds: ["managed"], marshaiHome: home, force: true, dryRun,
    });
    expect(listManagedWorktrees(home)[0]).toMatchObject({ safe_to_clean: false, blocked_reasons: ["leased"] });
    expect(clean(true)).toMatchObject({ ok: false, would_remove_count: 0, skipped_count: 1 });
    expect(clean(false)).toMatchObject({ ok: false, removed_count: 0, skipped_count: 1 });
    expect(() => removeManagedWorktreeSafe(worktreePath, repo, home)).toThrow(WorktreeLeaseConflictError);
    promote.release();
    fs.writeFileSync(lock, "git owns this lock");
    const agent = acquireWorktreeLease({ worktreePath, role: "agent", marshaiHome: home });
    agent.release();
    expect(clean(true).results[0]).toMatchObject({ status: "skipped", reasons: ["index_locked"] });
    expect(clean(false).results[0]).toMatchObject({ status: "skipped", reasons: ["index_locked"] });
    expect(() => removeManagedWorktreeSafe(worktreePath, repo, home)).toThrow(/index\.lock/);
    expect(fs.readFileSync(lock, "utf8")).toBe("git owns this lock");
    expect(activeWorktreeLease(worktreePath, home)).toBeUndefined();
    fs.unlinkSync(lock);
    expect(clean(false)).toMatchObject({ ok: true, removed_count: 1 });
    expect(fs.readdirSync(path.join(home, "leases"))).toEqual([]);
  });

  it("preserves an orphan's local .git/index.lock even when Git discovers an enclosing repository", () => {
    const { repo } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const home = path.join(repo, ".marshai");
    const wt = path.join(home, "worktrees", "orphan");
    const lock = path.join(wt, ".git", "index.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "unfinished operation");
    const clean = cleanManagedWorktrees({ all: true, force: true, marshaiHome: home });
    expect(clean).toMatchObject({ removed_count: 0, skipped_count: 1 });
    expect(() => removeManagedWorktreeSafe(wt, repo, home)).toThrow(/index\.lock/);
    expect(fs.readFileSync(lock, "utf8")).toBe("unfinished operation");
  });

  it("does not create lease state on dry-run or follow a symlinked worktrees root on allocation", () => {
    const { home, repo } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const outside = makeTempDir();
    const root = path.join(home, "worktrees");
    fs.symlinkSync(outside, root, "dir");
    expect(() => createManagedWorktree(repo, "task", home)).toThrow(/symlink/);
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.unlinkSync(root);
    const wt = path.join(root, "task");
    gitCmd(repo, "worktree", "add", "--detach", wt);
    expect(cleanManagedWorktrees({ all: true, dryRun: true, marshaiHome: home }).would_remove_count).toBe(1);
    expect(fs.existsSync(path.join(home, "leases"))).toBe(false);
  });
});
