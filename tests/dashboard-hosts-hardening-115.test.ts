import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as parseModule from "../src/adapters/parse.js";
import { getDefaultConfig, isolationConfig, loadConfig } from "../src/config.js";
import {
  createDefaultHostRegistry,
  detectClientHost,
  normalizeHostId,
  resolveEditorScheme,
} from "../src/hosts/index.js";
import { TaskRunner } from "../src/runner.js";
import { inspectServerRuntime } from "../src/runtime.js";
import * as schemaModule from "../src/schema.js";
import { createMarshaiServer } from "../src/server.js";
import { runSetup } from "../src/setup.js";
import { listTaskInventory, listTasksDetailed, loadTask, saveTask } from "../src/store.js";
import type { SpawnFn, TaskRecord } from "../src/types.js";
import { MarshaiDashboardService, TaskStatusMismatchError } from "../src/ui/service.js";
import * as worktreeModule from "../src/worktree.js";
import { buildEditorDeepLink } from "../ui/src/utils.js";
import { createFakePackageRoot, makeExecutable } from "./setup-fixture.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-115-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 434343;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killedSignals: string[] = [];

  kill(sig: NodeJS.Signals = "SIGTERM"): boolean {
    this.killedSignals.push(sig);
    this.signalCode = sig;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", null);
    return true;
  }
}

function writeRawTaskRecord(home: string, record: TaskRecord): void {
  const taskDir = path.join(home, "tasks", record.taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, "meta.json"), `${JSON.stringify(record)}\n`, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Dashboard & Hosts hardening (#115)", () => {
  it("1. reports uncapped >500 status_counts and surfaces older running tasks while bounding display slice by limit", () => {
    const home = makeTempDir("marshai-115-500plus-");
    const repo = makeTempDir("marshai-115-repo-");
    const olderRunningId = "tsk_20260101T000001Z_oldrun";

    // Seed 1 older running task (created before 505 newer completed tasks)
    saveTask(
      {
        taskId: olderRunningId,
        kind: "run",
        executor: "claude",
        adapter: "claude",
        cwd: repo,
        status: "running",
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
        logPath: path.join(home, "tasks", olderRunningId, "output.log"),
        outputPath: path.join(home, "tasks", olderRunningId, "last-message.txt"),
        promptPreview: "Long-lived background migration",
      },
      home
    );

    // Seed 505 newer completed tasks directly so the fixture runs fast while preserving valid meta.json schema
    const baseEpoch = Date.parse("2026-02-01T00:00:00.000Z");
    for (let i = 0; i < 505; i += 1) {
      const id = `tsk_20260201_${String(i).padStart(4, "0")}`;
      const ts = new Date(baseEpoch + i * 1000).toISOString();
      writeRawTaskRecord(home, {
        taskId: id,
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: repo,
        status: "completed",
        createdAt: ts,
        updatedAt: ts,
        completedAt: ts,
        logPath: path.join(home, "tasks", id, "output.log"),
        outputPath: path.join(home, "tasks", id, "last-message.txt"),
      });
    }

    // Store inventory reports uncapped counts and running tasks in a single scan
    const inventory = listTaskInventory(home);
    expect(inventory.statusCounts).toEqual({
      all: 506,
      running: 1,
      completed: 505,
      failed: 0,
      cancelled: 0,
      timed_out: 0,
    });
    expect(inventory.runningTasks.map((t) => t.taskId)).toEqual([olderRunningId]);
    // Standard capped listTasksDetailed keeps backward-compatible slice semantics
    expect(listTasksDetailed(20, home).tasks).toHaveLength(20);

    const service = new MarshaiDashboardService({
      marshaiHome: home,
      mode: "http",
      runtimeInfoFn: inspectServerRuntime,
    });

    // Unfiltered dashboard view reports true uncapped totals, pins the older running task first, and bounds `tasks` by `limit`
    const allView = service.listTasks({ limit: 25 });
    expect(allView.status_counts).toEqual({
      all: 506,
      running: 1,
      completed: 505,
      failed: 0,
      cancelled: 0,
      timed_out: 0,
    });
    expect(allView.total_matching).toBe(506);
    expect(allView.tasks).toHaveLength(25);
    expect(allView.tasks[0]?.task_id).toBe(olderRunningId);
    expect(allView.tasks[0]?.status).toBe("running");
    expect(allView.tasks[1]?.task_id).toBe("tsk_20260201_0504");
    expect(allView.facets.executors).toEqual(["claude", "codex"]);

    // Filtering status="running" still discovers the older running task despite >500 newer completed tasks
    const runningView = service.listTasks({ status: "running", limit: 10 });
    expect(runningView.status_counts.all).toBe(506);
    expect(runningView.status_counts.running).toBe(1);
    expect(runningView.status_counts.completed).toBe(505);
    expect(runningView.total_matching).toBe(1);
    expect(runningView.tasks).toHaveLength(1);
    expect(runningView.tasks[0]?.task_id).toBe(olderRunningId);
  });

  it("2. passes explicit marshaiHome into loadConfig during getExecutors so absolute profileDir checks use service home", async () => {
    const serviceHome = fs.realpathSync.native(makeTempDir("marshai-115-svc-home-"));
    const otherEnvHome = fs.realpathSync.native(makeTempDir("marshai-115-other-env-"));
    const absProfileDir = path.join(serviceHome, "profiles", "iso-codex");
    const configPath = path.join(serviceHome, "config.json");

    const base = getDefaultConfig();
    const rawConfig = {
      ...base,
      executors: {
        codex: base.executors.codex!,
        "iso-codex": {
          adapter: "codex" as const,
          trustProfile: "isolated-app" as const,
          profileDir: absProfileDir,
          enabled: true,
          command: "codex",
          sandbox: "workspace-write" as const,
          useOutputSchema: true,
        },
      },
    };
    fs.writeFileSync(configPath, `${JSON.stringify(rawConfig, null, 2)}\n`, "utf8");

    const prevMarshaiHome = process.env.MARSHAI_HOME;
    process.env.MARSHAI_HOME = otherEnvHome;
    try {
      // Loading without explicit home would fail against process.env.MARSHAI_HOME
      expect(() => loadConfig(configPath)).toThrow(/profileDir must be a dedicated directory/);

      // Dashboard service resolves against its explicit marshaiHome instead of process.env.MARSHAI_HOME
      const service = new MarshaiDashboardService({
        marshaiHome: serviceHome,
        configPath,
        mode: "http",
        runtimeInfoFn: inspectServerRuntime,
      });
      const res = await service.getExecutors({ checkHealth: false });
      expect(res.executors.map((e) => e.name)).toEqual(["codex", "iso-codex"]);
      const loaded = loadConfig(configPath, serviceHome);
      expect(isolationConfig(loaded.executors["iso-codex"]!).profileDir).toBe(absProfileDir);

      // Conversely, a profileDir pointing under process.env.MARSHAI_HOME (outside serviceHome) must be rejected
      const escapedConfig = {
        ...rawConfig,
        executors: {
          ...rawConfig.executors,
          "iso-codex": {
            ...rawConfig.executors["iso-codex"],
            profileDir: path.join(otherEnvHome, "profiles", "iso-codex"),
          },
        },
      };
      fs.writeFileSync(configPath, `${JSON.stringify(escapedConfig, null, 2)}\n`, "utf8");
      await expect(service.getExecutors({ checkHealth: false })).rejects.toThrow(
        /profileDir must be a dedicated directory/
      );
    } finally {
      if (prevMarshaiHome === undefined) delete process.env.MARSHAI_HOME;
      else process.env.MARSHAI_HOME = prevMarshaiHome;
    }
  });

  it("3. normalizes VS Code, VS Code Insiders, and Open Code clientInfo names and variants via Endogent", async () => {
    const registry = createDefaultHostRegistry();

    // VS Code variants resolve to vscode + vscode:// scheme (never generic/copy)
    for (const name of ["VS Code", "vs code", "VS  Code", "VS-Code", "vs_code", "VS.Code", "VS Code CLI", "VS Code 1.99"]) {
      const desc = registry.describe({ clientInfo: { name }, env: {} });
      expect(desc.id, `clientInfo.name="${name}"`).toBe("vscode");
      expect(desc.editor_scheme, `clientInfo.name="${name}"`).toBe("vscode");
      expect(buildEditorDeepLink(desc.editor_scheme, "/workspace/src/app.ts", 10)).toBe(
        "vscode://file/workspace/src/app.ts:10"
      );
    }

    // VS Code Insiders variants resolve to vscode + vscode-insiders:// scheme
    for (const name of [
      "VS Code Insiders",
      "vs code insiders",
      "VS Code - Insiders",
      "vs_code_insiders",
      "Visual Studio Code - Insiders",
      "VS Code Insiders 1.99",
    ]) {
      const desc = registry.describe({ clientInfo: { name }, env: {} });
      expect(desc.id, `clientInfo.name="${name}"`).toBe("vscode");
      expect(desc.editor_scheme, `clientInfo.name="${name}"`).toBe("vscode-insiders");
      expect(buildEditorDeepLink(desc.editor_scheme, "/workspace/src/app.ts")).toBe(
        "vscode-insiders://file/workspace/src/app.ts"
      );
    }

    // Open Code variants resolve to opencode host
    for (const name of [
      "Open Code",
      "open code",
      "OPEN  CODE",
      "Open-Code",
      "open_code",
      "Open.Code",
      "Open Code CLI",
      "Open Code IDE",
      "Open Code Desktop",
      "Open Code v0.3",
    ]) {
      const desc = registry.describe({ clientInfo: { name }, env: {} });
      expect(desc.id, `clientInfo.name="${name}"`).toBe("opencode");
      expect(desc.editor_scheme, `clientInfo.name="${name}"`).toBe("copy");
    }

    // Direct helper checks and explicitHost variants
    expect(detectClientHost({ clientInfo: { name: "VS Code" } })).toBe("vscode");
    expect(detectClientHost({ clientInfo: { name: "VS Code Insiders" } })).toBe("vscode");
    expect(detectClientHost({ clientInfo: { name: "Open Code" } })).toBe("opencode");
    expect(normalizeHostId("VS Code")).toBe("vscode");
    expect(normalizeHostId("VS Code Insiders")).toBe("vscode");
    expect(normalizeHostId("Open Code")).toBe("opencode");
    expect(resolveEditorScheme(registry, { explicitHost: "VS Code Insiders" })).toBe("vscode-insiders");
    expect(resolveEditorScheme(registry, { explicitHost: "VS Code" })).toBe("vscode");

    // Endogent canonical precedence and lower fallback score prevent Codex/Cursor/Windsurf from misrouting to vscode
    expect(registry.resolve({ clientInfo: { name: "OpenAI Codex VS Code" }, env: {} }).id).toBe("codex");
    expect(registry.resolve({ clientInfo: { name: "Cursor VS Code" }, env: {} }).id).toBe("cursor");
    expect(registry.resolve({ clientInfo: { name: "Windsurf VS Code" }, env: {} }).id).toBe("windsurf");

    // VS Code Insiders terminal env (TERM_PROGRAM=vscode + TERM_PROGRAM_VERSION=...-insider) resolves vscode-insiders
    const insidersEnvDesc = registry.describe({
      env: { TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.99.0-insider" },
    });
    expect(insidersEnvDesc.id).toBe("vscode");
    expect(insidersEnvDesc.editor_scheme).toBe("vscode-insiders");
    expect(
      resolveEditorScheme(registry, {
        clientInfo: { name: "VS Code" },
        env: { TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.99.0-insider" },
      })
    ).toBe("vscode-insiders");
    expect(
      resolveEditorScheme(registry, {
        explicitHost: "vscode",
        env: { TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.99.0-insider" },
      })
    ).toBe("vscode");

    // End-to-end MCP initialize handshake with clientInfo.name="VS Code" surfaces vscode editor_scheme
    const home = makeTempDir("marshai-115-mcp-vscode-");
    const server = createMarshaiServer({ marshaiHome: home, env: {} });
    const client = new Client({ name: "VS Code", version: "1.99.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({ name: "marshai_dashboard", arguments: {} });
      expect((res.structuredContent as { editor_scheme?: string }).editor_scheme).toBe("vscode");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("4. delegates OpenCode fresh entry to Endogent while preserving existing config, legacy cleanup, and env merge", async () => {
    const base = makeTempDir("marshai-115-opencode-setup-");
    const homeDir = path.join(base, "home");
    const binDir = path.join(base, "bin");
    const customMarshaiHome = path.join(base, "custom-marshai-home");
    const { packageRoot, entrypoint } = createFakePackageRoot(base);
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    makeExecutable(path.join(binDir, "opencode"), "#!/bin/sh\n");

    const opencodeConfigPath = path.join(homeDir, ".config", "opencode", "opencode.json");
    fs.mkdirSync(path.dirname(opencodeConfigPath), { recursive: true });
    fs.writeFileSync(
      opencodeConfigPath,
      JSON.stringify(
        {
          theme: "midnight",
          mcp: {
            otherLocal: { type: "local", command: ["echo", "keep"], enabled: true },
            marshai: {
              type: "remote",
              url: "https://legacy.example/mcp",
              headers: { Authorization: "Bearer legacy" },
              oauth: { clientId: "old-client" },
              timeout: 45000,
              environment: { EXISTING_VAR: "keep-me" },
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const migrated = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["opencode"],
      nodePath: "/custom/node22",
      env: { PATH: binDir, MARSHAI_HOME: customMarshaiHome },
      skipSkill: true,
      skipDoctor: true,
    });
    expect(migrated.ok).toBe(true);
    expect(migrated.hosts).toEqual([
      {
        host: "opencode",
        detected: true,
        status: "updated",
        target: opencodeConfigPath,
        restartRequired: true,
      },
    ]);

    const saved = JSON.parse(fs.readFileSync(opencodeConfigPath, "utf8")) as Record<string, any>;
    expect(saved.$schema).toBe("https://opencode.ai/config.json");
    expect(saved.theme).toBe("midnight");
    expect(saved.mcp.otherLocal).toEqual({
      type: "local",
      command: ["echo", "keep"],
      enabled: true,
    });
    expect(saved.mcp.marshai).toEqual({
      type: "local",
      command: ["/custom/node22", entrypoint],
      enabled: true,
      timeout: 45000,
      environment: {
        EXISTING_VAR: "keep-me",
        MARSHAI_HOME: customMarshaiHome,
        MARSHAI_HOST: "opencode",
      },
    });
    expect(saved.mcp.marshai.url).toBeUndefined();
    expect(saved.mcp.marshai.headers).toBeUndefined();
    expect(saved.mcp.marshai.oauth).toBeUndefined();

    // Repeat run is idempotent
    const repeat = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["opencode"],
      nodePath: "/custom/node22",
      env: { PATH: binDir, MARSHAI_HOME: customMarshaiHome },
      skipSkill: true,
      skipDoctor: true,
    });
    expect(repeat.ok).toBe(true);
    expect(repeat.hosts[0]?.status).toBe("unchanged");

    // Fresh creation (no pre-existing opencode.json) delegates entry generation cleanly
    const freshHome = path.join(base, "fresh-home");
    fs.mkdirSync(freshHome, { recursive: true });
    const freshReport = await runSetup({
      homeDir: freshHome,
      packageRoot,
      entrypoint,
      hosts: ["opencode"],
      nodePath: "/custom/node22",
      env: { PATH: binDir },
      skipSkill: true,
      skipDoctor: true,
    });
    expect(freshReport.ok).toBe(true);
    expect(freshReport.hosts[0]?.status).toBe("created");
    const freshConfig = JSON.parse(
      fs.readFileSync(path.join(freshHome, ".config", "opencode", "opencode.json"), "utf8")
    ) as Record<string, any>;
    expect(freshConfig).toEqual({
      $schema: "https://opencode.ai/config.json",
      mcp: {
        marshai: {
          type: "local",
          command: ["/custom/node22", entrypoint],
          enabled: true,
          environment: { MARSHAI_HOST: "opencode" },
        },
      },
    });

    // Dry-run validates compiled Endogent entry and surfaces invalid paths (e.g. `..` segment) as error
    const invalidDryHome = path.join(base, "invalid-dry-home");
    fs.mkdirSync(invalidDryHome, { recursive: true });
    const invalidDryReport = await runSetup({
      homeDir: invalidDryHome,
      packageRoot,
      entrypoint,
      hosts: ["opencode"],
      nodePath: "/custom/../node22",
      dryRun: true,
      env: { PATH: binDir },
      skipSkill: true,
      skipDoctor: true,
    });
    expect(invalidDryReport.ok).toBe(false);
    expect(invalidDryReport.hosts[0]).toMatchObject({
      host: "opencode",
      detected: true,
      status: "error",
    });
    expect(fs.existsSync(path.join(invalidDryHome, ".config", "opencode", "opencode.json"))).toBe(
      false
    );
  });

  it("5. enforces expected_status precondition in marshai_app_cancel (match, mismatch, and omitted)", async () => {
    const home = makeTempDir("marshai-115-cancel-home-");
    const repo = makeTempDir("marshai-115-cancel-repo-");
    const configPath = path.join(home, "config.json");
    fs.writeFileSync(configPath, `${JSON.stringify(getDefaultConfig(), null, 2)}\n`, "utf8");

    const spawnedChildren: FakeChildProcess[] = [];
    const fakeSpawn: SpawnFn = () => {
      const child = new FakeChildProcess();
      spawnedChildren.push(child);
      child.stdin.resume();
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const cancelSpy = vi.spyOn(runner, "cancel");
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "cancel-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // Seed a completed task to verify mismatch when expected_status="running"
      const completedId = "tsk_20260301T000000Z_done1";
      saveTask(
        {
          taskId: completedId,
          kind: "run",
          executor: "codex",
          adapter: "codex",
          cwd: repo,
          status: "completed",
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:05.000Z",
          completedAt: "2026-03-01T00:00:05.000Z",
          logPath: path.join(home, "tasks", completedId, "output.log"),
          outputPath: path.join(home, "tasks", completedId, "last-message.txt"),
        },
        home
      );

      const completedMismatch = await client.callTool({
        name: "marshai_app_cancel",
        arguments: { task_id: completedId, confirm: true, expected_status: "running" },
      });
      expect(completedMismatch.isError).toBe(true);
      expect(completedMismatch.structuredContent).toMatchObject({
        ok: false,
        signal_sent: false,
        code: "status_mismatch",
        task_id: completedId,
        expected_status: "running",
        actual_status: "completed",
      });
      expect(cancelSpy).not.toHaveBeenCalled();

      // Spawn a live running task (#1): verify mismatch refuses with zero side effects, then match cancels it
      const run1 = await client.callTool({
        name: "marshai_run",
        arguments: { cwd: repo, prompt: "Stay running 1", use_output_schema: false, wait_ms: 0 },
      });
      const runningId1 = (JSON.parse((run1.content[0] as { text: string }).text) as { task_id: string }).task_id;
      const child1 = spawnedChildren[0]!;

      const runningMismatch = await client.callTool({
        name: "marshai_app_cancel",
        arguments: { task_id: runningId1, confirm: true, expected_status: "completed" },
      });
      expect(runningMismatch.isError).toBe(true);
      expect(runningMismatch.structuredContent).toMatchObject({
        ok: false,
        signal_sent: false,
        code: "status_mismatch",
        task_id: runningId1,
        expected_status: "completed",
        actual_status: "running",
      });
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(child1.killedSignals).toEqual([]);
      expect(loadTask(runningId1, home)?.status).toBe("running");

      // Direct service.cancelTask throws TaskStatusMismatchError on mismatch
      const directService = new MarshaiDashboardService({
        marshaiHome: home,
        configPath,
        runner,
        mode: "mcp",
        runtimeInfoFn: inspectServerRuntime,
      });
      await expect(
        directService.cancelTask(runningId1, true, "failed")
      ).rejects.toBeInstanceOf(TaskStatusMismatchError);
      expect(cancelSpy).not.toHaveBeenCalled();

      // Matching expected_status="running" cancels cleanly
      const runningMatch = await client.callTool({
        name: "marshai_app_cancel",
        arguments: { task_id: runningId1, confirm: true, expected_status: "running" },
      });
      expect(runningMatch.isError).toBeUndefined();
      expect(runningMatch.structuredContent).toMatchObject({
        ok: true,
        signal_sent: true,
      });
      expect(child1.killedSignals.length).toBeGreaterThan(0);

      // Omitting expected_status preserves exact existing behavior for running task (#2)
      const run2 = await client.callTool({
        name: "marshai_run",
        arguments: { cwd: repo, prompt: "Stay running 2", use_output_schema: false, wait_ms: 0 },
      });
      const runningId2 = (JSON.parse((run2.content[0] as { text: string }).text) as { task_id: string }).task_id;
      const child2 = spawnedChildren[1]!;

      const omittedRes = await client.callTool({
        name: "marshai_app_cancel",
        arguments: { task_id: runningId2, confirm: true },
      });
      expect(omittedRes.isError).toBeUndefined();
      expect(omittedRes.structuredContent).toMatchObject({
        ok: true,
        signal_sent: true,
      });
      expect(child2.killedSignals.length).toBeGreaterThan(0);

      // Reconciles a dead/exited on-disk "running" task before comparing expected_status
      const deadId = "tsk_20260301T000001Z_dead1";
      saveTask(
        {
          taskId: deadId,
          kind: "run",
          executor: "codex",
          adapter: "codex",
          cwd: repo,
          status: "running",
          pid: 999991,
          createdAt: "2026-03-01T00:00:01.000Z",
          updatedAt: "2026-03-01T00:00:01.000Z",
          logPath: path.join(home, "tasks", deadId, "output.log"),
          outputPath: path.join(home, "tasks", deadId, "last-message.txt"),
        },
        home
      );
      const deadRunner = new TaskRunner({
        marshaiHome: home,
        configPath,
        spawnFn: fakeSpawn,
        staleGraceMs: 0,
        probeFn: () => ({ alive: false, state: "exited", canSignal: false }),
      });
      const deadCancelSpy = vi.spyOn(deadRunner, "cancel");
      const deadService = new MarshaiDashboardService({
        marshaiHome: home,
        configPath,
        runner: deadRunner,
        mode: "mcp",
        runtimeInfoFn: inspectServerRuntime,
      });
      try {
        await expect(deadService.cancelTask(deadId, true, "running")).rejects.toMatchObject({
          name: "TaskStatusMismatchError",
          code: "status_mismatch",
          taskId: deadId,
          expectedStatus: "running",
          actualStatus: "failed",
        });
        expect(deadCancelSpy).not.toHaveBeenCalled();
        expect(loadTask(deadId, home)?.status).toBe("failed");
      } finally {
        deadCancelSpy.mockRestore();
      }
    } finally {
      cancelSpy.mockRestore();
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("6. removes unused internal exports (getTaskResultSchemaPath, assertSchemaFileReadable, removeManagedWorktree)", () => {
    expect("getTaskResultSchemaPath" in parseModule).toBe(false);
    expect("assertSchemaFileReadable" in schemaModule).toBe(false);
    expect("removeManagedWorktree" in worktreeModule).toBe(false);
    // Keep their live counterparts intact
    expect(typeof parseModule.loadTaskResultSchemaText).toBe("function");
    expect(typeof schemaModule.ensureRuntimeSchemaFile).toBe("function");
    expect(typeof worktreeModule.removeManagedWorktreeSafe).toBe("function");
  });
});
