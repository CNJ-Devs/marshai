import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { CorruptTaskMetadataError, getTaskPaths } from "../src/store.js";
import { createTempTracker, FakeChildProcess, isolatedRunnerEnv } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
const maxDelay = 2_147_483_647;

function fixture() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const home = makeTempDir();
  const child = new FakeChildProcess();
  const runner = new TaskRunner({
    marshaiHome: home, env: isolatedRunnerEnv(home),
    spawnFn: () => child as unknown as ChildProcess,
  });
  return { home, child, runner };
}

afterEach(() => {
  vi.useRealTimers();
  cleanupTempDirs();
});

describe("TaskRunner timers", () => {
  it.each(["run", "resume", "review", "config"])("honors the full hard timeout for %s", async kind => {
    const { home, child, runner } = fixture();
    const timeoutMs = maxDelay + 1;
    if (kind === "config") {
      saveConfig({ ...getDefaultConfig(), defaultTimeoutMs: timeoutMs }, path.join(home, "config.json"));
    }
    const params = { cwd: home, waitMs: 0, timeoutMs: kind === "config" ? undefined : timeoutMs };
    const task = kind === "review" ? await runner.review({ ...params, uncommitted: true })
      : kind === "resume" ? await runner.resume({ ...params, prompt: "Resume", sessionId: "ses_long" })
      : await runner.run({ ...params, prompt: "Run" });
    const done = runner.awaitCompletion(task.taskId);
    vi.advanceTimersByTime(maxDelay);
    expect(child.killedSignals).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(child.killedSignals).toEqual(["SIGTERM"]);
    await expect(done).resolves.toMatchObject({ status: "timed_out" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honors a long foreground wait and cancels a rearmed hard timeout on early completion", async () => {
    const { home, child, runner } = fixture();
    saveConfig({
      ...getDefaultConfig(), defaultWaitMs: maxDelay + 20, defaultTimeoutMs: 2 * maxDelay + 50,
    }, path.join(home, "config.json"));
    const run = runner.run({ cwd: home, prompt: "Run" });
    const returned = vi.fn();
    void run.then(returned);
    await vi.advanceTimersByTimeAsync(maxDelay + 19);
    expect(returned).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const task = await run;
    expect(task.status).toBe("running");
    const done = runner.awaitCompletion(task.taskId);
    child.emit("close", 0);
    await done;
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(maxDelay + 50);
    expect(child.killedSignals).toEqual([]);
  });

  it.each(["missing", "corrupt"])("rejects %s metadata at an active wait deadline and stops progress", async problem => {
    const { home, child, runner } = fixture();
    const task = await runner.run({ cwd: home, prompt: "Run", waitMs: 0 });
    const { metaPath } = getTaskPaths(task.taskId, home);
    const wait = runner.waitForTask(task.taskId, 100, vi.fn());
    if (problem === "missing") fs.unlinkSync(metaPath);
    else fs.writeFileSync(metaPath, "{");
    try {
      vi.advanceTimersByTime(100);
      if (problem === "missing") await expect(wait).rejects.toThrow(`Task not found: ${task.taskId}`);
      else await expect(wait).rejects.toBeInstanceOf(CorruptTaskMetadataError);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      child.emit("close", 0);
      await runner.awaitCompletion(task.taskId);
    }
  });
});
