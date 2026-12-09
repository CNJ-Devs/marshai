import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { TaskRunner } from "../src/runner.js";
import { listTasks, loadTask } from "../src/store.js";
import {
  cleanupRepoTemplate,
  createTempTracker,
  FakeChildProcess,
  gitCmd,
  initRepo,
  isolatedRunnerEnv,
  setupWorktreeRunner,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

afterAll(() => {
  cleanupRepoTemplate();
});

describe("TaskRunner lifecycle setup failure and ENOSPC recovery", () => {
  it.each(["log open", "log stream", "stdin"])("reaps the child before rolling back a %s setup failure", async (stage) => {
    const { repo, home, configPath } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    const child = new FakeChildProcess();
    const fail = () => { throw new Error("setup failed"); };
    const spawnFn = vi.fn(() => {
      if (stage === "log open") {
        const [taskId] = fs.readdirSync(path.join(home, "tasks"));
        fs.mkdirSync(loadTask(taskId, home)!.logPath);
      }
      return child as unknown as ChildProcess;
    });
    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn, env: isolatedRunnerEnv(home) });
    const spy = stage === "log stream"
      ? vi.spyOn(fs, "createWriteStream").mockImplementationOnce(fail)
      : stage === "stdin" ? vi.spyOn(child.stdin, "end").mockImplementationOnce(fail) : undefined;
    // Hold close until we can observe that rollback is waiting for the child.
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    try {
      const rejected = expect(runner.run({ cwd: repo, prompt: "Edit", worktree: true })).rejects.toThrow(stage === "log open" ? /EISDIR/ : /setup failed/);
      await new Promise((resolve) => setImmediate(resolve));
      expect(spawnFn).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledWith("SIGKILL");
      expect(fs.readdirSync(path.join(home, "tasks"))).toHaveLength(1);
      child.emit("close", null);
      await rejected;
    } finally { spy?.mockRestore(); }
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
    expect(listTasks(undefined, home)).toEqual([]);
    for (const dir of ["tasks", "worktrees"]) expect(fs.readdirSync(path.join(home, dir))).toEqual([]);
  });

  it.each(["log only", "shared volume"])("GATE_PROPOSAL: preserves partial work after ENOSPC (%s)", async (failure) => {
    const { repo, home, configPath } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const child = new FakeChildProcess();
    const runner = new TaskRunner({ marshaiHome: home, configPath, env: isolatedRunnerEnv(home),
      spawnFn: () => child as unknown as ChildProcess });
    const createStream = fs.createWriteStream;
    const spy = vi.spyOn(fs, "createWriteStream").mockImplementationOnce((...args) => {
      const stream = createStream(...args);
      vi.spyOn(stream, "write").mockImplementationOnce(() => {
        setImmediate(() => stream.emit("error", new Error("ENOSPC: no space left on device")));
        return false;
      });
      return stream;
    });
    const rename = fs.renameSync;
    const metadata = vi.spyOn(fs, "renameSync");
    try {
      const started = await runner.run({ cwd: repo, prompt: "Edit", worktree: true, waitMs: 0 });
      expect(started.status).toBe("running");
      const partial = path.join(started.worktreePath!, "partial.txt");
      fs.writeFileSync(partial, "partial");
      if (failure === "shared volume") {
        metadata.mockImplementation((from, to) => {
          if (path.basename(String(to)) === "meta.json") throw new Error("ENOSPC: no space left on device");
          rename(from, to);
        });
      }
      child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "ses_enospc" }) + "\n");
      if (failure === "shared volume") expect(child.killedSignals).toEqual(["SIGKILL"]);
      const { task, isActive } = await runner.waitForTask(started.taskId, 2000);
      expect(child.killedSignals).toEqual(["SIGKILL"]);
      expect(isActive).toBe(false);
      expect(task).toMatchObject({ status: "failed", error: expect.stringMatching(/ENOSPC/) });
      if (failure === "shared volume") {
        expect(loadTask(started.taskId, home)?.status).toBe("running");
        expect(runner.getStatus(started.taskId)).toMatchObject({ task, isActive: false });
        expect(await runner.waitForTask(started.taskId, 2000)).toEqual({ task, isActive: false });
        expect(runner.getStatus()).toMatchObject({ tasks: [task] });
      }
      expect(fs.readFileSync(partial, "utf8")).toBe("partial");
    } finally { metadata.mockRestore(); spy.mockRestore(); }
  });
});
