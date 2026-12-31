import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCommanderIndex, updateCommanderIndex } from "../src/commanders.js";
import { LegionEngine } from "../src/legion/engine.js";
import { getLegionPaths, loadLegion, saveLegion, saveMembers } from "../src/legion/store.js";
import type { LegionRecord } from "../src/legion/types.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { createMarshaiServer } from "../src/server.js";
import { discardUnstartedTask, getTaskPaths, listTasks, loadTask, saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { startDashboardHttpServer } from "../src/ui/http-server.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import { createTempTracker, initRepo, removeTempDir, setupWorktreeRunner } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
const commander = { id: "session-a", host: "codex", label: "Desk", clientName: "client", pid: 123 };
const other = { id: "session-b", label: "Desk" };
const now = new Date().toISOString();
const task = (taskId: string, fields: Partial<TaskRecord> = {}): TaskRecord => ({
  taskId, kind: "run", executor: "codex", adapter: "codex", status: "completed",
  createdAt: now, updatedAt: now, cwd: "/repo", logPath: "output.log", outputPath: "last-message.txt",
  ...fields,
});
const legion = (legionId: string, fields: Partial<LegionRecord> = {}): LegionRecord => ({
  legionId, title: legionId, status: "active", cwd: "/repo", channels: [], maxAutoWakeHops: 1,
  createdAt: now, updatedAt: now, ...fields,
});
function fixture() {
  const home = makeTempDir();
  const service = new MarshaiDashboardService({
    mode: "http", marshaiHome: home, runtimeInfoFn: inspectServerRuntime, getCommander: () => commander,
  });
  const file = path.join(home, "commanders", "index.json");
  const index = () => JSON.parse(fs.readFileSync(file, "utf8"));
  return { home, service, file, index };
}
afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

describe("Commander index", () => {
  it("repairs missing, corrupt and stale entries without changing legacy or attributed metadata", () => {
    const { home, service, file, index } = fixture();
    saveTask(task("old"), home);
    saveLegion(legion("old"), home);
    saveTask(task("own", { commander }), home);
    saveTask(task("member", { commander, legionId: "team" }), home);
    saveLegion(legion("team", { commander }), home);
    const original = [getTaskPaths("old", home).metaPath, getLegionPaths("old", home).metaPath]
      .map(file => [file, fs.readFileSync(file, "utf8")]);
    expect(index().commanders).toContainEqual(expect.objectContaining({
      commander, legionIds: ["team"], standaloneTaskIds: ["own"],
    }));
    for (const corrupt of [undefined, "{", JSON.stringify({ ...index(), commanders: [] })]) {
      if (corrupt === undefined) fs.unlinkSync(file);
      else fs.writeFileSync(file, corrupt);
      expect(service.listCommanders().commanders).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: null, label: "Legacy / Unassigned", standalone_task_ids: ["old"], mission_ids: ["old"] }),
        expect.objectContaining({ id: commander.id, standalone_task_ids: ["own"], mission_ids: ["team"] }),
      ]));
      expect(index().commanders).toHaveLength(2);
    }
    for (const [file, text] of original) expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(loadTask("old", home)).not.toHaveProperty("commander");
    expect(loadLegion("old", home)).not.toHaveProperty("commander");
    saveTask(task("own", { commander: other }), home);
    expect(index().commanders).toContainEqual(expect.objectContaining({ commander: other, standaloneTaskIds: ["own"] }));
    fs.writeFileSync(getTaskPaths("own", home).metaPath, JSON.stringify(task("own", { commander })));
    fs.unlinkSync(getLegionPaths("team", home).metaPath);
    const changed = service.listCommanders();
    expect(changed.commanders.find(g => g.id === commander.id)).toMatchObject({ missions: 0, standalone_task_ids: ["own"] });
    expect(changed.commanders.some(g => g.id === other.id)).toBe(false);
    fs.rmSync(getTaskPaths("own", home).taskDir, { recursive: true });
    expect(service.listCommanders().commanders.map(c => c.id)).toEqual([null]);
  });

  it("drops rolled-back startup records immediately and repairs a missed cache write", () => {
    const { home, file, index, service } = fixture();
    const run = task("startup", { commander });
    saveTask(run, home);
    discardUnstartedTask(getTaskPaths(run.taskId, home));
    expect(index().commanders).toEqual([]);
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((src, dest) => {
      if (dest === file) throw new Error("cache unavailable");
      rename(src, dest);
    });
    saveTask(run, home);
    spy.mockRestore();
    expect(loadTask(run.taskId, home)?.commander).toEqual(commander);
    expect(index().commanders).toEqual([]);
    expect(service.listCommanders().commanders[0].standalone_task_ids).toEqual(["startup"]);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["index.json"]);
  });

  it("does not reopen historical task metadata for warm rollups beyond the list limit", () => {
    const { home, service } = fixture();
    for (let i = 0; i < 1001; i++) {
      const record = task("id-" + i, {
        commander, status: i % 2 ? "completed" : "failed", rawLastMessage: "Finished reviewing the change.",
      });
      const paths = getTaskPaths(record.taskId, home);
      fs.mkdirSync(paths.taskDir, { recursive: true });
      fs.writeFileSync(paths.metaPath, JSON.stringify(record));
    }
    expect(service.listCommanders().commanders[0].standalone_tasks).toBe(1001);
    const read = vi.spyOn(fs, "readFileSync");
    expect(service.listCommanders().commanders[0]).toMatchObject({ standalone_tasks: 1001, waiting_for_human_count: 0 });
    expect(read.mock.calls.some(([file]) => String(file).endsWith("meta.json"))).toBe(false);
    read.mockRestore();
    fs.writeFileSync(getTaskPaths("id-0", home).logPath, "Please confirm");
    expect(service.listCommanders().commanders[0].waiting_for_human_count).toBe(1);
    saveTask(task("id-1", { commander, rawLastMessage: "Please confirm" }), home);
    expect(service.listCommanders().commanders[0].waiting_for_human_count).toBe(2);
  });

  it.each(["root", "index.json", ".lock"])("refuses a redirected %s without losing source writes", target => {
    const { home, service, file } = fixture();
    const outside = makeTempDir();
    const sentinel = path.join(outside, "sentinel");
    fs.writeFileSync(sentinel, "unchanged");
    const root = path.dirname(file);
    if (target === "root") fs.symlinkSync(outside, root);
    else {
      fs.mkdirSync(root);
      fs.symlinkSync(sentinel, path.join(root, target));
    }
    saveLegion(legion("safe", { commander }), home);
    saveTask(task("safe", { commander }), home);
    expect(loadTask("safe", home)?.commander).toEqual(commander);
    expect(loadLegion("safe", home)?.commander).toEqual(commander);
    expect(() => service.listCommanders()).toThrow(/unsafe/);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("unchanged");
    expect(fs.readdirSync(outside)).toEqual(["sentinel"]);
    fs.unlinkSync(target === "root" ? root : path.join(root, target));
    expect(service.listCommanders().commanders[0]).toMatchObject({ missions: 1, standalone_tasks: 1 });
  });

  it("rejects invalid attribution and traversal and ignores unsafe IDs in a tampered cache", () => {
    const { home, service, index, file } = fixture();
    expect(() => saveTask(task("a", { legionId: "../bad" }), home)).toThrow();
    expect(() => saveTask(task("a", { commander: { id: "../bad" } }), home)).toThrow();
    expect(() => saveLegion(legion("team", { commander: { id: "id", pid: -1 } }), home)).toThrow();
    saveTask(task("ok", { commander }), home);
    const cache = index();
    cache.commanders[0].standaloneTaskIds.push("../escape");
    fs.writeFileSync(file, JSON.stringify(cache));
    expect(service.listCommanders().commanders[0].standalone_task_ids).toEqual(["ok"]);
    fs.writeFileSync(getTaskPaths("ok", home).metaPath, JSON.stringify(task("ok", { legionId: "../bad" })));
    expect(() => loadTask("ok", home)).toThrow(/corrupt/);
    expect(service.listCommanders().commanders).toEqual([]);
  });

  it("cannot delete a successor that acquires the lock while a stale owner is being removed", () => {
    const { service, file } = fixture();
    const lock = path.join(path.dirname(file), ".lock");
    const old = path.join(lock, "99999999-a");
    const successor = path.join(lock, process.pid + "-b");
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(old, "");
    fs.utimesSync(lock, 1, 1);
    const remove = fs.rmSync;
    let interleaved = false;
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (target === old && !interleaved) {
        interleaved = true;
        fs.unlinkSync(old);
        fs.rmdirSync(lock);
        fs.mkdirSync(lock);
        fs.writeFileSync(successor, "");
      }
      remove(target, options);
    });
    vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    expect(() => service.listCommanders()).toThrow(/busy/);
    expect(interleaved).toBe(true);
    expect(fs.readdirSync(lock)).toEqual([path.basename(successor)]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("serializes cross-process updates and recovers an abandoned lock", async () => {
    const { home, index, file } = fixture();
    fs.mkdirSync(path.dirname(file));
    const lock = path.join(path.dirname(file), ".lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "99999999-a"), "");
    fs.utimesSync(lock, 1, 1);
    const code = `import { saveTask } from './src/store.ts';
      for (let i = 0; i < 6; i++) saveTask({ ...${JSON.stringify(task("task", { commander }))},
        taskId: process.argv[1] + i }, process.argv[2]);`;
    await Promise.all(["a", "b", "c"].map(prefix => promisify(execFile)(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", code, prefix, home])));
    expect(new Set(index().commanders[0].standaloneTaskIds).size).toBe(18);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("does not resurrect a deleted home directory during best-effort index updates", () => {
    const { home } = fixture();
    saveTask(task("doomed", { commander }), home);
    fs.rmSync(home, { recursive: true, force: true });
    expect(fs.existsSync(home)).toBe(false);
    expect(() => updateCommanderIndex(home, "tasks", "doomed", loadTask)).not.toThrow();
    expect(fs.existsSync(home)).toBe(false);
  });

  it("returns an empty index cleanly when home vanishes right before or during lock acquisition", () => {
    const { home, service } = fixture();
    const commandersRoot = path.join(home, "commanders");
    const realMkdirSync = fs.mkdirSync;
    let vanishedOnRoot = false;
    const mkdirSpy = vi.spyOn(fs, "mkdirSync").mockImplementation((target, options) => {
      if (target === commandersRoot && !vanishedOnRoot) {
        vanishedOnRoot = true;
        fs.rmSync(home, { recursive: true, force: true });
      }
      return realMkdirSync(target, options as fs.MakeDirectoryOptions);
    });
    try {
      expect(service.listCommanders().commanders).toEqual([]);
      expect(vanishedOnRoot).toBe(true);
      expect(fs.existsSync(home)).toBe(false);
    } finally {
      mkdirSpy.mockRestore();
    }

    const secondHome = makeTempDir("marshai-vanish-pending-");
    const secondRoot = path.join(secondHome, "commanders");
    let vanishedOnPending = false;
    const pendingSpy = vi.spyOn(fs, "mkdirSync").mockImplementation((target, options) => {
      if (typeof target === "string" && path.dirname(target) === secondRoot && !vanishedOnPending) {
        vanishedOnPending = true;
        fs.rmSync(secondHome, { recursive: true, force: true });
      }
      return realMkdirSync(target, options as fs.MakeDirectoryOptions);
    });
    try {
      expect(loadCommanderIndex(secondHome, { tasks: loadTask, legions: loadLegion })).toEqual({
        version: 1,
        commanders: [],
        stamps: {},
      });
      expect(vanishedOnPending).toBe(true);
      expect(fs.existsSync(secondHome)).toBe(false);
    } finally {
      pendingSpy.mockRestore();
    }
  });

  it("removes temp homes cleanly across concurrent commanders/ writes and exiting detached supervisors", async () => {
    const raceDir = makeTempDir("marshai-rm-race-");
    const commandersDir = path.join(raceDir, "commanders");
    fs.mkdirSync(commandersDir, { recursive: true });
    const realRmSync = fs.rmSync;
    let injected = 0;
    const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (target === raceDir && injected < 2) {
        injected += 1;
        const tmpLock = path.join(commandersDir, `.race-${injected}.tmp`);
        fs.mkdirSync(tmpLock, { recursive: true });
        fs.writeFileSync(path.join(tmpLock, "token"), "");
        throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${commandersDir}'`), {
          code: "ENOTEMPTY",
        });
      }
      return realRmSync(target, options);
    });
    try {
      expect(() => removeTempDir(raceDir)).not.toThrow();
      expect(injected).toBe(2);
      expect(fs.existsSync(raceDir)).toBe(false);
    } finally {
      rmSpy.mockRestore();
    }

    const supervisorHome = makeTempDir("marshai-supervisor-race-");
    const sentinelDir = makeTempDir("marshai-supervisor-sentinel-");
    const readyFile = path.join(sentinelDir, "ready");
    const sentinelFile = path.join(sentinelDir, "exited");
    const commanders = path.join(supervisorHome, "commanders");
    fs.mkdirSync(commanders, { recursive: true });
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"), path = require("node:path");
         const [dir, ready, sentinel] = process.argv.slice(1);
         fs.writeFileSync(ready, "ready");
         setTimeout(() => {
           try {
             if (fs.existsSync(dir)) {
               const sub = path.join(dir, ".late-" + process.pid + ".tmp");
               fs.mkdirSync(sub, { recursive: true });
               fs.writeFileSync(path.join(sub, "tok"), "x");
             }
             fs.writeFileSync(sentinel, "done");
           } catch {}
         }, 80);`,
        commanders,
        readyFile,
        sentinelFile,
      ],
      { detached: true, stdio: "ignore" }
    );
    child.unref();
    try {
      const taskPaths = getTaskPaths("tsk_detached_done", supervisorHome);
      fs.mkdirSync(taskPaths.taskDir, { recursive: true });
      fs.writeFileSync(
        taskPaths.metaPath,
        JSON.stringify(task("tsk_detached_done", { detached: true, ownerPid: child.pid, status: "completed" })),
        "utf8"
      );
      await vi.waitFor(() => expect(fs.existsSync(readyFile)).toBe(true), { timeout: 5000 });
      removeTempDir(supervisorHome);
      expect(fs.existsSync(sentinelFile)).toBe(true);
      expect(fs.existsSync(supervisorHome)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already-exited child.
        }
      }
    }
  }, 15_000);
});

describe("Dashboard Commander attribution", () => {
  it("reports live alerts, active counts and membership over HTTP with no guessed current session", async () => {
    const { home, service } = fixture();
    saveLegion(legion("mission", { commander }), home);
    saveLegion(legion("game", { kind: "wargame", commander, status: "finished" }), home);
    saveLegion(legion("remote", { commander: other }), home);
    const worker = { role: "worker", workspaceMode: "inherit", cwd: home, taskIds: [], createdAt: now, updatedAt: now } as const;
    saveMembers("mission", [
      { ...worker, taskIds: [], name: "help", status: "waiting_for_human" },
      { ...worker, taskIds: [], name: "silent", status: "working", updatedAt: "2020-01-01T00:00:00Z" },
    ], home);
    saveTask(task("member", { commander, legionId: "mission", status: "running" }), home);
    saveTask(task("solo", { commander, status: "running" }), home);
    saveTask(task("block", { commander, rawLastMessage: "Please confirm" }), home);
    expect(service.listTasks().tasks.find(t => t.task_id === "member")).toMatchObject({
      legion_id: "mission", commander: { id: commander.id, is_current: true, client_name: "client" },
    });
    expect(service.listLegions().legions.find(l => l.legion_id === "remote")?.commander?.is_current).toBe(false);
    const snapshot = service.getBootstrapPayload();
    expect(snapshot.current_commander_id).toBe(commander.id);
    expect(snapshot.snapshot.current_commander_id).toBe(commander.id);
    expect(service.listCommanders().commanders.find(c => c.is_current)).toMatchObject({
      missions: 1, wargames: 1, active_missions: 1, active_wargames: 0, standalone_tasks: 2,
      active_standalone_tasks: 1, waiting_for_human_count: 2, stalls_count: 1,
    });
    saveMembers("mission", [], home);
    const server = await startDashboardHttpServer({ port: 0, service: new MarshaiDashboardService({
      mode: "http", marshaiHome: home, runtimeInfoFn: inspectServerRuntime,
    }) });
    try {
      const response = await fetch(server.url + "/api/commanders");
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).not.toHaveProperty("current_commander_id");
      expect(data.commanders).toContainEqual(expect.objectContaining({
        id: commander.id, is_current: false, waiting_for_human_count: 1, stalls_count: 0,
      }));
    } finally {
      await server.close();
    }
  });

  it("keeps same-host MCP connections distinct and attributes real task and Legion dispatches", async () => {
    const { home, repo, runner } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const connect = async () => {
      const server = createMarshaiServer({ marshaiHome: home, runner });
      const client = new Client({ name: "test-client", version: "1" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      return { client, server };
    };
    const first = await connect();
    const second = await connect();
    try {
      const call = async (name: string, args = {}, client = first.client) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return result.structuredContent ?? JSON.parse((result.content[0] as { text: string }).text);
      };
      await call("marshai_mission", { action: "create", title: "Team", cwd: repo });
      const { legions, current_commander_id: id } = await call("marshai_app_legions");
      expect(legions[0].commander).toMatchObject({ id, client_name: "test-client", is_current: true });
      const run = await call("marshai_run", { cwd: repo, prompt: "run", wait_ms: 5000 });
      expect(run).not.toHaveProperty("commander");
      await call("marshai_resume", { task_id: run.task_id, prompt: "continue", wait_ms: 5000 });
      await call("marshai_review", { cwd: repo, uncommitted: true, wait_ms: 5000 });
      await call("marshai_mission", {
        action: "add", legion_id: legions[0].legion_id, name: "worker", brief: "work", wait_ms: 5000,
      });
      const tasks = listTasks(10, home);
      expect(tasks.map(t => t.kind).sort()).toEqual(["resume", "review", "run", "run"]);
      expect(tasks.every(t => t.commander?.id === id)).toBe(true);
      expect(tasks.filter(t => t.legionId === legions[0].legion_id)).toHaveLength(1);
      const snapshot = await call("marshai_app_commanders", {}, second.client);
      expect(snapshot.current_commander_id).not.toBe(id);
      expect(snapshot.commanders).toMatchObject([{ id, is_current: false, missions: 1, standalone_tasks: 3 }]);
    } finally {
      await Promise.all([first.server.close(), second.server.close()]);
    }
  });

  it("attributes Wargame candidates without counting them as standalone tasks", async () => {
    const { home, repo, runner } = setupWorktreeRunner(makeTempDir);
    initRepo(repo);
    const engine = new LegionEngine({ runner, marshaiHome: home, getCommander: () => commander });
    try {
      const { legion } = await engine.createWargame({
        goal: "Compare changes", cwd: repo, candidates: [{ executor: "codex" }, { executor: "codex" }],
      });
      expect(loadLegion(legion.legionId, home)?.commander).toEqual(commander);
      const tasks = listTasks(10, home);
      expect(tasks).toHaveLength(2);
      for (const record of tasks) {
        expect(record).toMatchObject({ commander, legionId: legion.legionId });
        await runner.awaitCompletion(record.taskId);
      }
      await engine.flushBackgroundWatchers();
      const service = new MarshaiDashboardService({
        marshaiHome: home, mode: "http", runtimeInfoFn: inspectServerRuntime,
      });
      expect(service.listCommanders().commanders).toMatchObject([{ wargames: 1, standalone_tasks: 0 }]);
    } finally {
      engine.dispose();
    }
  });
});
