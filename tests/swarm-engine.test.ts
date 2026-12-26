import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { SwarmEngine } from "../src/swarm/engine.js";
import { assertSafeSwarmId, getSwarmPaths } from "../src/swarm/store.js";
import type { SpawnFn } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-swarm-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(signal?: NodeJS.Signals | number): boolean {
    this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
    this.stdout.end();
    this.stderr.end();
    this.emit("close", null);
    return true;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SwarmEngine & store safety", () => {
  it("rejects path traversal and symlink escapes in swarm store", () => {
    const home = makeTempDir("marshai-swarm-sec-");
    expect(() => assertSafeSwarmId("../escape")).toThrow();
    expect(() => assertSafeSwarmId("a/b")).toThrow();
    expect(() => assertSafeSwarmId("..")).toThrow();

    const swarmsRoot = path.join(home, "swarms");
    fs.mkdirSync(swarmsRoot, { recursive: true });
    const outside = makeTempDir("marshai-outside-");
    fs.symlinkSync(outside, path.join(swarmsRoot, "swm_sym"));

    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);
    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const engine = new SwarmEngine({ marshaiHome: home, configPath, runner });
    expect(() => engine.getStatus("swm_sym")).toThrow(/symlink/i);
    expect(getSwarmPaths("swm_ok", home).swarmDir).toContain(path.join("swarms", "swm_ok"));

    // Symlinked swarms root itself must be rejected
    const homeSymRoot = makeTempDir("marshai-swarm-root-sym-");
    fs.symlinkSync(outside, path.join(homeSymRoot, "swarms"));
    const runner2 = new TaskRunner({ marshaiHome: homeSymRoot, configPath });
    const engine2 = new SwarmEngine({ marshaiHome: homeSymRoot, configPath, runner: runner2 });
    expect(() => engine2.getStatus("swm_any")).toThrow(/symlink/i);
  });

  it("supports create, sharded add, warm resume post, switchModel, channels, plan, fork, overview, and finish", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    initGitRepo(repo);
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const spawnedArgs: string[][] = [];
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      spawnedArgs.push([...args]);
      const child = new FakeChildProcess();
      const outIdx = args.indexOf("-o");
      const outputPath = outIdx >= 0 ? args[outIdx + 1] : "";
      let promptText = "";
      child.stdin.on("data", (chunk) => {
        promptText += chunk.toString("utf8");
      });
      child.stdin.on("end", () => {
        const isResume = args.includes("resume");
        const sessionId = isResume ? args[args.indexOf("resume") + 6] ?? "ses_resumed" : `ses_${spawnedArgs.length}`;
        child.stdout.write(`${JSON.stringify({ thread_id: sessionId })}\n`);
        if (outputPath) {
          fs.writeFileSync(
            outputPath,
            JSON.stringify({
              status: "completed",
              summary: isResume
                ? `Resumed ok for: ${promptText.slice(0, 40)}`
                : `Completed slice`,
              changed_files: [],
              commands_run: [],
              blockers: [],
              next_steps: [],
            }),
            "utf8"
          );
        }
        child.stdout.end();
        child.stderr.end();
        child.exitCode = 0;
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const engine = new SwarmEngine({ marshaiHome: home, configPath, runner });

    const { swarm } = engine.createSwarm({
      title: "Demo Swarm",
      goal: "Ship Super-Swarm",
      cwd: repo,
    });
    expect(engine.listSwarms()).toHaveLength(1);
    expect(engine.setTitle(swarm.swarmId, "Renamed Swarm").title).toBe("Renamed Swarm");
    expect(engine.listModels().default_executor).toBe("codex");

    // Sharded add (2 workers)
    const addRes = await engine.addWorker({
      swarmId: swarm.swarmId,
      name: "coder",
      brief: "Implement core module",
      tasks: ["part A", "part B"],
      channels: ["backend"],
      waitMs: 5000,
    });
    expect(addRes.added.map((m) => m.name)).toEqual(["coder-1", "coder-2"]);
    await engine.flushBackgroundWatchers();

    const firstSession = engine.getStatus(swarm.swarmId).members.find((m) => m.name === "coder-1")?.sessionId;
    expect(firstSession).toBeTruthy();

    // Switch model preserves sessionId
    const switched = engine.switchModel({
      swarmId: swarm.swarmId,
      name: "coder-1",
      model: "gpt-custom",
      effort: "xhigh",
    });
    expect(switched.member.model).toBe("gpt-custom");
    expect(switched.member.effort).toBe("xhigh");
    expect(switched.member.sessionId).toBe(firstSession);

    // Reject @#main
    await expect(
      engine.postMessage({ swarmId: swarm.swarmId, author: "coordinator", text: "@#main hello" })
    ).rejects.toThrow(/@#main/);

    // Post @coder-1 triggers warm resume with switched model
    const postRes = await engine.postMessage({
      swarmId: swarm.swarmId,
      author: "coordinator",
      text: "@coder-1 please polish tests\nScreenshot: /tmp/snap.png | UI ready",
    });
    expect(postRes.woken).toEqual(["coder-1"]);
    await engine.flushBackgroundWatchers();
    const resumeCall = spawnedArgs.find((a) => a.includes("resume"));
    expect(resumeCall).toBeTruthy();
    expect(resumeCall).toContain("gpt-custom");

    // Fork from coder-1
    const forked = await engine.addWorker({
      swarmId: swarm.swarmId,
      name: "reviewer",
      role: "worker",
      brief: "Audit coder-1 work",
      fork: "coder-1",
      waitMs: 5000,
    });
    expect(forked.added[0]?.forkedFrom).toBe("coder-1");
    await engine.flushBackgroundWatchers();

    // Channel lifecycle
    const ch = engine.manageChannel({
      swarmId: swarm.swarmId,
      action: "create",
      name: "ui",
      member: "reviewer",
    });
    expect(ch.channel?.name).toBe("ui");
    engine.manageChannel({ swarmId: swarm.swarmId, action: "unsubscribe", name: "ui", member: "reviewer" });
    engine.manageChannel({ swarmId: swarm.swarmId, action: "archive", name: "ui" });

    // Plan & overview
    engine.updatePlan({
      swarmId: swarm.swarmId,
      goal: "Ship Super-Swarm",
      steps: [
        { title: "Build engine", status: "done", owner: "coder-1" },
        { title: "Review", status: "in_progress", owner: "reviewer" },
      ],
    });
    const overview = engine.buildOverview(swarm.swarmId);
    expect(overview.progressPct).toBe(50);
    expect(overview.recentScreenshots).toEqual([{ path: "/tmp/snap.png", caption: "UI ready" }]);

    // waitBoard immediate hit
    const waitRes = await engine.waitBoard({
      swarmId: swarm.swarmId,
      sinceSeq: 0,
      timeoutMs: 200,
    });
    expect(waitRes.timedOut).toBe(false);
    expect(waitRes.messages.length).toBeGreaterThan(0);

    // Finish
    const finished = engine.finishSwarm(swarm.swarmId, "All slices complete");
    expect(finished.status).toBe("finished");
  });

  it("refuses to kill a worker with a dirty managed worktree unless force=true", async () => {
    const home = makeTempDir("marshai-home-dirty-");
    const repo = makeTempDir("marshai-repo-dirty-");
    initGitRepo(repo);
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const fakeSpawn: SpawnFn = () => {
      const child = new FakeChildProcess();
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write('{"thread_id":"ses_wt_1"}\n');
        child.stdout.end();
        child.stderr.end();
        child.exitCode = 0;
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const engine = new SwarmEngine({ marshaiHome: home, configPath, runner });
    const { swarm } = engine.createSwarm({ title: "WT Swarm", cwd: repo });

    const added = await engine.addWorker({
      swarmId: swarm.swarmId,
      name: "wt-worker",
      brief: "Edit in worktree",
      workspace: "share",
      waitMs: 5000,
    });
    await engine.flushBackgroundWatchers();
    const wtPath = added.tasks[0]?.worktreePath;
    expect(wtPath).toBeTruthy();

    // Dirty the managed worktree
    fs.writeFileSync(path.join(wtPath!, "untracked.txt"), "dirty\n", "utf8");

    await expect(
      engine.killMember({ swarmId: swarm.swarmId, name: "wt-worker" })
    ).rejects.toThrow(/uncommitted changes/);

    const forced = await engine.killMember({
      swarmId: swarm.swarmId,
      name: "wt-worker",
      force: true,
    });
    expect(forced.member.status).toBe("killed");
  });
});
