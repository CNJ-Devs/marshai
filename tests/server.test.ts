import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CreateTaskResultSchema, LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { saveConfig } from "../src/config.js";
import { MarshaiMcpTaskStore } from "../src/hosts/mcp-tasks.js";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import type { SpawnFn } from "../src/types.js";
import { isolatedDefaultConfig } from "./runner-lifecycle-fixture.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-mcp-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill(): boolean {
    this.emit("close", null);
    return true;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MarshAI MCP Server", () => {
  it("notifies the host about task capacity before starting another executor", async () => {
    const home = makeTempDir();
    const runner = new TaskRunner({ marshaiHome: home });
    const run = vi.spyOn(runner, "run").mockRejectedValue(new Error("Unexpected dispatch"));
    const server = createMarshaiServer({ marshaiHome: home, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const logs: unknown[] = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, n => { logs.push(n.params.data); });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const create = MarshaiMcpTaskStore.prototype.createTask;
    const fill = vi.spyOn(MarshaiMcpTaskStore.prototype, "createTask").mockImplementationOnce(async function (
      this: MarshaiMcpTaskStore, ...args
    ) {
      for (let i = 0; i < 500; i++) await create.call(this, {}, i, { method: "tools/call", params: { task: {} } });
      return create.apply(this, args);
    });
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      await expect(client.request({
        method: "tools/call",
        params: { name: "marshai_run", arguments: { cwd: home, prompt: "private prompt" }, task: {} },
      }, CreateTaskResultSchema)).rejects.toThrow();
      expect(run).not.toHaveBeenCalled();
      expect(logs).toContainEqual({ event: "mcp_task_capacity", message: expect.stringMatching(/500.*retry/i) });
      expect(JSON.stringify(logs)).not.toContain("private prompt");
    } finally {
      fill.mockRestore();
      run.mockRestore();
      await server.close();
    }
  });

  it.each([false, true])("disposes Legion monitors on transport close (dashboardOnly=%s)", async dashboardOnly => {
    const home = makeTempDir();
    const server = createMarshaiServer({ marshaiHome: home, dashboardOnly });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const dispose = vi.spyOn(LegionEngine.prototype, "dispose");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      if (!dashboardOnly) {
        const created = await client.callTool({
          name: "marshai_mission",
          arguments: { action: "create", title: "Monitored", cwd: home, auto_monitor: true },
        });
        expect(created.isError).not.toBe(true);
        expect(vi.getTimerCount()).toBe(1);
      }
      await server.close();
      expect(vi.getTimerCount()).toBe(0);
      expect(dispose).toHaveBeenCalled();
    } finally {
      await client.close();
      dispose.mockRestore();
      vi.useRealTimers();
    }
  });

  it("lists tools and handles marshai_list, marshai_run, marshai_status, and marshai_resume", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write('{"thread_id":"ses_mcp_1"}\n');
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: "completed",
            summary: args.includes("resume") ? "Resumed ok" : "Initial ok",
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          }),
          "utf8"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).not.toContain("marshai_legion");
    const modelVisibleNames = tools.tools
      .filter((t) => {
        const ui = (t._meta as { ui?: { visibility?: string[] } } | undefined)?.ui;
        return !ui?.visibility || ui.visibility.includes("model");
      })
      .map((t) => t.name)
      .sort();
    expect(modelVisibleNames).toEqual([
      "marshai_board",
      "marshai_cancel",
      "marshai_dashboard",
      "marshai_list",
      "marshai_mission",
      "marshai_resume",
      "marshai_review",
      "marshai_run",
      "marshai_status",
      "marshai_wargame",
    ]);

    const appOnlyNames = tools.tools
      .filter((t) => {
        const ui = (t._meta as { ui?: { visibility?: string[] } } | undefined)?.ui;
        return ui?.visibility?.length === 1 && ui.visibility[0] === "app";
      })
      .map((t) => t.name)
      .sort();
    expect(appOnlyNames).toEqual([
      "marshai_app_cancel",
      "marshai_app_commanders",
      "marshai_app_executors",
      "marshai_app_legion_action",
      "marshai_app_legion_board",
      "marshai_app_legion_overview",
      "marshai_app_legion_raw",
      "marshai_app_legions",
      "marshai_app_quotas",
      "marshai_app_stats",
      "marshai_app_task_detail",
      "marshai_app_task_diff",
      "marshai_app_task_log",
      "marshai_app_tasks",
    ]);

    const dashboardTool = tools.tools.find((t) => t.name === "marshai_dashboard");
    expect(dashboardTool?._meta).toMatchObject({
      ui: { resourceUri: "ui://marshai/dashboard.html" },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "MarshAI", hideFloatingComposer: true },
          { type: "global", title: "MarshAI" },
        ],
      },
    });

    const listRes = await client.callTool({ name: "marshai_list", arguments: {} });
    const listData = JSON.parse(
      (listRes.content[0] as { text: string }).text
    ) as {
      default_executor: string;
      server: { version: string; entrypoint: string; package_root: string; stale: boolean };
      session: { role: string; depth: number; max_depth: number; task_id: string | null };
      policy: { allowSelfDelegation: boolean; rules: Array<{ id: string }> } | null;
      strategy: { name: string; definition_path: string | null; workspace_path: string | null; installed: boolean };
      executors: Array<{ name: string; role?: string; tags?: string[] }>;
    };
    expect(listData.default_executor).toBe("codex");
    expect(listData.server.stale).toBe(false);
    expect(listData.server.entrypoint).toBeTruthy();
    expect(listData.server.package_root).toBeTruthy();
    expect(listData.session).toEqual({
      role: "commander",
      depth: 0,
      max_depth: 1,
      task_id: null,
    });
    expect(listData.policy?.allowSelfDelegation).toBe(true);
    expect(listData.policy?.rules.length).toBeGreaterThan(0);
    expect(listData.strategy).toEqual({
      name: "edd",
      definition_path: path.join(home, "strategies", "edd"),
      workspace_path: path.join(home, "workspaces", "edd"),
      installed: false,
    });
    expect(listData.executors[0]?.role).toBeTruthy();

    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Do task", effort: "medium", wait_ms: 5000 },
    });
    const runData = JSON.parse(
      (runRes.content[0] as { text: string }).text
    ) as {
      task_id: string;
      status: string;
      effort?: string;
      worktree_path: string | null;
      result: { summary: string };
    };
    expect(runData.status).toBe("completed");
    expect(runData.effort).toBe("medium");
    expect(runData.worktree_path).toBeNull();
    expect(runData.result.summary).toBe("Initial ok");

    const statusRes = await client.callTool({
      name: "marshai_status",
      arguments: { task_id: runData.task_id },
    });
    const statusData = JSON.parse(
      (statusRes.content[0] as { text: string }).text
    ) as { task_id: string; session_id: string; worktree_path: string | null };
    expect(statusData.task_id).toBe(runData.task_id);
    expect(statusData.session_id).toBe("ses_mcp_1");
    expect(statusData.worktree_path).toBeNull();

    const resumeRes = await client.callTool({
      name: "marshai_resume",
      arguments: {
        task_id: runData.task_id,
        prompt: "Follow up",
        wait_ms: 5000,
      },
    });
    const resumeData = JSON.parse(
      (resumeRes.content[0] as { text: string }).text
    ) as { result: { summary: string } };
    expect(resumeData.result.summary).toBe("Resumed ok");

    await client.close();
    await server.close();
  });

  it("reports executor session context and blocks nested marshai_run/review calls", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    let spawnCount = 0;
    const fakeSpawn: SpawnFn = () => {
      spawnCount += 1;
      return new FakeChildProcess() as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: {
        MARSHAI_ROLE: "executor",
        MARSHAI_DEPTH: "1",
        MARSHAI_TASK_ID: "tsk_parent",
      },
    });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const listRes = await client.callTool({ name: "marshai_list", arguments: {} });
    const listData = JSON.parse((listRes.content[0] as { text: string }).text) as {
      session: { role: string; depth: number; max_depth: number; task_id: string | null };
    };
    expect(listData.session).toEqual({
      role: "executor",
      depth: 1,
      max_depth: 1,
      task_id: "tsk_parent",
    });

    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Should be blocked" },
    });
    expect(runRes.isError).toBe(true);
    expect((runRes.content[0] as { text: string }).text).toMatch(
      /Nested MarshAI delegation is blocked/
    );

    const reviewRes = await client.callTool({
      name: "marshai_review",
      arguments: { cwd: repo },
    });
    expect(reviewRes.isError).toBe(true);
    expect((reviewRes.content[0] as { text: string }).text).toMatch(
      /Nested MarshAI delegation is blocked/
    );

    expect(spawnCount).toBe(0);

    await client.close();
    await server.close();
  });

  it("supports marshai_status wait_ms with progress notifications and compact log_tail", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write("working line\n");
        setTimeout(() => {
          fs.writeFileSync(
            outputPath,
            JSON.stringify({
              status: "completed",
              summary: "Finished after background wait",
              changed_files: ["src/a.ts"],
              commands_run: [],
              blockers: [],
              next_steps: [],
            }),
            "utf8"
          );
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0);
        }, 60);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      progressIntervalMs: 15,
    });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Slow task", wait_ms: 0 },
    });
    const runData = JSON.parse((runRes.content[0] as { text: string }).text) as {
      task_id: string;
      status: string;
      hint?: string;
    };
    expect(runData.status).toBe("running");
    expect(runData.hint).toContain("marshai wait");

    const progressEvents: Array<{ progress: number; message?: string }> = [];
    const statusRes = await client.callTool(
      {
        name: "marshai_status",
        arguments: { task_id: runData.task_id, wait_ms: 5000 },
      },
      undefined,
      {
        onprogress: (p) => {
          progressEvents.push({ progress: p.progress, message: p.message });
        },
      }
    );

    const statusData = JSON.parse((statusRes.content[0] as { text: string }).text) as {
      status: string;
      result?: { summary: string };
      log_tail?: string;
    };
    expect(statusData.status).toBe("completed");
    expect(statusData.result?.summary).toBe("Finished after background wait");
    expect(statusData.log_tail).toBeUndefined();
    expect(progressEvents.length).toBeGreaterThanOrEqual(1);
    expect(progressEvents[0]?.message).toContain(runData.task_id);

    const explicitTailRes = await client.callTool({
      name: "marshai_status",
      arguments: { task_id: runData.task_id, tail_lines: 5 },
    });
    const explicitTailData = JSON.parse(
      (explicitTailRes.content[0] as { text: string }).text
    ) as { log_tail?: string };
    expect(explicitTailData.log_tail).toContain("working line");

    await client.close();
    await server.close();
  });

  it("warns without blocking when server process is stale and still runs with materialized schema", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    let capturedSchemaArg: string | undefined;
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      capturedSchemaArg = args[args.indexOf("--output-schema") + 1];
      const outputPath = args[args.indexOf("-o") + 1];
      const child = new FakeChildProcess();
      child.stdin.resume();
      child.stdin.on("end", () => {
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: "completed",
            summary: "Ran despite stale server path",
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          }),
          "utf8"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const server = createMarshaiServer({
      marshaiHome: home,
      configPath,
      runner,
      runtimeInfoFn: () => ({
        version: "0.3.0",
        entrypoint: "/moved/scratch/MarshAI/dist/index.js",
        package_root: "/moved/scratch/MarshAI",
        stale: true,
        reason: "entrypoint_missing",
        warning: "Running MarshAI MCP server entrypoint no longer exists on disk.",
      }),
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const listRes = await client.callTool({ name: "marshai_list", arguments: {} });
    const listData = JSON.parse((listRes.content[0] as { text: string }).text) as {
      server: { stale: boolean; reason?: string; warning?: string };
    };
    expect(listData.server.stale).toBe(true);
    expect(listData.server.reason).toBe("entrypoint_missing");
    expect(listData.server.warning).toContain("no longer exists on disk");

    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Still run with schema", wait_ms: 5000 },
    });
    const runData = JSON.parse((runRes.content[0] as { text: string }).text) as {
      status: string;
      server_warning?: string;
      result?: { summary: string };
    };
    expect(runRes.isError).not.toBe(true);
    expect(runData.status).toBe("completed");
    expect(runData.result?.summary).toBe("Ran despite stale server path");
    expect(runData.server_warning).toContain("no longer exists on disk");
    expect(capturedSchemaArg).toBeTruthy();
    expect(capturedSchemaArg?.startsWith(path.join(home, "schemas"))).toBe(true);
    expect(fs.existsSync(capturedSchemaArg as string)).toBe(true);

    await client.close();
    await server.close();
  });

  it("redacts rejected unverified worktree_path in MCP responses while keeping reported_worktree_path for diagnostics", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    let copiedTemplate = false;
    try {
      const sharedTemplate = inject("gitTemplateDir");
      if (sharedTemplate && fs.existsSync(sharedTemplate)) {
        fs.cpSync(sharedTemplate, repo, { recursive: true });
        copiedTemplate = true;
      }
    } catch {
      // Fall back when globalSetup context is absent.
    }
    if (!copiedTemplate) {
      execFileSync("git", ["init"], { cwd: repo });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "init",
        ],
        { cwd: repo }
      );
    }
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    const fakeSpawn: SpawnFn = (_cmd, _args, opts) => {
      const child = new FakeChildProcess();
      child.stdin.resume();
      child.stdin.on("end", () => {
        fs.unlinkSync(path.join(String(opts.cwd), ".git"));
        child.stdout.write(
          JSON.stringify({
            session_id: "cld_bad_wt_1",
            structured_output: {
              status: "completed",
              summary: "Removed the worktree Git link",
              changed_files: [],
              commands_run: [],
              blockers: [],
              next_steps: [],
            },
          }) + "\n"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home },
    });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: {
        cwd: repo,
        executor: "claude",
        prompt: "Invalidate the managed checkout",
        worktree: true,
        wait_ms: 5000,
      },
    });
    const runData = JSON.parse((runRes.content[0] as { text: string }).text) as {
      task_id: string;
      worktree?: boolean;
      worktree_path: string | null;
      worktree_path_verified?: boolean;
      reported_worktree_path?: string;
    };
    expect(runData.worktree).toBe(true);
    expect(runData.worktree_path).toBeNull();
    expect(runData.worktree_path_verified).toBe(false);
    expect(runData.reported_worktree_path).toBe(path.join(fs.realpathSync(home), "worktrees", runData.task_id));

    await client.close();
    await server.close();
  });

  it("applies Context Firewall by omitting raw_last_message on clean completions unless include_raw is passed or task is blocked", async () => {
    const home = makeTempDir("marshai-fw-home-");
    const repo = makeTempDir("marshai-fw-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    let mode: "completed" | "blocked" = "completed";
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outputPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write(`{"thread_id":"ses_fw_${mode}"}\n`);
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: mode,
            summary: mode === "completed" ? "Completed cleanly." : "Blocked on prerequisite.",
            changed_files: [],
            commands_run: [],
            blockers: mode === "blocked" ? ["missing secret"] : [],
            next_steps: [],
          }),
          "utf8"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: fakeSpawn,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home },
    });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const cleanRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Clean run", wait_ms: 5000 },
    });
    const cleanData = JSON.parse((cleanRes.content[0] as { text: string }).text) as {
      task_id: string;
      raw_last_message?: string;
    };
    expect(cleanData.raw_last_message).toBeUndefined();

    const statusDefault = await client.callTool({
      name: "marshai_status",
      arguments: { task_id: cleanData.task_id },
    });
    const statusDefaultData = JSON.parse(
      (statusDefault.content[0] as { text: string }).text
    ) as { raw_last_message?: string; log_tail?: string };
    expect(statusDefaultData.raw_last_message).toBeUndefined();
    expect(statusDefaultData.log_tail).toBeUndefined();

    const statusIncludeRaw = await client.callTool({
      name: "marshai_status",
      arguments: { task_id: cleanData.task_id, include_raw: true },
    });
    const statusIncludeRawData = JSON.parse(
      (statusIncludeRaw.content[0] as { text: string }).text
    ) as { raw_last_message?: string };
    expect(statusIncludeRawData.raw_last_message).toContain("Completed cleanly.");

    mode = "blocked";
    const blockedRes = await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Blocked run", wait_ms: 5000 },
    });
    const blockedData = JSON.parse(
      (blockedRes.content[0] as { text: string }).text
    ) as { raw_last_message?: string };
    expect(blockedData.raw_last_message).toContain("Blocked on prerequisite.");

    await client.close();
    await server.close();
  });

  it("exposes strategy-neutral marshai_review schema and supports strategy: none on marshai_list", async () => {
    const home = makeTempDir("marshai-review-meta-home-");
    const configPath = path.join(home, "config.json");
    const cfg = isolatedDefaultConfig();
    cfg.strategy = "none";
    saveConfig(cfg, configPath);

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home },
    });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "test-client", version: "1.0.0" });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const tools = await client.listTools();
    const reviewTool = tools.tools.find((t) => t.name === "marshai_review");
    expect(reviewTool?.description).toContain("independent non-interactive code review");
    expect(reviewTool?.description).not.toContain("Objective Blocking Gate");
    expect(reviewTool?.description).not.toContain("scoped round-2+ re-reviews");
    expect(reviewTool?.description).not.toContain("Three-Track");
    const props = (reviewTool?.inputSchema as { properties?: Record<string, { description?: string }> })
      ?.properties;
    expect(props).toHaveProperty("cwd");
    expect(props).toHaveProperty("base");
    expect(props).toHaveProperty("commit");
    expect(props).toHaveProperty("uncommitted");
    expect(props?.instructions?.description).toBe("Optional custom review focus instructions.");
    expect(props).not.toHaveProperty("max_review_rounds");

    const listRes = await client.callTool({ name: "marshai_list", arguments: {} });
    const listData = JSON.parse((listRes.content[0] as { text: string }).text) as {
      strategy: {
        name: string;
        definition_path: string | null;
        workspace_path: string | null;
        installed: boolean;
      };
    };
    expect(listData.strategy).toEqual({
      name: "none",
      definition_path: null,
      workspace_path: null,
      installed: false,
    });

    await client.close();
    await server.close();
  });

  it("aligns marshai_list and internal TaskRunner config resolution when only marshaiHome is passed", async () => {
    const customHome = makeTempDir("marshai-home-only-server-");
    const repo = makeTempDir("marshai-home-only-repo-");
    const fakeBin = path.join(customHome, "fake-custom-only.sh");
    fs.writeFileSync(fakeBin, "#!/bin/sh\ncat >/dev/null\nexit 1\n", { mode: 0o755 });
    const cfg = isolatedDefaultConfig();
    cfg.defaultExecutor = "custom-only";
    cfg.executors["custom-only"] = {
      adapter: "codex",
      enabled: true,
      command: fakeBin,
      sandbox: "read-only",
    };
    saveConfig(cfg, path.join(customHome, "config.json"));

    const server = createMarshaiServer({ marshaiHome: customHome });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const listRes = await client.callTool({ name: "marshai_list", arguments: {} });
    const listData = JSON.parse((listRes.content[0] as { text: string }).text) as {
      config_path: string;
      default_executor: string;
    };
    expect(listData.config_path).toBe(path.join(customHome, "config.json"));
    expect(listData.default_executor).toBe("custom-only");

    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: {
        cwd: repo,
        prompt: "Test custom-only resolution",
        skip_git_repo_check: true,
        use_output_schema: false,
        wait_ms: 5000,
      },
    });
    const runData = JSON.parse((runRes.content[0] as { text: string }).text) as {
      executor?: string;
      status?: string;
      error?: string;
    };
    expect(runData.executor).toBe("custom-only");
    expect(runData.status).toBe("failed");

    await client.close();
    await server.close();
  });
});
