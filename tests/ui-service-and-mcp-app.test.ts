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
import { getAdapter } from "../src/adapters/index.js";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import type { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { createMarshaiServer } from "../src/server.js";
import { saveTask } from "../src/store.js";
import type { SpawnFn, TaskRecord } from "../src/types.js";
import { buildMarshaiMcpIcons, getMarshaiMcpIcons } from "../src/ui/icons.js";
import { DASHBOARD_RESOURCE_URI, MCP_APP_MIME_TYPE, registerDashboardMcpApp } from "../src/ui/mcp-app.js";
import { assertSafeTaskId, resolveSafeTaskFile } from "../src/ui/safe-fs.js";
import { LEGION_RAW_FILES, MarshaiDashboardService } from "../src/ui/service.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-ui-svc-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 424242;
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

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP App dashboard & UI backend service", () => {
  it("opens Legions in a fresh workspace and prioritizes explicit view and focus requests", () => {
    const service = new MarshaiDashboardService({
      mode: "mcp", marshaiHome: makeTempDir(), runtimeInfoFn: inspectServerRuntime,
    });
    expect(service.getBootstrapPayload().initial_view).toBe("legions");
    const focus = { task_id: "task", legion_id: "team" };
    expect(service.getBootstrapPayload(focus).initial_view).toBe("tasks");
    expect(service.getBootstrapPayload({ ...focus, view: "stats" }).initial_view).toBe("stats");
  });

  it("passes model-switch wake through the app and bypasses cached probes only for forced checks", async () => {
    const configPath = path.join(makeTempDir(), "config.json");
    const config = getDefaultConfig();
    config.executors = { codex: config.executors.codex! };
    saveConfig(config, configPath);
    const switchModel = vi.fn(async () => ({ woken: ["dev"] }));
    const service = new MarshaiDashboardService({
      mode: "mcp", configPath, runtimeInfoFn: inspectServerRuntime,
      legionEngine: { switchModel } as unknown as LegionEngine,
    });
    const server = new McpServer({ name: "dashboard", version: "1" });
    registerDashboardMcpApp(server, service);
    const client = new Client({ name: "ui-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const probe = vi.spyOn(getAdapter("codex"), "healthcheck")
      .mockResolvedValueOnce({ status: "unavailable", available: false })
      .mockResolvedValue({ status: "ready", available: true });
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      const action = await client.callTool({
        name: "marshai_app_legion_action",
        arguments: { action: "switch_model", legion_id: "alpha", name: "dev", executor: "codex", wake: true },
      });
      expect(action.structuredContent).toMatchObject({ woken: ["dev"] });
      expect(switchModel).toHaveBeenCalledWith(expect.objectContaining({ legionId: "alpha", name: "dev", wake: true }));

      const name = "marshai_app_executors";
      await client.callTool({ name, arguments: { force: true } });
      expect(probe).not.toHaveBeenCalled();
      await client.callTool({ name, arguments: { check_health: true } });
      await client.callTool({ name, arguments: { check_health: true } });
      expect(probe).toHaveBeenCalledTimes(1);
      const fresh = await client.callTool({ name, arguments: { check_health: true, force: true } });
      expect(fresh.structuredContent).toMatchObject({ executors: [{ health: { status: "ready" } }] });
      expect((await service.getExecutors()).executors[0]?.health?.status).toBe("ready");
      expect(probe).toHaveBeenCalledTimes(2);

      let finish!: () => void;
      probe.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ status: "unavailable", available: false });
      }));
      const slower = service.getExecutors({ checkHealth: true, force: true });
      await service.getExecutors({ checkHealth: true, force: true });
      finish();
      await slower;
      expect((await service.getExecutors()).executors[0]?.health?.status).toBe("ready");
    } finally {
      probe.mockRestore();
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("registers ui:// resource, marshai_dashboard entrypoint, and app-only tools", async () => {
    const home = makeTempDir("marshai-ui-home-");
    const repo = makeTempDir("marshai-ui-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@marshai.local"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    // Seed a legacy task with Markdown output (`use_output_schema: false`, no prompt.txt)
    const legacyId = "tsk_20260101T000000Z_legacy1";
    const legacyDir = path.join(home, "tasks", legacyId);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "output.log"),
      `${JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Audit complete" } })}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(legacyDir, "last-message.txt"),
      "# Audit Report\n\n- Finding 1\n- Finding 2\n",
      "utf8"
    );
    const legacyRecord: TaskRecord = {
      taskId: legacyId,
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: repo,
      status: "completed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      durationMs: 60_000,
      logPath: path.join(legacyDir, "output.log"),
      outputPath: path.join(legacyDir, "last-message.txt"),
      rawLastMessage: "# Audit Report\n\n- Finding 1\n- Finding 2\n",
    };
    saveTask(legacyRecord, home);

    let runningChild: FakeChildProcess | undefined;
    const fakeSpawn: SpawnFn = (_cmd, args, opts) => {
      const child = new FakeChildProcess();
      const outPath = args[args.indexOf("-o") + 1];
      child.stdin.resume();
      child.stdin.on("end", () => {
        if (child.signalCode || child.stdout.writableEnded) return;
        if (args.includes("exec")) {
          const isLong = opts.env?.MARSHAI_TASK_ID?.includes("tsk_");
          if (!runningChild && isLong && args.includes("--json")) {
            runningChild = child;
            child.stdout.write(
              `${JSON.stringify({ type: "item.started", item: { id: "cmd_run", type: "command_execution", command: "npm test", status: "in_progress" } })}\n`
            );
            return;
          }
          fs.writeFileSync(outPath, "ok", "utf8");
          child.emit("close", 0);
        }
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "ui-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. ServerInfo & Resource icons + listing & reading
    const serverInfo = client.getServerVersion() as {
      name: string;
      title?: string;
      description?: string;
      websiteUrl?: string;
      icons?: Array<{ src: string; mimeType?: string; sizes?: string[]; theme?: string }>;
    };
    expect(serverInfo?.name).toBe("marshai");
    expect(serverInfo?.title).toBe("MarshAI");
    expect(serverInfo?.description).toBeTruthy();
    expect(serverInfo?.websiteUrl).toBe("https://github.com/CNJ-Devs/marshai");
    expect(serverInfo?.icons).toHaveLength(2);
    expect(serverInfo?.icons?.[0]).toMatchObject({
      mimeType: "image/svg+xml",
      sizes: ["any"],
      theme: "dark",
    });
    expect(serverInfo?.icons?.[1]).toMatchObject({
      mimeType: "image/svg+xml",
      sizes: ["any"],
      theme: "light",
    });

    const resources = await client.listResources();
    const uiRes = resources.resources.find((r) => r.uri === DASHBOARD_RESOURCE_URI) as
      | { mimeType?: string; icons?: Array<{ src: string; mimeType?: string; sizes?: string[]; theme?: string }> }
      | undefined;
    expect(uiRes?.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(uiRes?.icons).toEqual(serverInfo?.icons);

    const prevHtmlEnv = process.env.MARSHAI_UI_HTML_PATH;
    const fakeHtmlPath = path.join(home, "mock-dashboard.html");
    fs.writeFileSync(fakeHtmlPath, "<!doctype html><html><body>MarshAI Test</body></html>", "utf8");
    process.env.MARSHAI_UI_HTML_PATH = fakeHtmlPath;
    try {
      const readRes = await client.readResource({ uri: DASHBOARD_RESOURCE_URI });
      expect(readRes.contents[0]?.mimeType).toBe(MCP_APP_MIME_TYPE);
      expect((readRes.contents[0] as { text: string }).text).toContain("MarshAI Test");
    } finally {
      if (prevHtmlEnv === undefined) delete process.env.MARSHAI_UI_HTML_PATH;
      else process.env.MARSHAI_UI_HTML_PATH = prevHtmlEnv;
    }

    // 2. Model-facing marshai_dashboard works with empty {} and keeps context compact
    const dashEmpty = await client.callTool({ name: "marshai_dashboard", arguments: {} });
    expect((dashEmpty.content[0] as { text: string }).text.length).toBeLessThan(120);
    const dashSc = dashEmpty.structuredContent as { snapshot: { tasks: Array<{ task_id: string }> } };
    expect(dashEmpty.structuredContent?.initial_view).toBe("tasks");
    expect(dashSc.snapshot.tasks.some((t) => t.task_id === legacyId)).toBe(true);

    // 3. App-only task detail renders legacy Markdown cleanly
    const detailRes = await client.callTool({
      name: "marshai_app_task_detail",
      arguments: { task_id: legacyId },
    });
    const detailSc = detailRes.structuredContent as {
      is_markdown_output: boolean;
      raw_output: string;
      prompt?: string;
    };
    expect(detailSc.is_markdown_output).toBe(true);
    expect(detailSc.raw_output).toContain("# Audit Report");
    expect(detailSc.prompt).toBeUndefined();

    const logStart = fs.statSync(legacyRecord.logPath).size;
    fs.appendFileSync(legacyRecord.logPath, "row\n".repeat(251));
    const logWindow = await client.callTool({
      name: "marshai_app_task_log",
      arguments: { task_id: legacyId, cursor_byte: logStart, mode: "both" },
    });
    expect(logWindow.structuredContent).toMatchObject({
      task_id: legacyId, status: "completed", is_active: false, exists: true, mode: "both",
      start_byte: logStart, end_byte: logStart + 1000, next_cursor_byte: logStart + 1000,
      file_size: logStart + 1004, incremental: true, has_more_before: true,
      events_truncated: false, raw_truncated: false,
    });
    expect(logWindow.structuredContent?.events).toHaveLength(250);
    expect(logWindow.structuredContent?.raw_lines).toHaveLength(250);

    // 4. Spawn a real running task, verify prompt persistence + live log + git diff + confirm cancel
    const runRes = await client.callTool({
      name: "marshai_run",
      arguments: {
        cwd: repo,
        prompt: "# Update app\nChange constant to 2.",
        sandbox: "workspace-write",
        use_output_schema: false,
        wait_ms: 0,
      },
    });
    const runTaskId = (JSON.parse((runRes.content[0] as { text: string }).text) as { task_id: string }).task_id;
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n", "utf8");

    const liveDetail = await client.callTool({
      name: "marshai_app_task_detail",
      arguments: { task_id: runTaskId },
    });
    const liveSc = liveDetail.structuredContent as {
      prompt: string;
      task: { title: string; sandbox: string; use_output_schema: boolean; cancellable: boolean };
    };
    expect(liveSc.prompt).toContain("Change constant to 2.");
    expect(liveSc.task.title).toBe("Update app");
    expect(liveSc.task.sandbox).toBe("workspace-write");
    expect(liveSc.task.use_output_schema).toBe(false);
    expect(liveSc.task.cancellable).toBe(true);

    const diffRes = await client.callTool({
      name: "marshai_app_task_diff",
      arguments: { task_id: runTaskId },
    });
    const diffSc = diffRes.structuredContent as { available: boolean; diff_text: string };
    expect(diffSc.available).toBe(true);
    expect(diffSc.diff_text).toContain("export const v = 2;");

    // Stats & executors
    const statsRes = await client.callTool({ name: "marshai_app_stats", arguments: {} });
    expect((statsRes.structuredContent as { summary: { total_tasks: number } }).summary.total_tasks).toBe(2);

    const execRes = await client.callTool({ name: "marshai_app_executors", arguments: { check_health: false } });
    expect((execRes.structuredContent as { executors: unknown[] }).executors.length).toBeGreaterThan(0);

    // Cancel requires confirm: true
    const badCancel = await client.callTool({
      name: "marshai_app_cancel",
      arguments: { task_id: runTaskId, confirm: false },
    });
    expect(badCancel.isError).toBe(true);

    const okCancel = await client.callTool({
      name: "marshai_app_cancel",
      arguments: { task_id: runTaskId, confirm: true },
    });
    expect(okCancel.isError).toBeUndefined();
    expect((okCancel.structuredContent as { signal_sent: boolean }).signal_sent).toBe(true);

    // 5. Legion app-only tools (create, post, list, overview, board, raw, kill guard, finish)
    const createdLegion = await client.callTool({
      name: "marshai_app_legion_action",
      arguments: { action: "create", title: "UI Legion", goal: "Ship it", cwd: repo },
    });
    expect(createdLegion.isError).toBeUndefined();
    const legionId = (createdLegion.structuredContent as { legion: { legionId: string } }).legion.legionId;

    const postRes = await client.callTool({
      name: "marshai_app_legion_action",
      arguments: { action: "post", legion_id: legionId, text: "Hello board [checkpoint]", wake: false },
    });
    expect(postRes.isError).toBeUndefined();

    const legionsList = await client.callTool({ name: "marshai_app_legions", arguments: {} });
    expect((legionsList.structuredContent as { legions: Array<{ legion_id: string }> }).legions[0]?.legion_id).toBe(legionId);

    const ovRes = await client.callTool({
      name: "marshai_app_legion_overview",
      arguments: { legion_id: legionId },
    });
    expect((ovRes.structuredContent as { legion: { title: string } }).legion.title).toBe("UI Legion");

    const boardRes = await client.callTool({
      name: "marshai_app_legion_board",
      arguments: { legion_id: legionId, tag: "checkpoint" },
    });
    expect((boardRes.structuredContent as { messages: Array<{ text: string }> }).messages).toHaveLength(1);

    const rawRes = await client.callTool({
      name: "marshai_app_legion_raw",
      arguments: { legion_id: legionId, file: "board" },
    });
    expect((rawRes.structuredContent as { content: string }).content).toContain("Hello board");

    // Bootstrap defaults to legions view when an active legion exists
    const dashLegion = await client.callTool({ name: "marshai_dashboard", arguments: {} });
    expect((dashLegion.structuredContent as { initial_view: string }).initial_view).toBe("legions");

    const finishRes = await client.callTool({
      name: "marshai_app_legion_action",
      arguments: { action: "finish", legion_id: legionId, summary: "Done", outcome: "partial" },
    });
    expect(finishRes.isError).toBeUndefined();
    expect((finishRes.structuredContent as { legion: { status: string; outcome?: string } }).legion).toMatchObject({
      status: "finished",
      outcome: "partial",
    });
    const afterFinishList = await client.callTool({ name: "marshai_app_legions", arguments: {} });
    expect((afterFinishList.structuredContent as { legions: Array<{ legion_id: string; outcome?: string }> }).legions[0]).toMatchObject({
      legion_id: legionId,
      outcome: "partial",
    });
    const afterFinish = await client.callTool({ name: "marshai_dashboard", arguments: {} });
    expect(afterFinish.structuredContent?.initial_view).toBe("tasks");
    const focused = await client.callTool({ name: "marshai_dashboard", arguments: { legion_id: legionId } });
    expect(focused.structuredContent?.initial_view).toBe("legions");

    // Verify marshai_mission(action="finish", outcome="cancelled") persists outcome and keeps 0/2 plan progress truthful.
    const missionCreated = await client.callTool({
      name: "marshai_mission",
      arguments: { action: "create", title: "Cancelled Mission", cwd: repo },
    });
    expect(missionCreated.isError).toBeUndefined();
    const missionId = (JSON.parse((missionCreated.content[0] as { text: string }).text) as { legion: { legionId: string } }).legion.legionId;
    await client.callTool({
      name: "marshai_mission",
      arguments: {
        action: "plan",
        legion_id: missionId,
        goal: "Ship",
        steps: [
          { title: "Step 1", status: "in_progress" },
          { title: "Step 2", status: "pending" },
        ],
      },
    });
    const missionFinished = await client.callTool({
      name: "marshai_mission",
      arguments: { action: "finish", legion_id: missionId, outcome: "cancelled", summary: "Superseded" },
    });
    expect(missionFinished.isError).toBeUndefined();
    expect(JSON.parse((missionFinished.content[0] as { text: string }).text)).toMatchObject({
      legion: { legionId: missionId, status: "finished", outcome: "cancelled" },
    });
    const missionOverview = await client.callTool({
      name: "marshai_mission",
      arguments: { action: "overview", legion_id: missionId },
    });
    expect(JSON.parse((missionOverview.content[0] as { text: string }).text)).toMatchObject({
      legion: { status: "finished", outcome: "cancelled" },
      progressPct: 0,
      stalls: [],
    });
  });

  it("accepts view='commanders' in marshai_dashboard MCP schema and defaults wargame_judge waitMs to 0", async () => {
    const home = makeTempDir("marshai-ui-109-");
    const judgeWargame = vi.fn(async () => ({
      status: "running" as const,
      legion_id: "wg_1",
      task_ids: ["tsk_judge_1"],
    }));
    const service = new MarshaiDashboardService({
      mode: "mcp",
      marshaiHome: home,
      runtimeInfoFn: inspectServerRuntime,
      legionEngine: {
        getSessionContext: () => ({ role: "commander" }),
        judgeWargame,
      } as unknown as LegionEngine,
    });
    const server = new McpServer({ name: "dashboard-109", version: "1" });
    registerDashboardMcpApp(server, service);
    const client = new Client({ name: "ui-test-109", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      const tools = await client.listTools();
      const dashTool = tools.tools.find((t) => t.name === "marshai_dashboard");
      const viewSchema = (dashTool?.inputSchema?.properties as Record<string, { enum?: string[] }> | undefined)?.view;
      expect(viewSchema?.enum).toContain("commanders");

      const res = await client.callTool({ name: "marshai_dashboard", arguments: { view: "commanders" } });
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent?.initial_view).toBe("commanders");

      const judgeRes = await client.callTool({
        name: "marshai_app_legion_action",
        arguments: { action: "wargame_judge", legion_id: "wg_1" },
      });
      expect(judgeRes.isError).toBeUndefined();
      expect(judgeWargame).toHaveBeenCalledWith(expect.objectContaining({ legionId: "wg_1", waitMs: 0 }));
      expect(judgeRes.structuredContent).toMatchObject({
        ok: true,
        action: "wargame_judge",
        status: "running",
        legion_id: "wg_1",
        task_ids: ["tsk_judge_1"],
      });

      await service.runLegionAction({ action: "wargame_judge", legion_id: "wg_1", wait_ms: 5000 });
      expect(judgeWargame).toHaveBeenLastCalledWith(expect.objectContaining({ legionId: "wg_1", waitMs: 5000 }));
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("keeps Antigravity Sidecar /api/legion/raw allowlist in exact sync with LEGION_RAW_FILES", async () => {
    const sidecarMod = await import("../plugins/antigravity/sidecars/dashboard/main.mjs");
    expect([...(sidecarMod.VALID_LEGION_RAW ?? [])].sort()).toEqual([...LEGION_RAW_FILES].sort());

    const getLegionRaw = vi.fn((legionId: string, file: string) => ({
      legion_id: legionId,
      file,
      exists: true,
      bytes: 2,
      truncated: false,
      content: "{}",
    }));
    const routes = sidecarMod.buildRouteHandlers({ getLegionRaw });
    const rawRoute = routes.find((r: { path: string }) => r.path === "/api/legion/raw");
    expect(rawRoute).toBeDefined();
    for (const file of LEGION_RAW_FILES) {
      expect(rawRoute.handler({ legion_id: "wg_1", file })).toMatchObject({ legion_id: "wg_1", file });
    }
    expect(() => rawRoute.handler({ legion_id: "wg_1", file: "secret" })).toThrow(/Invalid legion raw file/);
  });

  it("blocks path traversal and symlink escapes in safe-fs helpers", () => {
    const home = makeTempDir("marshai-safe-home-");
    const outside = makeTempDir("marshai-safe-outside-");
    const secret = path.join(outside, "secret.txt");
    fs.writeFileSync(secret, "top-secret", "utf8");

    expect(() => assertSafeTaskId("../escape")).toThrow(/Invalid task_id/);
    expect(() => assertSafeTaskId("a/b")).toThrow(/Invalid task_id/);
    expect(() => assertSafeTaskId("tsk\0bad")).toThrow(/Invalid task_id/);

    const taskDir = path.join(home, "tasks", "tsk_symlink_test");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.symlinkSync(secret, path.join(taskDir, "output.log"));
    expect(resolveSafeTaskFile("tsk_symlink_test", "output.log", home)).toBeNull();

    const outsideDir = path.join(outside, "fake_task");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(home, "tasks", "tsk_dir_sym"));
    expect(() => resolveSafeTaskFile("tsk_dir_sym", "output.log", home)).toThrow(/Refusing symlink/);
  });

  it("encodes package icon-dark.svg and icon-light.svg as inline MCP data URIs and falls back cleanly when assets dir is absent", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const expectedDark = fs.readFileSync(path.join(repoRoot, "assets", "icon-dark.svg"), "utf8");
    const expectedLight = fs.readFileSync(path.join(repoRoot, "assets", "icon-light.svg"), "utf8");

    const icons = getMarshaiMcpIcons();
    expect(icons).toHaveLength(2);
    const decode = (src: string) => {
      const prefix = "data:image/svg+xml;base64,";
      expect(src.startsWith(prefix)).toBe(true);
      return Buffer.from(src.slice(prefix.length), "base64").toString("utf8");
    };
    expect(decode(icons[0]!.src)).toBe(expectedDark);
    expect(decode(icons[1]!.src)).toBe(expectedLight);

    // Defensive copy check
    icons[0]!.sizes.push("64x64");
    expect(getMarshaiMcpIcons()[0]!.sizes).toEqual(["any"]);

    // Rejects leaf symlinks, symlinked asset directories, and non-directory entries (ENOTDIR)
    // using a distinct external SVG fixture so fallback vs symlink-follow is unambiguously tested.
    const outsideDir = makeTempDir("marshai-outside-assets-");
    const externalSvg = '<svg id="external-untrusted" xmlns="http://www.w3.org/2000/svg"></svg>\n';
    fs.writeFileSync(path.join(outsideDir, "icon-dark.svg"), externalSvg, "utf8");
    fs.writeFileSync(path.join(outsideDir, "icon-light.svg"), externalSvg, "utf8");

    const leafSymDir = makeTempDir("marshai-leaf-sym-");
    fs.symlinkSync(path.join(outsideDir, "icon-dark.svg"), path.join(leafSymDir, "icon-dark.svg"));
    const leafFallback = buildMarshaiMcpIcons([leafSymDir]);
    expect(decode(leafFallback[0]!.src)).toBe(expectedDark);
    expect(decode(leafFallback[0]!.src)).not.toContain("external-untrusted");

    const parentTmp = makeTempDir("marshai-dir-sym-");
    const symAssetsDir = path.join(parentTmp, "assets");
    fs.symlinkSync(outsideDir, symAssetsDir);
    const dirSymFallback = buildMarshaiMcpIcons([symAssetsDir]);
    expect(decode(dirSymFallback[0]!.src)).toBe(expectedDark);
    expect(decode(dirSymFallback[1]!.src)).toBe(expectedLight);

    const fileAsDir = path.join(parentTmp, "not-a-dir");
    fs.writeFileSync(fileAsDir, "plain file", "utf8");
    const enotdirFallback = buildMarshaiMcpIcons([fileAsDir]);
    expect(decode(enotdirFallback[0]!.src)).toBe(expectedDark);
    expect(decode(enotdirFallback[1]!.src)).toBe(expectedLight);
  });
});
