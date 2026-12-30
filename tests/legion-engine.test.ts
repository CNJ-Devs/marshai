import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { getTaskPaths, listTasks } from "../src/store.js";
import { LegionEngine } from "../src/legion/engine.js";
import { registerLegionTools } from "../src/legion/tools.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import { assertSafeLegionId, getLegionPaths, listLegions, saveLegion } from "../src/legion/store.js";
import { removeManagedWorktreeSafe } from "../src/worktree.js";
import type { SpawnFn } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-legion-"): string {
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

describe("LegionEngine & store safety", () => {
  it("keeps an older active Mission ahead of 50 newer finished ones before list limits", () => {
    const home = makeTempDir();
    const engine = new LegionEngine({ marshaiHome: home, runner: new TaskRunner({ marshaiHome: home }) });
    const { legion } = engine.createLegion({ title: "Live", cwd: home });
    for (let i = 1; i <= 50; i++) {
      const updatedAt = new Date(Date.parse(legion.updatedAt) + i * 1000).toISOString();
      saveLegion({ ...legion, legionId: `done-${i}`, status: "finished", updatedAt, finishedAt: updatedAt }, home);
    }
    expect(listLegions(1, home, "mission").map((record) => record.legionId)).toEqual([legion.legionId]);
    const dashboard = new MarshaiDashboardService({
      marshaiHome: home, mode: "http", runtimeInfoFn: () => { throw new Error("unused"); },
    });
    const page = dashboard.listLegions().legions;
    expect(page).toHaveLength(50);
    expect(page.slice(0, 3).map((record) => record.legion_id)).toEqual([legion.legionId, "done-50", "done-49"]);
    expect(dashboard.getBootstrapPayload().legions_summary.active).toBe(1);
  });

  it.each(["present", "missing", "corrupt"])("records completion once after multiple days with %s worker metadata", async metadata => {
    const home = makeTempDir();
    const child = new FakeChildProcess();
    const runner = new TaskRunner({ marshaiHome: home, spawnFn: () => child as unknown as ChildProcess });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "Long run", cwd: home });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { tasks: [task] } = await engine.addWorker({ legionId, name: "builder", brief: "Build", waitMs: 0 });
      const { metaPath } = getTaskPaths(task.taskId, home);
      if (metadata === "missing") fs.unlinkSync(metaPath);
      if (metadata === "corrupt") fs.writeFileSync(metaPath, "{");
      await vi.advanceTimersByTimeAsync(2 * 86_400_000 + 1);
      expect(runner.isActive(task.taskId)).toBe(true);
      child.stdout.end('{"thread_id":"ses_long"}\n');
      child.stderr.end();
      child.exitCode = 0;
      child.emit("close", 0);
      await runner.awaitCompletion(task.taskId);
      await engine.flushBackgroundWatchers();
      expect(engine.getStatus(legionId).members.find(member => member.name === "builder")).toMatchObject({
        status: "waiting", lastTaskId: task.taskId, sessionId: "ses_long",
      });
      const events = engine.readBoard({ legionId, author: "builder" }).messages;
      expect(events.filter(event => event.kind === "completion")).toMatchObject([{ taskId: task.taskId }]);
    } finally {
      vi.useRealTimers();
      if (child.exitCode === null) child.kill();
      await engine.flushBackgroundWatchers();
      engine.dispose();
    }
  });

  it("defaults legacy Legion metadata to mission on read and preserves explicit kinds in dashboard lists", () => {
    const home = makeTempDir();
    const engine = new LegionEngine({ marshaiHome: home, runner: new TaskRunner({ marshaiHome: home }) });
    const dashboard = new MarshaiDashboardService({
      marshaiHome: home, mode: "http", runtimeInfoFn: () => { throw new Error("unused"); },
    });
    const { legion } = engine.createLegion({ title: "Legacy", cwd: home });
    const { metaPath } = getLegionPaths(legion.legionId, home);
    const legacy = JSON.stringify({ ...legion, kind: undefined });
    fs.writeFileSync(metaPath, legacy);
    expect(engine.getStatus(legion.legionId).legion).toMatchObject({ ...legion, kind: "mission" });
    expect(dashboard.listLegions().legions).toMatchObject([{ kind: "mission", title: "Legacy" }]);
    expect(fs.readFileSync(metaPath, "utf8")).toBe(legacy);

    fs.writeFileSync(metaPath, JSON.stringify({ ...legion, kind: "wargame" }));
    engine.setTitle(legion.legionId, "Exercise");
    expect(dashboard.listLegions().legions).toMatchObject([{ kind: "wargame", title: "Exercise" }]);
    fs.writeFileSync(metaPath, JSON.stringify({ ...legion, kind: "unknown" }));
    expect(dashboard.listLegions().legions).toEqual([]);
  });

  it("applies Commander settings without changing worker activity across monitor and dashboard reads", async () => {
    const home = makeTempDir();
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);
    const child = new FakeChildProcess();
    const runner = new TaskRunner({
      marshaiHome: home, configPath,
      spawnFn: () => child as unknown as ChildProcess,
    });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "Monitoring", cwd: home });
    const dashboard = new MarshaiDashboardService({
      marshaiHome: home, mode: "http", runtimeInfoFn: () => { throw new Error("unused"); },
    });
    const server = new McpServer({ name: "legion", version: "1" });
    registerLegionTools(server, engine);
    const client = new Client({ name: "commander", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = (args: Record<string, unknown>) => client.callTool({
      name: "marshai_mission",
      arguments: { action: "configure_member", legion_id: legionId, name: "builder", ...args },
    });
    const minute = 60_000;
    const now = Date.parse("2026-01-01T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now });
    try {
      expect((await call({ action: "add", brief: "Build", silent_threshold_ms: -1 })).isError).toBe(true);
      expect(engine.getStatus(legionId).members).toHaveLength(1);
      const added = await call({
        action: "add", brief: "Build", wait_ms: 0,
        silent_threshold_ms: 30 * minute, status_note: "  Building  ",
      });
      expect(added.isError).not.toBe(true);
      const member = engine.getStatus(legionId).members[1]!;
      expect(member).toMatchObject({
        status: "working", silentThresholdMs: 30 * minute, statusNote: "Building",
      });
      for (const args of [
        {}, { silent_threshold_ms: -1 }, { silent_threshold_ms: 0 }, { silent_threshold_ms: 0.5 },
        { silent_threshold_ms: Number.MAX_SAFE_INTEGER + 1 }, { status_note: " " },
        { status_note: "x".repeat(241) }, { name: "coordinator", status_note: "busy" },
        { name: "missing", status_note: "busy" }, { name: "", status_note: "busy" },
      ]) {
        expect((await call(args)).isError).toBe(true);
      }
      expect(engine.getStatus(legionId).members[1]).toEqual(member);
      const task = getTaskPaths(member.currentTaskId!, home);
      const logTime = new Date(now + 19 * minute);
      fs.writeFileSync(task.logPath, "progress");
      fs.utimesSync(task.logPath, logTime, logTime);
      vi.setSystemTime(now + 20 * minute);
      expect((await call({ silent_threshold_ms: 2 * minute })).isError).not.toBe(true);
      expect(engine.getStatus(legionId).stalls).toEqual([]);
      expect(engine.checkStall(legionId).stalls).toEqual([]);
      expect(engine.buildOverview(legionId).stalls).toEqual([]);
      expect(dashboard.getLegionOverview(legionId).stalls).toEqual([]);
      engine.startStallMonitor(legionId, { intervalMs: 1000 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(engine.readBoard({ legionId, author: "monitor" }).messages).toEqual([]);
      vi.setSystemTime(now + 21 * minute);
      expect((await call({ status_note: "Testing" })).isError).not.toBe(true);
      expect(engine.getStatus(legionId).members[1]).toEqual({
        ...member, silentThresholdMs: 2 * minute, statusNote: "Testing",
      });
      expect(engine.checkStall(legionId).stalls).toMatchObject([{ kind: "silent_working", ageMs: 2 * minute }]);
      expect(dashboard.getLegionOverview(legionId).stalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(engine.readBoard({ legionId, author: "monitor" }).messages).toHaveLength(1);
      expect((await call({ silent_threshold_ms: 30 * minute })).isError).not.toBe(true);
      expect(engine.getStatus(legionId).stalls).toEqual([]);
      const resumed = new Date(now + 22 * minute);
      vi.setSystemTime(resumed);
      fs.appendFileSync(task.logPath, "more progress");
      fs.utimesSync(task.logPath, resumed, resumed);
      await vi.advanceTimersByTimeAsync(1000);
      expect(engine.readBoard({ legionId, author: "monitor" }).messages).toHaveLength(1);
      expect((await call({ silent_threshold_ms: null, status_note: null })).isError).not.toBe(true);
      const cleared = engine.getStatus(legionId).members[1]!;
      expect(cleared.silentThresholdMs).toBeUndefined();
      expect(cleared.statusNote).toBeUndefined();
      vi.setSystemTime(now + 32 * minute);
      expect(engine.getStatus(legionId).stalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(engine.readBoard({ legionId, author: "monitor" }).messages).toHaveLength(2);
      const workerContext = vi.spyOn(runner, "getSessionContext").mockReturnValue({
        role: "executor", depth: 1, maxDepth: 2, taskId: member.currentTaskId!,
      });
      expect((await call({ status_note: "Spoof" })).isError).toBe(true);
      workerContext.mockRestore();
      expect(engine.getStatus(legionId).members[1]).toEqual(cleared);
    } finally {
      engine.dispose();
      vi.useRealTimers();
      child.kill();
      await engine.flushBackgroundWatchers();
      await client.close();
      await server.close();
    }
  });

  it("monitors the current log while a long add wait is pending, ignoring runner timer ticks", async () => {
    const home = makeTempDir();
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);
    const child = new FakeChildProcess();
    const runner = new TaskRunner({
      marshaiHome: home, configPath, spawnFn: () => child as unknown as ChildProcess,
    });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const now = Date.parse("2026-01-01T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now });
    const { legion: { legionId } } = engine.createLegion({
      title: "Foreground", cwd: home, autoMonitor: true, monitorIntervalMs: 1000,
    });
    const started = new Promise<void>((resolve) => child.stdin.once("finish", resolve));
    const target = { legionId, name: "builder" };
    const adding = engine.addWorker({ ...target, brief: "Build", waitMs: 900_000 });
    try {
      await started;
      await engine.configureMember({ ...target, statusNote: "Testing" });
      const task = listTasks(1, home)[0]!;
      const logTime = new Date(now + 11 * 60_000);
      fs.writeFileSync(task.logPath, "progress");
      fs.utimesSync(task.logPath, logTime, logTime);
      vi.setSystemTime(logTime);
      await vi.advanceTimersByTimeAsync(1000);
      expect(engine.readBoard({ legionId, author: "monitor" }).messages).toEqual([]);
      expect(engine.getStatus(legionId).members[1]?.currentTaskId).toBe(task.taskId);

      await engine.configureMember({ ...target, silentThresholdMs: 120_000 });
      vi.setSystemTime(now + 13 * 60_000);
      await vi.advanceTimersByTimeAsync(5000);
      expect(engine.checkStall(legionId).stalls).toMatchObject([{ kind: "silent_working", ageMs: 125_000 }]);
      expect(engine.readBoard({ legionId, author: "monitor" }).messages).toHaveLength(1);
      child.stdout.end('{"thread_id":"session"}\n');
      child.stderr.end();
      fs.writeFileSync(task.outputPath, JSON.stringify({
        status: "completed", summary: "Done", changed_files: [], commands_run: [], blockers: [], next_steps: [],
      }));
      child.exitCode = 0;
      child.emit("close", 0);
      const { added } = await adding;
      expect(added[0]).toMatchObject({
        status: "waiting", taskIds: [task.taskId], statusNote: "Testing", silentThresholdMs: 120_000,
      });
      expect(added[0]?.currentTaskId).toBeUndefined();
      expect(engine.readBoard({ legionId, author: "builder" }).messages).toHaveLength(1);
    } finally {
      engine.dispose();
      if (child.exitCode === null) child.kill();
      await adding;
      vi.useRealTimers();
    }
  });

  it("preserves partial edits during dispatch and lets a waiting worker be configured without waking it", async () => {
    const home = makeTempDir();
    saveConfig(getDefaultConfig(), path.join(home, "config.json"));
    const runner = new TaskRunner({ marshaiHome: home });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const { legion: { legionId } } = engine.createLegion({ title: "Race", cwd: home });
    const target = { legionId, name: "builder" };
    const run = vi.spyOn(runner, "run").mockImplementationOnce(async () => {
      await engine.configureMember({ ...target, silentThresholdMs: null, statusNote: "Testing" });
      const now = new Date().toISOString();
      return {
        taskId: "tsk_build", kind: "run", executor: "codex", adapter: "codex", cwd: home,
        createdAt: now, updatedAt: now, status: "completed", sessionId: "session",
        ...getTaskPaths("tsk_build", home),
      };
    });
    const { added } = await engine.addWorker({
      ...target, brief: "Build", silentThresholdMs: 120_000, statusNote: "Building",
    });
    expect(added[0]).toMatchObject({ status: "waiting", statusNote: "Testing" });
    expect(added[0]?.silentThresholdMs).toBeUndefined();
    const before = engine.readBoard({ legionId }).latestSeq;
    await engine.configureMember({ ...target, silentThresholdMs: 1_800_000 });
    expect(engine.buildOverview(legionId).members[1]).toEqual({
      ...added[0], silentThresholdMs: 1_800_000,
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(engine.readBoard({ legionId }).latestSeq).toBe(before);
    engine.finishLegion(legionId);
    await expect(engine.configureMember({ ...target, statusNote: "Next" })).rejects.toThrow(/active legion/);
  });

  it("rejects path traversal and symlink escapes in legion store", () => {
    const home = makeTempDir("marshai-legion-sec-");
    expect(() => assertSafeLegionId("../escape")).toThrow();
    expect(() => assertSafeLegionId("a/b")).toThrow();
    expect(() => assertSafeLegionId("..")).toThrow();

    const legionsRoot = path.join(home, "legions");
    fs.mkdirSync(legionsRoot, { recursive: true });
    const outside = makeTempDir("marshai-outside-");
    fs.symlinkSync(outside, path.join(legionsRoot, "lgn_sym"));

    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);
    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    expect(() => engine.getStatus("lgn_sym")).toThrow(/symlink/i);
    expect(getLegionPaths("lgn_ok", home).legionDir).toContain(path.join("legions", "lgn_ok"));

    // Symlinked legions root itself must be rejected
    const homeSymRoot = makeTempDir("marshai-legion-root-sym-");
    fs.symlinkSync(outside, path.join(homeSymRoot, "legions"));
    const runner2 = new TaskRunner({ marshaiHome: homeSymRoot, configPath });
    const engine2 = new LegionEngine({ marshaiHome: homeSymRoot, configPath, runner: runner2 });
    expect(() => engine2.getStatus("lgn_any")).toThrow(/symlink/i);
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
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });

    const { legion } = engine.createLegion({
      title: "Demo Legion",
      goal: "Ship Legion",
      cwd: repo,
    });
    expect(engine.listLegions()).toHaveLength(1);
    expect(engine.setTitle(legion.legionId, "Renamed Legion").title).toBe("Renamed Legion");
    expect((await engine.listModels()).default_executor).toBe("codex");

    // Sharded add (2 workers)
    const addRes = await engine.addWorker({
      legionId: legion.legionId,
      name: "coder",
      brief: "Implement core module",
      tasks: ["part A", "part B"],
      channels: ["backend"],
      waitMs: 5000,
    });
    expect(addRes.added.map((m) => m.name)).toEqual(["coder-1", "coder-2"]);
    await engine.flushBackgroundWatchers();

    const firstSession = engine.getStatus(legion.legionId).members.find((m) => m.name === "coder-1")?.sessionId;
    expect(firstSession).toBeTruthy();

    // Switch model preserves sessionId on same-executor switch
    const switched = await engine.switchModel({
      legionId: legion.legionId,
      name: "coder-1",
      model: "gpt-custom",
      effort: "xhigh",
    });
    expect(switched.member.model).toBe("gpt-custom");
    expect(switched.member.effort).toBe("xhigh");
    expect(switched.member.sessionId).toBe(firstSession);
    expect(switched.woken).toEqual([]);

    // Reject @#main
    await expect(
      engine.postMessage({ legionId: legion.legionId, author: "coordinator", text: "@#main hello" })
    ).rejects.toThrow(/@#main/);

    // Post @coder-1 triggers warm resume with switched model
    const postRes = await engine.postMessage({
      legionId: legion.legionId,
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
      legionId: legion.legionId,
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
      legionId: legion.legionId,
      action: "create",
      name: "ui",
      member: "reviewer",
    });
    expect(ch.channel?.name).toBe("ui");
    engine.manageChannel({ legionId: legion.legionId, action: "unsubscribe", name: "ui", member: "reviewer" });
    engine.manageChannel({ legionId: legion.legionId, action: "archive", name: "ui" });

    // Plan & overview
    engine.updatePlan({
      legionId: legion.legionId,
      goal: "Ship Legion",
      steps: [
        { title: "Build engine", status: "done", owner: "coder-1" },
        { title: "Review", status: "in_progress", owner: "reviewer" },
      ],
    });
    const overview = engine.buildOverview(legion.legionId);
    expect(overview.progressPct).toBe(50);
    expect(overview.recentScreenshots).toEqual([{ path: "/tmp/snap.png", caption: "UI ready" }]);

    // waitBoard immediate hit
    const waitRes = await engine.waitBoard({
      legionId: legion.legionId,
      sinceSeq: 0,
      timeoutMs: 200,
    });
    expect(waitRes.timedOut).toBe(false);
    expect(waitRes.messages.length).toBeGreaterThan(0);

    // Finish
    const finished = engine.finishLegion(legion.legionId, "All slices complete");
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
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    const { legion } = engine.createLegion({ title: "WT Legion", cwd: repo });

    const added = await engine.addWorker({
      legionId: legion.legionId,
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
      engine.killMember({ legionId: legion.legionId, name: "wt-worker" })
    ).rejects.toThrow(/uncommitted changes/);

    const forced = await engine.killMember({
      legionId: legion.legionId,
      name: "wt-worker",
      force: true,
    });
    expect(forced.member.status).toBe("killed");
    expect(forced.worktreeCleaned).toBe(true);
    expect(forced.member.worktreePath).toBeNull();
    expect(fs.existsSync(wtPath!)).toBe(false);
  });

  it("hardens concurrent completions, cross-adapter handoff, primary channel routing, branch worktrees, event-driven wait & stall monitor", async () => {
    const home = makeTempDir("marshai-home-hardened-");
    const repo = makeTempDir("marshai-repo-hardened-");
    initGitRepo(repo);
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const capturedPrompts: string[] = [];
    const capturedEnvs: NodeJS.ProcessEnv[] = [];
    const pendingChildren: Array<{ child: FakeChildProcess; outPath: string; idx: number; isClaude: boolean }> = [];
    let callSeq = 0;

    const fakeSpawn: SpawnFn = (cmd, args, opts) => {
      callSeq += 1;
      const myIdx = callSeq;
      capturedEnvs.push({ ...(opts?.env ?? {}) });
      const child = new FakeChildProcess();
      const outIdx = args.indexOf("-o");
      const outPath = outIdx >= 0 ? args[outIdx + 1] ?? "" : "";
      const isClaude = String(cmd).includes("claude");
      let prompt = "";
      child.stdin.on("data", (d) => {
        prompt += d.toString("utf8");
      });
      child.stdin.on("end", () => {
        capturedPrompts.push(prompt);
        if (prompt.includes("HOLD_OPEN") && !prompt.includes("Cross-adapter handoff")) {
          pendingChildren.push({ child, outPath, idx: myIdx, isClaude });
          return;
        }
        if (isClaude) {
          child.stdout.write(
            JSON.stringify({
              session_id: `cl_ses_${myIdx}`,
              structured_output: {
                status: "completed",
                summary: `Claude handoff completed`,
                changed_files: ["src/a.ts"],
                commands_run: [],
                blockers: [],
                next_steps: [],
              },
            }) + "\n"
          );
        } else {
          child.stdout.write(`${JSON.stringify({ thread_id: `cx_ses_${myIdx}` })}\n`);
          if (outPath) {
            // Write a long non-structured raw output when requested to test full-output link preservation
            if (prompt.includes("LONG_RAW")) {
              fs.writeFileSync(outPath, "L".repeat(2200), "utf8");
            } else {
              fs.writeFileSync(
                outPath,
                JSON.stringify({
                  status: "completed",
                  summary: `Done worker #${myIdx}`,
                  changed_files: [`file_${myIdx}.ts`],
                  commands_run: [],
                  blockers: [],
                  next_steps: [],
                }),
                "utf8"
              );
            }
          }
        }
        child.stdout.end();
        child.stderr.end();
        child.exitCode = 0;
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });

    try {
      const { legion } = engine.createLegion({
        title: "Hardened Legion",
        goal: "Verify all 7 hardening invariants",
        cwd: repo,
      });

      // 1. Concurrent 4-worker batch with HOLD_OPEN + custom channel "audit"
      const batch = await engine.addWorker({
        legionId: legion.legionId,
        name: "auditor",
        brief: "HOLD_OPEN inspect module",
        tasks: ["m1", "m2", "m3", "m4"],
        channels: ["audit"],
        waitMs: 0,
      });
      expect(batch.added).toHaveLength(4);
      // Verify env vars MARSHAI_LEGION_ID & MARSHAI_MEMBER_NAME were injected
      expect(capturedEnvs[0]?.MARSHAI_LEGION_ID).toBe(legion.legionId);
      expect(capturedEnvs.map((e) => e.MARSHAI_MEMBER_NAME).sort()).toEqual([
        "auditor-1",
        "auditor-2",
        "auditor-3",
        "auditor-4",
      ]);

      // Wait for all 4 fake stdin streams to finish receiving prompts
      const waitUntil = Date.now() + 2000;
      while (pendingChildren.length < 4 && Date.now() < waitUntil) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(pendingChildren).toHaveLength(4);

      // Reject switchModel while working!
      await expect(
        engine.switchModel({
          legionId: legion.legionId,
          name: "auditor-1",
          executor: "claude",
        })
      ).rejects.toThrow(/actively working/i);

      // Complete all 4 workers simultaneously to stress-test per-legion lock (no lost updates!)
      for (const item of pendingChildren.splice(0)) {
        item.child.stdout.write(`${JSON.stringify({ thread_id: `cx_race_${item.idx}` })}\n`);
        if (item.outPath) {
          fs.writeFileSync(
            item.outPath,
            JSON.stringify({
              status: "completed",
              summary: `Race-safe finish #${item.idx}`,
              changed_files: [`src/mod-${item.idx}.ts`],
              commands_run: [],
              blockers: [],
              next_steps: [],
            }),
            "utf8"
          );
        }
        item.child.stdout.end();
        item.child.stderr.end();
        item.child.exitCode = 0;
        item.child.emit("close", 0);
      }
      await engine.flushBackgroundWatchers();

      const statusAfterRace = engine.getStatus(legion.legionId);
      for (const name of ["auditor-1", "auditor-2", "auditor-3", "auditor-4"]) {
        const m = statusAfterRace.members.find((x) => x.name === name);
        expect(m?.status).toBe("waiting");
        expect(m?.sessionId).toMatch(/^cx_race_/);
        expect(m?.lastTaskId).toBeTruthy();
      }
      // Completion messages routed to worker's primary channel ("audit"), not hardcoded "main"
      const auditMsgs = engine.readBoard({ legionId: legion.legionId, channel: "audit" }).messages;
      expect(auditMsgs.filter((m) => m.kind === "completion")).toHaveLength(4);

      // 2. Cross-adapter switchModel (codex -> claude) prepares handoff & wakes with full prior context
      const promptCountBeforeSwitch = capturedPrompts.length;
      const crossSwitched = await engine.switchModel({
        legionId: legion.legionId,
        name: "auditor-1",
        executor: "claude",
        model: "claude-sonnet",
        wake: true,
        reason: "Codex quota exhausted, handing off to Claude",
      });
      expect(crossSwitched.woken).toEqual(["auditor-1"]);
      await engine.flushBackgroundWatchers();
      const handoffPrompt = capturedPrompts[promptCountBeforeSwitch] ?? "";
      expect(handoffPrompt).toContain("Cross-adapter handoff context for @auditor-1");
      expect(handoffPrompt).toContain("HOLD_OPEN inspect module");
      expect(handoffPrompt).toContain("src/mod-");

      // 3. Long raw output preserves up to 1500 chars + Full output path (no 600-char loss)
      const rawWorker = await engine.addWorker({
        legionId: legion.legionId,
        name: "writer",
        brief: "LONG_RAW produce long report",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      const writerPost = engine
        .readBoard({ legionId: legion.legionId, author: "writer" })
        .messages.find((m) => m.kind === "completion");
      expect(writerPost?.text.length).toBeGreaterThan(1400);
      expect(writerPost?.text).toContain("Full output:");
      expect(rawWorker.added[0]?.name).toBe("writer");

      // 4. workspace="branch" creates a dedicated named branch distinct from detached "share"
      const branchWorker = await engine.addWorker({
        legionId: legion.legionId,
        name: "brancher",
        brief: "Work on named branch",
        workspace: "branch",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      const branchWt = branchWorker.added[0]?.worktreePath;
      const branchName = branchWorker.added[0]?.worktreeBranch;
      expect(branchWt).toBeTruthy();
      expect(branchName).toMatch(/^marshai\/brancher-/);
      const actualBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: branchWt!,
        encoding: "utf8",
      }).trim();
      expect(actualBranch).toBe(branchName);
      // Clean kill automatically removes the managed worktree directory
      const killedBranch = await engine.killMember({
        legionId: legion.legionId,
        name: "brancher",
      });
      expect(killedBranch.worktreeCleaned).toBe(true);
      expect(fs.existsSync(branchWt!)).toBe(false);

      // 5. Event-driven waitBoard with onProgress heartbeats + mentionsOnly filter
      const baseline = engine.readBoard({ legionId: legion.legionId }).latestSeq;
      const progressEvents: number[] = [];
      const waitPromise = engine.waitBoard({
        legionId: legion.legionId,
        sinceSeq: baseline,
        mentionsOnly: true,
        timeoutMs: 3000,
        pollIntervalMs: 100,
        progressIntervalMs: 60,
        onProgress: (ev) => progressEvents.push(ev.progress),
      });
      setTimeout(() => {
        void engine.postMessage({
          legionId: legion.legionId,
          author: "coordinator",
          text: "No mention noise",
          wake: false,
        });
      }, 40);
      setTimeout(() => {
        void engine.postMessage({
          legionId: legion.legionId,
          author: "coordinator",
          text: "@writer targeted ping",
          wake: false,
        });
      }, 140);
      const waited = await waitPromise;
      expect(waited.timedOut).toBe(false);
      expect(waited.messages).toHaveLength(1);
      expect(waited.messages[0]?.text).toContain("@writer targeted ping");
      expect(progressEvents.length).toBeGreaterThanOrEqual(1);

      // 6. Active background stall monitor posts deduplicated [stall] alert
      const stallChecks = vi.spyOn(engine, "checkStall");
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      try {
        engine.startStallMonitor(legion.legionId, {
          intervalMs: 50,
          thresholds: {
            stuckWaitThresholdMs: 1,
            coordinatorIdleThresholdMs: 999_999_999,
            unansweredMentionThresholdMs: 999_999_999,
            workingSilentThresholdMs: 999_999_999,
          },
        });
        await vi.advanceTimersToNextTimerAsync();
        await vi.advanceTimersToNextTimerAsync();
        expect(stallChecks).toHaveBeenCalledTimes(2);
        engine.finishLegion(legion.legionId, "Done");
      } finally {
        stallChecks.mockRestore();
        vi.useRealTimers();
      }
      const stallMsgs = engine
        .readBoard({ legionId: legion.legionId, author: "monitor" })
        .messages.filter((m) => m.tags.includes("stall"));
      expect(stallMsgs.length).toBeGreaterThanOrEqual(1);
      // Verify deduplication: no duplicate stall alerts for the same stuck member
      const auditor1Alerts = stallMsgs.filter((m) => m.text.includes('"auditor-1"'));
      expect(auditor1Alerts).toHaveLength(1);
      // Monitor alerts must NOT trigger recursive no_coordinator_activity or unanswered_mention loops
      expect(stallMsgs.some((m) => m.text.includes("Coordinator has not responded"))).toBe(false);

      // 7. Regression guards: symlinked worktrees root rejection, invalid executor rejection, AbortSignal cleanup
      const symHome = makeTempDir("marshai-sym-wt-home-");
      const victimDir = makeTempDir("marshai-victim-");
      const victimChild = path.join(victimDir, "tsk_1");
      fs.mkdirSync(victimChild);
      fs.symlinkSync(victimDir, path.join(symHome, "worktrees"));
      expect(() => removeManagedWorktreeSafe(victimChild, repo, symHome)).toThrow(/symlink/i);
      expect(fs.existsSync(victimChild)).toBe(true);

      const { legion: l2 } = engine.createLegion({ title: "Switch Guard", cwd: repo });
      await engine.addWorker({
        legionId: l2.legionId,
        name: "claude-dev",
        executor: "claude",
        model: "claude-opus-4-6",
        effort: "max",
        brief: "Initial Claude task",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      await expect(
        engine.switchModel({ legionId: l2.legionId, name: "claude-dev", executor: "nonexistent" })
      ).rejects.toThrow(/Unknown executor/i);
      // Switching claude (effort="max") -> codex without specifying effort must adopt codex profile default (NOT leak effort="max")
      const switchedToCodex = await engine.switchModel({
        legionId: l2.legionId,
        name: "claude-dev",
        executor: "codex",
      });
      expect(switchedToCodex.member.effort).toBeUndefined();
      expect(switchedToCodex.member.model).toBeUndefined();

      // AbortSignal cancels waitBoard cleanly without hanging
      const ac = new AbortController();
      const abortWait = engine.waitBoard({
        legionId: l2.legionId,
        timeoutMs: 0,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 30);
      const aborted = await abortWait;
      expect(aborted.timedOut).toBe(true);

      // Concurrent async + sync locked legion ops in the same process must never self-deadlock
      const lockStart = Date.now();
      await Promise.all([
        engine.postMessage({
          legionId: l2.legionId,
          author: "coordinator",
          text: "lock concurrency check",
          wake: false,
        }),
        Promise.resolve().then(() => engine.setTitle(l2.legionId, "Switch Guard Verified")),
      ]);
      expect(Date.now() - lockStart).toBeLessThan(1500);
      expect(engine.getStatus(l2.legionId).legion.title).toBe("Switch Guard Verified");
    } finally {
      engine.dispose();
    }
  });
});
