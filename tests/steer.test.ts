import childProcess, { spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "../src/adapters/index.js";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { watchCancellation } from "../src/detached.js";
import { probeLocalProcess } from "../src/liveness.js";
import { TaskRunner } from "../src/runner.js";
import { buildSteerPrompt, detectGitIndexLock } from "../src/steer.js";
import { getPromptPath, getTaskPaths, listTasks, loadTask, saveTask } from "../src/store.js";
import type { AdapterKind, ExecutorAdapter, ExecutorProfileConfig } from "../src/types.js";
import { acquireWorktreeLease, activeWorktreeLease, WorktreeLeaseConflictError } from "../src/worktree-lease.js";
import {
  cleanupRepoTemplate, createTempTracker, FakeChildProcess, gitCmd, initRepo, isolatedRunnerEnv,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
const runners: TaskRunner[] = [];
const instruction = "Keep the partial edit and fix the parser first.";

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(runners.splice(0).map(runner => runner.shutdownAll()));
  vi.restoreAllMocks();
  cleanupTempDirs();
});
afterAll(cleanupRepoTemplate);

function fixture(kind: AdapterKind = "codex", options: {
  native?: ExecutorAdapter["steerNative"];
  noResumeArgs?: boolean;
  holdNext?: boolean;
  failNext?: boolean;
  supervision?: "dispatch" | "worker";
} = {}) {
  const home = makeTempDir();
  const repo = makeTempDir();
  initRepo(repo);
  const profile: ExecutorProfileConfig = {
    adapter: kind, command: "fake-" + kind, enabled: true, useOutputSchema: false, sandbox: "workspace-write",
    ...(kind === "custom" && !options.noResumeArgs ? { resumeArgs: ["continue", "{{session_id}}"] } : {}),
  };
  const configPath = path.join(home, "config.json");
  saveConfig({ ...getDefaultConfig(), defaultExecutor: "example", executors: { example: profile } }, configPath);
  const adapter: ExecutorAdapter = Object.create(getAdapter(kind));
  if (options.native) adapter.steerNative = options.native;
  const calls: {
    args: readonly string[]; cwd: string; stdin: string; child: FakeChildProcess;
    detached?: boolean; pid: number; signals: NodeJS.Signals[];
  }[] = [];
  const realKill = process.kill;
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    const call = calls.find(c => -c.pid === pid);
    if (!call) return realKill(pid, signal);
    if (signal === 0 && call.child.stdout.writableEnded) {
      throw Object.assign(new Error("No such process group"), { code: "ESRCH" });
    }
    if (signal === "SIGTERM" || signal === "SIGKILL") {
      call.signals.push(signal);
      if (!call.child.stdout.writableEnded) call.child.kill(signal);
    }
    return true;
  });
  const runner = new TaskRunner({
    marshaiHome: home, env: isolatedRunnerEnv(home), supervision: options.supervision ?? "worker",
    getAdapterFn: () => adapter,
    spawnFn: (_command, args, opts) => {
      if (calls.length && options.failNext) throw new Error("continuation spawn failed");
      const child = Object.assign(new FakeChildProcess(), { pid: 99_000_000 + calls.length });
      const call = {
        args, cwd: String(opts.cwd), stdin: "", child,
        detached: opts.detached, pid: child.pid, signals: [] as NodeJS.Signals[],
      };
      calls.push(call);
      child.stdin.on("data", chunk => { call.stdin += chunk.toString(); });
      if (calls.length > 1 && !options.holdNext) {
        child.stdin.on("end", () => {
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0);
        });
      }
      return child as unknown as ChildProcess;
    },
  });
  runners.push(runner);
  const start = (worktree = true) => runner.run({
    cwd: repo, prompt: "Finish the parser", model: "example-model", effort: "medium", worktree, waitMs: 0,
  });
  return { home, repo, runner, start, calls, profile, configPath };
}

describe("universal steering", () => {
  it.each([
    ["codex", "thread_id", "resume"],
    ["claude", "session_id", "--resume"],
    ["antigravity", "conversation_id", "--resume"],
    ["cursor", "chat_id", "--resume"],
    ["opencode", "sessionID", "-s"],
    ["custom", "session_id", "continue"],
  ] as const)("interrupts the %s group and resumes its final session in the same checkout", async (kind, key, flag) => {
    const { runner, start, home, calls } = fixture(kind);
    const parent = await start();
    const wt = parent.worktreePath!;
    const sessionId = "session-" + kind;
    const event = JSON.stringify({ [key]: sessionId });
    // Envelope adapters and a trailing JSONL fragment only expose this ID at close.
    calls[0].child.stdout.write(event);
    expect(loadTask(parent.taskId, home)?.sessionId).toBeUndefined();
    expect(activeWorktreeLease(wt, home)).toBe("agent");
    const result = await runner.steer({ taskId: parent.taskId, instruction, waitMs: 5000 });
    expect(result).toMatchObject({
      mode: "interrupt_resume", resumed_with_session: true, git_index_lock_detected: false,
      previous_task: { taskId: parent.taskId, status: "cancelled", sessionId, worktreePath: wt },
      task: {
        kind: "resume", status: "completed", parentTaskId: parent.taskId, sessionId, worktreePath: wt,
        worktreePathVerified: true, gitSnapshot: { base_commit: parent.gitSnapshot!.base_commit },
      },
    });
    expect(loadTask(parent.taskId, home)).toMatchObject({ status: "cancelled", sessionId });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ detached: true, signals: ["SIGTERM", "SIGKILL"] });
    expect(calls.map(c => c.cwd)).toEqual([wt, wt]);
    expect(calls[1].args).toEqual(expect.arrayContaining([flag, sessionId]));
    const delivered = [...calls[1].args, calls[1].stdin].join("\n");
    expect(delivered).toContain(instruction);
    expect(delivered).toContain("git status");
    expect(delivered).not.toContain("3-dot diff");
    expect(delivered).not.toContain("index.lock");
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it.each(["missing session", "custom without resumeArgs"])("keeps the checkout, base and bounded diff on %s", async reason => {
    const custom = reason.startsWith("custom");
    const { runner, start, home, repo, calls } = fixture(custom ? "custom" : "codex", { noResumeArgs: true });
    const parent = await start();
    const wt = parent.worktreePath!;
    const base = gitCmd(wt, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(wt, "committed.txt"), "on the branch\n");
    gitCmd(wt, "add", "committed.txt");
    gitCmd(wt, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "progress");
    const head = gitCmd(wt, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(wt, "partial.txt"), "still editing\n");
    fs.writeFileSync(path.join(wt, "z-large.txt"), "雪".repeat(8000) + "omitted tail");
    if (custom) calls[0].child.stdout.write('{"session_id":"cannot-resume"}\n');

    const result = await runner.steer({ taskId: parent.taskId, instruction, waitMs: 5000 });
    expect(result).toMatchObject({
      mode: "interrupt_fallback_run", resumed_with_session: false,
      fallback_reason: expect.stringMatching(custom ? /resumeArgs/ : /session/i),
      previous_task: { status: "cancelled", taskId: parent.taskId },
      task: {
        kind: "run", status: "completed", parentTaskId: parent.taskId, worktree: true, worktreePath: wt,
        worktreePathVerified: true, cwd: repo, model: "example-model", effort: "medium", sandbox: "workspace-write",
        gitSnapshot: { base_commit: base, head_commit: head, has_uncommitted_changes: true },
      },
    });
    expect(result.task.sessionId).toBeUndefined();
    expect(head).not.toBe(base);
    expect(calls.map(c => c.cwd)).toEqual([wt, wt]);
    expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([parent.taskId]);
    expect(fs.readFileSync(path.join(wt, "partial.txt"), "utf8")).toBe("still editing\n");
    expect(gitCmd(repo, "status", "--porcelain")).toBe("");
    const prompt = calls[1].stdin;
    for (const text of [instruction, "git status", "3-dot diff", base, "committed.txt", "partial.txt", "+on the branch", "+still editing", "truncated"]) {
      expect(prompt).toContain(text);
    }
    expect(prompt).not.toContain("omitted tail");
    expect(prompt).not.toContain("\uFFFD");
    expect(Buffer.byteLength(prompt)).toBeLessThan(10_000);
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it.each([false, true])("preserves index.lock and warns in the result and prompt (managed=%s)", async managed => {
    const { runner, start, calls, repo } = fixture();
    const parent = await start(managed);
    const cwd = parent.worktreePath ?? repo;
    const lockPath = path.join(gitCmd(cwd, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lockPath, "held", { flag: "wx" });
    if (managed) calls[0].child.stdout.write('{"thread_id":"resume-locked"}\n');
    const result = await runner.steer({ taskId: parent.taskId, instruction, waitMs: 5000 });
    expect(result.git_index_lock_detected).toBe(true);
    expect(result.warning).toContain(lockPath);
    expect(result.warning).toMatch(/do not delete/i);
    expect(calls[1].stdin).toContain(result.warning);
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, "utf8")).toBe("held");
    expect(result.task.status).toBe("completed");
  });

  it.each([true, false])("honors the optional native hook (steered=%s)", async steered => {
    const native = vi.fn(async () => ({ steered, message: "ack" }));
    const { runner, start, calls, profile, home } = fixture("codex", { native });
    const parent = await start();
    calls[0].child.stdout.write('{"thread_id":"native-target"}\n');
    const result = await runner.steer({ taskId: parent.taskId, instruction, waitMs: 5000 });
    expect(native).toHaveBeenCalledExactlyOnceWith({
      taskId: parent.taskId, cwd: parent.worktreePath, instruction, sessionId: "native-target", pid: calls[0].pid,
    }, profile);
    if (steered) {
      expect(result).toMatchObject({ mode: "native", message: "ack", task: { taskId: parent.taskId, status: "running" } });
      expect(calls).toHaveLength(1);
      expect(calls[0].signals).toEqual([]);
      expect(activeWorktreeLease(parent.worktreePath!, home)).toBe("agent");
    } else {
      expect(result.mode).toBe("interrupt_resume");
      expect(calls).toHaveLength(2);
      expect(calls[0].signals).toContain("SIGTERM");
    }
  });

  it.each([0, 1])("does not mutate a terminal task (exit %i)", async code => {
    const native = vi.fn();
    const { runner, start, calls, home } = fixture("codex", { native });
    const parent = await start(false);
    calls[0].child.emit("close", code);
    await runner.awaitCompletion(parent.taskId);
    const meta = getTaskPaths(parent.taskId, home).metaPath;
    const before = fs.readFileSync(meta, "utf8");
    await expect(runner.steer({ taskId: parent.taskId, instruction })).rejects.toThrow(code ? /failed/ : /completed/);
    expect(fs.readFileSync(meta, "utf8")).toBe(before);
    expect(calls[0].signals).toEqual([]);
    expect(native).not.toHaveBeenCalled();
    expect(listTasks(10, home)).toHaveLength(1);
  });
});

describe("steering lifecycle boundaries", () => {
  it.each([
    ["codex", "--ephemeral"],
    ["claude", "--no-session-persistence"],
  ] as const)("keeps %s ephemeral even if it emitted an ID", async (kind, flag) => {
    const { runner, repo, calls } = fixture(kind);
    const { taskId } = await runner.run({ cwd: repo, prompt: "private", ephemeral: true, waitMs: 0 });
    calls[0].child.stdout.write('{"thread_id":"temporary","session_id":"temporary"}\n');
    const result = await runner.steer({ taskId, instruction, waitMs: 5000 });
    expect(result).toMatchObject({
      mode: "interrupt_fallback_run", fallback_reason: expect.stringMatching(/ephemeral/i),
      previous_task: { sessionId: "temporary" }, task: { kind: "run", status: "completed" },
    });
    expect(calls[1].args).toContain(flag);
    expect(calls[1].args).not.toContain("temporary");
  });

  it.each([true, false])("keeps the Codex Git check override (resume=%s)", async resume => {
    const { runner, calls } = fixture();
    const { taskId } = await runner.run({
      cwd: makeTempDir(), prompt: "outside Git", skipGitRepoCheck: true, waitMs: 0,
    });
    if (resume) calls[0].child.stdout.write('{"thread_id":"saved"}\n');
    const result = await runner.steer({ taskId, instruction, waitMs: 5000 });
    expect(result.resumed_with_session).toBe(resume);
    expect(calls[1].args).toContain("--skip-git-repo-check");
  });

  it.each([
    ["codex", "--ephemeral", false],
    ["claude", "--no-session-persistence", false],
    ["codex", "--ephemeral", true],
    ["claude", "--no-session-persistence", true],
  ] as const)("preserves a %s profile's %s flag exactly once (removed=%s)", async (kind, flag, removed) => {
    const { runner, start, calls, profile, configPath } = fixture(kind);
    const configure = (extraArgs: string[]) => saveConfig({
      ...getDefaultConfig(), defaultExecutor: "example", executors: { example: { ...profile, extraArgs } },
    }, configPath);
    configure([flag]);
    const { taskId } = await start(false);
    calls[0].child.stdout.write('{"thread_id":"temporary","session_id":"temporary"}\n');
    if (removed) configure([]);
    const result = await runner.steer({ taskId, instruction, waitMs: 5000 });
    expect(result).toMatchObject({ mode: "interrupt_fallback_run", previous_task: { sessionId: "temporary" } });
    expect(calls[1].args.filter(arg => arg === flag)).toHaveLength(1);
  });

  it("does not interpret a positional argument after -- as a persistence flag", async () => {
    const { runner, start, calls, profile, configPath } = fixture();
    saveConfig({
      ...getDefaultConfig(), defaultExecutor: "example",
      executors: { example: { ...profile, extraArgs: ["--", "--ephemeral"] } },
    }, configPath);
    const { taskId } = await start(false);
    calls[0].child.stdout.write('{"thread_id":"saved"}\n');
    expect((await runner.steer({ taskId, instruction, waitMs: 5000 })).mode).toBe("interrupt_resume");
  });

  it("rejects redirected launch options before interruption", async () => {
    const { runner, start, home, calls } = fixture();
    const { taskId } = await start(false);
    const file = path.join(makeTempDir(), "foreign");
    fs.writeFileSync(file, '{"skipGitRepoCheck":true}');
    fs.symlinkSync(file, path.join(getTaskPaths(taskId, home).taskDir, ".steer-options.json"));
    await expect(runner.steer({ taskId, instruction })).rejects.toThrow(/steer options/i);
    expect(calls[0].signals).toEqual([]);
    expect(runner.isActive(taskId)).toBe(true);
  });

  it.each(["cancel", "disk"])("uses the final session even when only %s has it", async source => {
    const { runner, start, home, calls } = fixture();
    const parent = await start();
    calls[0].child.stdout.write('{"thread_id":"late-id"}');
    const cancel = runner.cancel.bind(runner);
    vi.spyOn(runner, "cancel").mockImplementationOnce(async taskId => {
      const result = await cancel(taskId);
      const stale = { ...result.task, sessionId: undefined };
      if (source === "cancel") saveTask(stale, home);
      else result.task = stale;
      return result;
    });
    expect(await runner.steer({ taskId: parent.taskId, instruction, waitMs: 5000 })).toMatchObject({
      mode: "interrupt_resume", previous_task: { sessionId: "late-id" }, task: { sessionId: "late-id" },
    });
    expect(loadTask(parent.taskId, home)?.sessionId).toBe("late-id");
  });

  it("does not interrupt on an ambiguous native delivery error", async () => {
    const native = vi.fn().mockRejectedValue(new Error("acknowledgement lost"));
    const { runner, start, calls } = fixture("codex", { native });
    const { taskId } = await start(false);
    await expect(runner.steer({ taskId, instruction })).rejects.toThrow(/acknowledgement lost/);
    expect(calls).toHaveLength(1);
    expect(calls[0].signals).toEqual([]);
    expect(runner.isActive(taskId)).toBe(true);
  });

  it("allows only one continuation when two clients interrupt the same detached task", async () => {
    const { runner, start, home } = fixture();
    const parent = await start(false);
    const stop = watchCancellation(parent.taskId, home, () => { void runner.cancel(parent.taskId); });
    const steer = () => {
      const client = new TaskRunner({
        marshaiHome: home,
        spawnFn: () => {
          const child = new FakeChildProcess();
          queueMicrotask(() => child.emit("close", 0));
          return child as unknown as ChildProcess;
        },
      });
      return client.steer({ taskId: parent.taskId, instruction, waitMs: 5000 });
    };
    try {
      const results = await Promise.allSettled([steer(), steer()]);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(listTasks(10, home)).toHaveLength(2);
    } finally {
      stop();
    }
  });

  it("waits past the cancel response for escalation, session capture and lease release", async () => {
    const { runner, start, calls, home } = fixture();
    const parent = await start();
    const child = calls[0].child;
    const kill = child.kill.bind(child);
    vi.spyOn(child, "kill").mockImplementation(signal => {
      if (signal === "SIGTERM") return true;
      child.stdout.write('{"thread_id":"last-fragment"}');
      return kill(signal);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const steering = runner.steer({ taskId: parent.taskId, instruction, waitMs: 5000 });
    await vi.advanceTimersByTimeAsync(2100);
    expect(calls).toHaveLength(1);
    expect(activeWorktreeLease(parent.worktreePath!, home)).toBe("agent");
    await expect(runner.steer({ taskId: parent.taskId, instruction })).rejects.toThrow(/already stopping/);
    await vi.advanceTimersByTimeAsync(2900);
    vi.useRealTimers();
    expect(await steering).toMatchObject({
      mode: "interrupt_resume", task: { sessionId: "last-fragment", status: "completed" },
    });
    expect(calls).toHaveLength(2);
  });

  it("keeps the lease through a background fallback and applies its own timeout", async () => {
    const { runner, start, calls, home } = fixture("codex", { holdNext: true });
    const parent = await start();
    const result = await runner.steer({ taskId: parent.taskId, instruction, waitMs: 0, timeoutMs: 100 });
    expect(result.task.status).toBe("running");
    expect(activeWorktreeLease(parent.worktreePath!, home)).toBe("agent");
    expect(await runner.awaitCompletion(result.task.taskId)).toMatchObject({ status: "timed_out" });
    expect(calls[1].signals).toContain("SIGTERM");
    expect(activeWorktreeLease(parent.worktreePath!, home)).toBeUndefined();
  });

  it("leaves interrupted edits in place and drops the new lease if startup fails", async () => {
    const { runner, start, home } = fixture("codex", { failNext: true });
    const parent = await start();
    const file = path.join(parent.worktreePath!, "draft");
    fs.writeFileSync(file, "keep");
    await expect(runner.steer({ taskId: parent.taskId, instruction })).rejects.toThrow(/continuation spawn failed/);
    expect(fs.readFileSync(file, "utf8")).toBe("keep");
    expect(listTasks(10, home)).toMatchObject([{ taskId: parent.taskId, status: "cancelled" }]);
    expect(activeWorktreeLease(parent.worktreePath!, home)).toBeUndefined();
  });

  it("never replaces a lease acquired by a human after interruption", async () => {
    const { runner, start, calls, home } = fixture();
    const parent = await start();
    let lease: ReturnType<typeof acquireWorktreeLease> | undefined;
    runner.addTerminalListener(task => {
      if (task.taskId === parent.taskId) {
        lease = acquireWorktreeLease({ worktreePath: parent.worktreePath!, marshaiHome: home, role: "human" });
      }
    });
    try {
      await expect(runner.steer({ taskId: parent.taskId, instruction })).rejects.toThrow(WorktreeLeaseConflictError);
      expect(calls).toHaveLength(1);
      expect(activeWorktreeLease(parent.worktreePath!, home)).toBe("human");
    } finally {
      lease?.release();
    }
  });

  it("rejects traversal, invalid input, recursive delegation and profile drift before interruption", async () => {
    const { runner, start, calls, home, configPath, profile } = fixture();
    const { taskId } = await start(false);
    await expect(runner.steer({ taskId: "../task", instruction })).rejects.toThrow(/Invalid task_id/);
    await expect(runner.steer({ taskId: "missing", instruction })).rejects.toThrow(/not found/);
    await expect(runner.steer({ taskId, instruction: "  " })).rejects.toThrow(/instruction/);
    await expect(runner.steer({ taskId, instruction, waitMs: -1 })).rejects.toThrow(/waitMs/);
    const nested = new TaskRunner({ marshaiHome: home, env: { MARSHAI_DEPTH: "1" } });
    await expect(nested.steer({ taskId, instruction })).rejects.toThrow(/Nested MarshAI delegation/);
    saveConfig({ ...getDefaultConfig(), executors: { example: { ...profile, command: "other" } } }, configPath);
    await expect(runner.steer({ taskId, instruction })).rejects.toThrow(/command/);
    expect(calls[0].signals).toEqual([]);
    expect(loadTask(taskId, home)?.status).toBe("running");
  });

  it("refuses a redirected managed checkout before signalling or reading a diff", async () => {
    const { runner, start, calls, home, repo } = fixture();
    const task = await start();
    const outside = path.join(makeTempDir(), "checkout");
    gitCmd(repo, "worktree", "add", "--detach", outside);
    saveTask({ ...task, worktreePath: fs.realpathSync.native(outside) }, home);
    await expect(runner.steer({ taskId: task.taskId, instruction })).rejects.toThrow(/invalid worktree/);
    expect(calls[0].signals).toEqual([]);
  });

  it("does not start another executor when cancellation cannot be confirmed", async () => {
    const { runner, start, home, calls } = fixture();
    const task = await start(false);
    saveTask({ ...task, detached: false, pid: undefined, ownerPid: undefined }, home);
    const other = new TaskRunner({ marshaiHome: home });
    await expect(other.steer({ taskId: task.taskId, instruction })).rejects.toThrow(/no recorded pid/);
    expect(listTasks(10, home)).toMatchObject([{ status: "running" }]);
    expect(calls[0].signals).toEqual([]);
    expect(runner.isActive(task.taskId)).toBe(true);
  });

  it("does not signal a foreign executor without a verified process group", async () => {
    const { start, home } = fixture();
    const task = await start(false);
    saveTask({ ...task, detached: false, pidStartedAt: "executor" }, home);
    const signalFn = vi.fn();
    const other = new TaskRunner({
      marshaiHome: home, signalFn, crossProcessKillGraceMs: 50,
      probeFn: () => ({ alive: true, state: "running", canSignal: true, startedAt: "executor" }),
    });
    await expect(other.steer({ taskId: task.taskId, instruction })).rejects.toThrow(/process group/);
    expect(signalFn).not.toHaveBeenCalled();
    expect(loadTask(task.taskId, home)?.status).toBe("running");
  });

  it("leaves the owning runner's local fallback alone when it cannot signal a group", async () => {
    const { runner, start, calls } = fixture("codex", { supervision: "dispatch" });
    vi.spyOn(childProcess, "fork").mockImplementation(() => {
      throw Object.assign(new Error("detached spawn denied"), { code: "EPERM" });
    });
    const task = await start(false);
    expect(task.detached).toBeUndefined();
    await expect(runner.steer({ taskId: task.taskId, instruction })).rejects.toThrow(/process group/);
    expect(calls).toHaveLength(1);
    expect(calls[0].child.killedSignals).toEqual([]);
    expect(runner.isActive(task.taskId)).toBe(true);
  });

  it("refuses to continue when an orphan leader exited but its process group is still alive", async () => {
    const { start, home } = fixture();
    const task = await start(false);
    saveTask({ ...task, ownerPid: 98_000_000, ownerPidStartedAt: "gone", pidStartedAt: "executor" }, home);
    let alive = true;
    const signalFn = vi.fn(() => { alive = false; });
    const spawnFn = vi.fn(() => { throw new Error("unexpected continuation"); });
    const other = new TaskRunner({
      marshaiHome: home, signalFn, spawnFn, crossProcessKillGraceMs: 50,
      probeFn: pid => pid === task.pid && alive
        ? { alive: true, state: "running", canSignal: true, startedAt: "executor" }
        : { alive: false, state: "exited", canSignal: false },
    });
    await expect(other.steer({ taskId: task.taskId, instruction })).rejects.toThrow(/process group/);
    expect(signalFn).toHaveBeenCalledExactlyOnceWith(-task.pid!, "SIGTERM");
    expect(spawnFn).not.toHaveBeenCalled();
  });
});

describe("steering context", () => {
  it("checks the enclosing repository without following redirected .git or foreign worktree pointers", () => {
    const repo = fs.realpathSync.native(makeTempDir());
    initRepo(repo);
    const nested = path.join(repo, "nested");
    fs.mkdirSync(nested);
    const lockPath = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lockPath, "held");
    expect(detectGitIndexLock(nested)).toMatchObject({ locked: true, lockPath });
    const wrong = makeTempDir();
    fs.symlinkSync(path.join(repo, ".git"), path.join(wrong, ".git"), "dir");
    expect(detectGitIndexLock(wrong)).toMatchObject({ locked: false, warning: expect.any(String) });
    const linked = path.join(makeTempDir(), "linked");
    gitCmd(repo, "worktree", "add", "--detach", linked);
    const linkedLock = path.join(gitCmd(linked, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(linkedLock, "held");
    const other = makeTempDir();
    fs.copyFileSync(path.join(linked, ".git"), path.join(other, ".git"));
    expect(detectGitIndexLock(other)).toMatchObject({ locked: false, warning: expect.any(String) });
    expect(detectGitIndexLock(linked)).toMatchObject({ locked: true, lockPath: linkedLock });
    expect(fs.readFileSync(lockPath, "utf8")).toBe("held");
    expect(fs.readFileSync(linkedLock, "utf8")).toBe("held");
  });

  it("omits diff content on session resume even when a summary was supplied", () => {
    const prompt = buildSteerPrompt({
      instruction, interruptedTask: { taskId: "old" }, diffSummary: "large unrelated patch", usedFallbackRun: false,
    });
    expect(prompt).toContain("git status");
    expect(prompt).not.toContain("large unrelated patch");
  });
});

describe("steer CLI", () => {
  const cli = (home: string, ...args: string[]) => spawnSync(
    process.execPath, ["--import", "tsx", "src/index.ts", "steer", ...args],
    { env: { ...isolatedRunnerEnv(home), MARSHAI_HOME: home }, encoding: "utf8", timeout: 15_000 }
  );

  it("reports invalid flags as JSON without starting a task", () => {
    const home = makeTempDir();
    const output = cli(home, "task", instruction, "--wait-ms=oops", "--json");
    expect(output.status).toBe(1);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("--wait-ms") });
    expect(listTasks(10, home)).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("hands a detached fallback the same dirty checkout and emits compact JSON", async () => {
    const home = makeTempDir();
    const repo = makeTempDir();
    initRepo(repo);
    const script = `
      const fs = require("node:fs");
      const prompt = fs.readFileSync(0, "utf8");
      if (!fs.existsSync("draft")) {
        process.on("SIGTERM", () => { fs.writeFileSync("stopped", "yes"); process.exit(0); });
        fs.writeFileSync("draft", "in progress");
        setTimeout(() => process.exit(2), 20000);
      } else {
        fs.writeFileSync("delivered", prompt);
        process.stdout.write("private raw output");
      }
    `;
    saveConfig({
      ...getDefaultConfig(), defaultExecutor: "custom",
      executors: { custom: { adapter: "custom", enabled: true, command: process.execPath, runArgs: ["-e", script] } },
    }, path.join(home, "config.json"));
    const runner = new TaskRunner({ marshaiHome: home, supervision: "dispatch" });
    const parent = await runner.run({ cwd: repo, prompt: "original", worktree: true, waitMs: 0 });
    const wt = parent.worktreePath!;
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(wt, "draft"))).toBe(true), { timeout: 5000 });
      const output = cli(home, parent.taskId, instruction, "--wait-ms", "5000", "--timeout-ms=10000", "--json");
      expect(output.status, output.stderr || output.stdout).toBe(0);
      const result = JSON.parse(output.stdout);
      expect(result).toMatchObject({
        mode: "interrupt_fallback_run", previous_task: { task_id: parent.taskId, status: "cancelled" },
        task: {
          status: "completed", worktree_path: wt, parent_task_id: parent.taskId,
          git_snapshot: { base_commit: parent.gitSnapshot!.base_commit },
        },
      });
      expect(output.stdout).not.toContain("private raw output");
      expect(fs.readFileSync(path.join(wt, "stopped"), "utf8")).toBe("yes");
      const prompt = fs.readFileSync(getPromptPath(result.task.task_id, home), "utf8");
      expect(prompt).toContain(instruction);
      expect(prompt).toContain("draft");
      expect(fs.readFileSync(path.join(wt, "delivered"), "utf8")).toContain(prompt);
      expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([parent.taskId]);
    } finally {
      if (loadTask(parent.taskId, home)?.status === "running") await runner.cancel(parent.taskId);
    }
  }, 25_000);
});

it.runIf(process.platform !== "win32")("stops a local executor's TERM-resistant descendant before continuing", async () => {
  const home = makeTempDir();
  const repo = makeTempDir();
  const script = `
    const fs = require("node:fs");
    process.stdin.resume();
    if (!fs.existsSync("descendant")) {
      process.on("SIGTERM", () => process.exit(0));
      require("node:child_process").spawn(process.execPath, ["-e", \`
        process.on("SIGTERM", () => {});
        require("node:fs").writeFileSync("descendant", String(process.pid));
        setTimeout(() => process.exit(0), 15000);
      \`], { stdio: "ignore" });
    }
  `;
  saveConfig({
    ...getDefaultConfig(), defaultExecutor: "custom",
    executors: { custom: { adapter: "custom", enabled: true, command: process.execPath, runArgs: ["-e", script] } },
  }, path.join(home, "config.json"));
  const runner = new TaskRunner({ marshaiHome: home });
  runners.push(runner);
  const task = await runner.run({ cwd: repo, prompt: "begin", waitMs: 0 });
  const marker = path.join(repo, "descendant");
  await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 5000 });
  const pid = Number(fs.readFileSync(marker, "utf8"));
  const result = await runner.steer({ taskId: task.taskId, instruction, waitMs: 5000 });
  expect(result.task.status).toBe("completed");
  expect(probeLocalProcess(pid).alive).toBe(false);
}, 15000);
