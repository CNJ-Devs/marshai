import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import type { ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ElicitRequestSchema,
  ErrorCode,
  ListRootsRequestSchema,
  LoggingMessageNotificationSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { toolProgressCallback, WorkspaceRootsTracker } from "../src/hosts/primitives.js";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import { saveTask } from "../src/store.js";
import type { SpawnFn, TaskRecord } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-primitives-"): string {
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

function makeFakeSpawn(summary = "Done"): SpawnFn {
  return (_cmd, args) => {
    const child = new FakeChildProcess();
    const outIdx = args.indexOf("-o");
    const outputPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
    child.stdin.resume();
    child.stdin.on("end", () => {
      child.stdout.write('{"thread_id":"ses_prim_1"}\n');
      if (outputPath) {
        fs.writeFileSync(
          outputPath,
          JSON.stringify({
            status: "completed",
            summary,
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
      child.emit("close", 0);
    });
    return child as unknown as ChildProcess;
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Universal MCP Spec Primitives (PR #24)", () => {
  it("reports only increasing progress for a subscribed SDK request without forwarding task state", () => {
    const sendNotification = vi.fn().mockRejectedValue(new Error("disconnected"));
    expect(toolProgressCallback({ sendNotification })).toBeUndefined();
    for (const progressToken of [0, "board"]) {
      const report = toolProgressCallback({ _meta: { progressToken }, sendNotification })!;
      const event = { progress: 1, message: "Working", taskId: "private", elapsedMs: 12 };
      report(event);
      report(event);
      report({ progress: 0 });
      report({ progress: Infinity });
      report({ progress: 2, message: "Done" });
      expect(sendNotification.mock.calls).toEqual([
        [{ method: "notifications/progress", params: { progressToken, progress: 1, message: "Working" } }],
        [{ method: "notifications/progress", params: { progressToken, progress: 2, message: "Done" } }],
      ]);
      sendNotification.mockClear();
    }
  });

  it("registers truthful Tool Annotations on all model-facing and app-only tools", async () => {
    const home = makeTempDir();
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const server = createMarshaiServer({ marshaiHome: home, configPath });
    const client = new Client({ name: "annotations-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(21);

    for (const tool of tools) {
      expect(tool.annotations, `missing annotations on ${tool.name}`).toBeDefined();
    }

    const byName = new Map(tools.map((t) => [t.name, t.annotations]));
    expect(byName.get("marshai_list")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("marshai_status")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.get("marshai_dashboard")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.get("marshai_review")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(byName.get("marshai_run")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(byName.get("marshai_cancel")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("marshai_board")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    });
    expect(byName.get("marshai_app_tasks")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.get("marshai_app_cancel")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });

    await client.close();
    await server.close();
  });

  it("exposes Prompts with autocompletions and Context-Firewall-safe Resources & Templates", async () => {
    const home = makeTempDir();
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = getDefaultConfig();
    cfg.executors.codex.env = { SUPER_SECRET_TOKEN: "top-secret-value-do-not-leak" };
    saveConfig(cfg, configPath);

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: makeFakeSpawn(),
    });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    const created = engine.createLegion({
      title: "Alpha Audit",
      goal: "Verify universal resources",
      cwd: repo,
    });

    const taskId = "tsk_20261228T000001Z_a1b2c3";
    const taskRecord: TaskRecord = {
      taskId,
      kind: "run",
      executor: "codex",
      adapter: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      cwd: repo,
      status: "running",
      createdAt: "2026-12-28T00:00:01.000Z",
      updatedAt: "2026-12-28T00:00:02.000Z",
      logPath: path.join(home, "tasks", taskId, "output.log"),
      outputPath: path.join(home, "tasks", taskId, "last-message.txt"),
      rawLastMessage: "HUGE_RAW_SECRET_PAYLOAD_SHOULD_NOT_BE_IN_RESOURCE",
      sessionOwner: {
        command: "codex",
        env: { SESSION_SECRET: "must-not-leak" },
      },
      promptPreview: "Implement universal primitives",
    };
    saveTask(taskRecord, home);

    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "primitives-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    // 1. Prompts + completions
    const { prompts } = await client.listPrompts();
    const promptNames = prompts.map((p) => p.name).sort();
    expect(promptNames).toEqual([
      "marshai_open_dashboard",
      "marshai_parallel_audit",
      "marshai_review_changes",
      "marshai_start_legion",
    ]);

    const promptRes = await client.getPrompt({
      name: "marshai_open_dashboard",
      arguments: { view: "legions", legion_id: created.legion.legionId },
    });
    const promptText = (promptRes.messages[0]?.content as { text: string }).text;
    expect(promptText).toContain("marshai_dashboard");
    expect(promptText).toContain(created.legion.legionId);

    const viewComp = await client.complete({
      ref: { type: "ref/prompt", name: "marshai_open_dashboard" },
      argument: { name: "view", value: "leg" },
    });
    expect(viewComp.completion.values).toEqual(["legions"]);

    const execComp = await client.complete({
      ref: { type: "ref/prompt", name: "marshai_start_legion" },
      argument: { name: "executor", value: "cod" },
    });
    expect(execComp.completion.values).toContain("codex");

    // 2. Static resources + redaction checks
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain("ui://marshai/dashboard.html");
    expect(uris).toContain("marshai://tasks/active");
    expect(uris).toContain("marshai://legions/active");
    expect(uris).toContain("marshai://executors");
    expect(uris).toContain(`marshai://tasks/${taskId}`);
    expect(uris).toContain(`marshai://legions/${created.legion.legionId}`);

    const execResource = await client.readResource({ uri: "marshai://executors" });
    const execText = (execResource.contents[0] as { text: string }).text;
    expect(execText).not.toContain("top-secret-value-do-not-leak");
    expect(execText).not.toContain("SUPER_SECRET_TOKEN");
    expect(JSON.parse(execText).default_executor).toBe("codex");

    const activeTasksRes = await client.readResource({ uri: "marshai://tasks/active" });
    const activeTasksText = (activeTasksRes.contents[0] as { text: string }).text;
    expect(activeTasksText).not.toContain("HUGE_RAW_SECRET_PAYLOAD_SHOULD_NOT_BE_IN_RESOURCE");
    expect(activeTasksText).not.toContain("must-not-leak");
    const activeTasksJson = JSON.parse(activeTasksText) as {
      status_counts: { running: number };
      active_tasks: Array<{ task_id: string }>;
    };
    expect(activeTasksJson.status_counts.running).toBe(1);
    expect(activeTasksJson.active_tasks[0]?.task_id).toBe(taskId);

    // 3. ResourceTemplates + completions + symlink/traversal containment
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
      "marshai://legions/{legion_id}",
      "marshai://tasks/{task_id}",
    ]);

    const taskTemplateComp = await client.complete({
      ref: { type: "ref/resource", uri: "marshai://tasks/{task_id}" },
      argument: { name: "task_id", value: "tsk_2026" },
    });
    expect(taskTemplateComp.completion.values).toContain(taskId);

    const taskRes = await client.readResource({ uri: `marshai://tasks/${taskId}` });
    const taskResText = (taskRes.contents[0] as { text: string }).text;
    expect(taskResText).not.toContain("HUGE_RAW_SECRET_PAYLOAD_SHOULD_NOT_BE_IN_RESOURCE");
    expect(taskResText).not.toContain("must-not-leak");
    expect(JSON.parse(taskResText).task_id).toBe(taskId);

    const legionRes = await client.readResource({
      uri: `marshai://legions/${created.legion.legionId}`,
    });
    const legionJson = JSON.parse((legionRes.contents[0] as { text: string }).text) as {
      legion: { legion_id: string; title: string };
    };
    expect(legionJson.legion.legion_id).toBe(created.legion.legionId);
    expect(legionJson.legion.title).toBe("Alpha Audit");

    // Traversal must be rejected
    await expect(
      client.readResource({ uri: "marshai://tasks/..%2F..%2Fconfig.json" })
    ).rejects.toThrow(/Invalid task_id/i);

    // Symlink escape inside tasks/ must be rejected on template read, tasks/active, resources/list, and completions
    const outsideMeta = path.join(repo, "outside-meta.json");
    fs.writeFileSync(
      outsideMeta,
      JSON.stringify({ ...taskRecord, taskId: "tsk_symlink_escape", promptPreview: "LEAKED_OUTSIDE_META" }),
      "utf8"
    );
    const evilDir = path.join(home, "tasks", "tsk_symlink_escape");
    fs.mkdirSync(evilDir, { recursive: true });
    fs.symlinkSync(outsideMeta, path.join(evilDir, "meta.json"));

    await expect(
      client.readResource({ uri: "marshai://tasks/tsk_symlink_escape" })
    ).rejects.toThrow(/Task not found/i);

    const activeAfterSymlink = await client.readResource({ uri: "marshai://tasks/active" });
    const activeAfterText = (activeAfterSymlink.contents[0] as { text: string }).text;
    expect(activeAfterText).not.toContain("tsk_symlink_escape");
    expect(activeAfterText).not.toContain("LEAKED_OUTSIDE_META");

    const listedAfterSymlink = await client.listResources();
    expect(listedAfterSymlink.resources.map((r) => r.uri)).not.toContain(
      "marshai://tasks/tsk_symlink_escape"
    );

    const compAfterSymlink = await client.complete({
      ref: { type: "ref/resource", uri: "marshai://tasks/{task_id}" },
      argument: { name: "task_id", value: "tsk_symlink" },
    });
    expect(compAfterSymlink.completion.values).not.toContain("tsk_symlink_escape");

    // Legion traversal & symlink containment + corrupt members.json isolation
    await expect(
      client.readResource({ uri: "marshai://legions/..%2F..%2Fetc" })
    ).rejects.toThrow(/Invalid legion_id/i);

    const outsideLegionDir = makeTempDir("marshai-outside-legion-");
    fs.symlinkSync(outsideLegionDir, path.join(home, "legions", "lgn_symlink_escape"));
    await expect(
      client.readResource({ uri: "marshai://legions/lgn_symlink_escape" })
    ).rejects.toThrow(/symlink/i);

    // Corrupt members.json in one legion must not crash marshai://legions/active
    fs.writeFileSync(
      path.join(home, "legions", created.legion.legionId, "members.json"),
      "{not-valid-json",
      "utf8"
    );
    const legionsActiveRes = await client.readResource({ uri: "marshai://legions/active" });
    const legionsActiveJson = JSON.parse(
      (legionsActiveRes.contents[0] as { text: string }).text
    ) as { active_legions: Array<{ legion_id: string; members_unreadable?: boolean }> };
    expect(legionsActiveJson.active_legions[0]?.legion_id).toBe(created.legion.legionId);
    expect(legionsActiveJson.active_legions[0]?.members_unreadable).toBe(true);

    await client.close();
    await server.close();
  });

  it("tracks MCP Roots via roots/list and updates dynamically on notifications/roots/list_changed", async () => {
    const home = makeTempDir();
    const repoA = makeTempDir("marshai-root-a-");
    const repoB = makeTempDir("marshai-root-b-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    let currentRoots = [{ uri: pathToFileURL(repoA).href, name: "repoA" }];

    const server = createMarshaiServer({ marshaiHome: home, configPath });
    const client = new Client(
      { name: "roots-client", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } }
    );
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: currentRoots,
    }));

    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const list1 = await client.callTool({ name: "marshai_list", arguments: {} });
    const data1 = JSON.parse((list1.content[0] as { text: string }).text) as {
      detected_roots: string[];
    };
    expect(data1.detected_roots).toEqual([path.resolve(repoA)]);

    // Prompt defaults cwd to the first detected root when omitted or blank whitespace
    const prompt = await client.getPrompt({
      name: "marshai_start_legion",
      arguments: { goal: "Ship PR 24", cwd: "   " },
    });
    expect((prompt.messages[0]?.content as { text: string }).text).toContain(
      path.resolve(repoA)
    );

    // Update roots (including duplicate & malformed file:// URI) and notify server
    currentRoots = [
      { uri: pathToFileURL(repoB).href, name: "repoB" },
      { uri: pathToFileURL(repoB).href, name: "repoB-dup" },
      { uri: "file://%ZZ-invalid", name: "malformed" },
    ];
    await client.sendRootsListChanged();

    // Give notification handler a tick to finish refreshing
    await new Promise((r) => setTimeout(r, 40));

    const list2 = await client.callTool({ name: "marshai_list", arguments: {} });
    const data2 = JSON.parse((list2.content[0] as { text: string }).text) as {
      detected_roots: string[];
    };
    expect(data2.detected_roots).toEqual([path.resolve(repoB)]);

    await client.close();
    await server.close();
  });

  it("emits Context-Firewall-safe MCP logging notifications on task lifecycle events", async () => {
    const home = makeTempDir();
    const repo = makeTempDir("marshai-log-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: makeFakeSpawn("Logged ok"),
    });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "logging-client", version: "1.0.0" });

    const logs: Array<{ level: string; logger?: string; data: unknown }> = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
      logs.push({ level: n.params.level, logger: n.params.logger, data: n.params.data });
    });

    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const res = await client.callTool({
      name: "marshai_run",
      arguments: {
        cwd: repo,
        prompt: "SECRET_PROMPT_DO_NOT_LOG_12345",
        wait_ms: 5000,
      },
    });
    expect(res.isError).not.toBe(true);

    await new Promise((r) => setTimeout(r, 30));
    expect(logs.length).toBeGreaterThanOrEqual(1);
    const runLog = logs.find((entry) => entry.logger === "marshai.runner");
    expect(runLog).toBeDefined();
    expect(JSON.stringify(runLog?.data)).not.toContain("SECRET_PROMPT_DO_NOT_LOG_12345");
    expect((runLog?.data as { event?: string; status?: string }).event).toBe("marshai_run");
    expect((runLog?.data as { status?: string }).status).toBe("completed");

    await client.close();
    await server.close();
  });

  it("gates danger-full-access and force kill via MCP Elicitations when supported, and falls back cleanly when unsupported", async () => {
    const home = makeTempDir();
    const repo = makeTempDir("marshai-elicit-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    let spawnCount = 0;
    const countingSpawn: SpawnFn = (cmd, args, opts) => {
      spawnCount += 1;
      return makeFakeSpawn("Approved")(cmd, args, opts);
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: countingSpawn });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client(
      { name: "elicit-client", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } }
    );

    let nextElicitResponse: { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> } = {
      action: "decline",
    };
    const elicitPrompts: string[] = [];
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicitPrompts.push(req.params.message);
      return nextElicitResponse;
    });

    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    // 1. Decline danger-full-access → blocked before spawning!
    const denied = await client.callTool({
      name: "marshai_run",
      arguments: {
        cwd: repo,
        prompt: "High risk task",
        sandbox: "danger-full-access",
        wait_ms: 5000,
      },
    });
    expect(denied.isError).toBe(true);
    expect(spawnCount).toBe(0);
    expect(elicitPrompts.at(-1)).toContain("danger-full-access");

    // 2. Accept with confirm: false → still fails closed!
    nextElicitResponse = { action: "accept", content: { confirm: false } };
    const unconfirmed = await client.callTool({
      name: "marshai_run",
      arguments: {
        cwd: repo,
        prompt: "High risk task",
        sandbox: "danger-full-access",
        wait_ms: 5000,
      },
    });
    expect(unconfirmed.isError).toBe(true);
    expect(spawnCount).toBe(0);

    // 3. Accept with confirm: true → executes normally!
    nextElicitResponse = { action: "accept", content: { confirm: true } };
    const approved = await client.callTool({
      name: "marshai_run",
      arguments: {
        cwd: repo,
        prompt: "High risk task",
        sandbox: "danger-full-access",
        wait_ms: 5000,
      },
    });
    expect(approved.isError).not.toBe(true);
    expect(spawnCount).toBe(1);

    // 4. Legion force kill decline → blocked before mutating!
    const createdRes = await client.callTool({
      name: "marshai_mission",
      arguments: { action: "create", title: "Guard Test", cwd: repo },
    });
    const legionId = JSON.parse((createdRes.content[0] as { text: string }).text).legion.legionId as string;

    nextElicitResponse = { action: "cancel" };
    const killBlocked = await client.callTool({
      name: "marshai_mission",
      arguments: { action: "kill", legion_id: legionId, name: "worker-1", force: true },
    });
    expect(killBlocked.isError).toBe(true);
    expect((killBlocked.content[0] as { text: string }).text).toContain("not approved");

    await client.close();
    await server.close();

    // 5. Client WITHOUT elicitation capability → backward-compatible pass-through
    const server2 = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const legacyClient = new Client({ name: "legacy-client", version: "1.0.0" });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([server2.connect(st2), legacyClient.connect(ct2)]);

    const legacyRun = await legacyClient.callTool({
      name: "marshai_run",
      arguments: {
        cwd: repo,
        prompt: "Legacy high risk task",
        sandbox: "danger-full-access",
        wait_ms: 5000,
      },
    });
    expect(legacyRun.isError).not.toBe(true);
    expect(spawnCount).toBe(2);

    await legacyClient.close();
    await server2.close();
  });

  it("handles URL-only elicitation, hostFeatures.elicitations=false, profile-level danger-full-access, legion add gating, and MethodNotFound vs error", async () => {
    const home = makeTempDir();
    const repo = makeTempDir("marshai-elicit-edge-");
    const configPath = path.join(home, "config.json");
    const cfg = getDefaultConfig();
    cfg.executors.codex.sandbox = "danger-full-access";
    saveConfig(cfg, configPath);

    let spawnCount = 0;
    const countingSpawn: SpawnFn = (cmd, args, opts) => {
      spawnCount += 1;
      return makeFakeSpawn("Ok")(cmd, args, opts);
    };

    // 1. URL-only elicitation client must NOT be bricked (skips form elicitation)
    const runner1 = new TaskRunner({ marshaiHome: home, configPath, spawnFn: countingSpawn });
    const serverUrlOnly = createMarshaiServer({ marshaiHome: home, configPath, runner: runner1 });
    const urlOnlyClient = new Client(
      { name: "url-elicit-client", version: "1.0.0" },
      { capabilities: { elicitation: { url: {} } } }
    );
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    await Promise.all([serverUrlOnly.connect(st1), urlOnlyClient.connect(ct1)]);

    const urlRun = await urlOnlyClient.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "URL-only client run", sandbox: "danger-full-access", wait_ms: 5000 },
    });
    expect(urlRun.isError).not.toBe(true);
    expect(spawnCount).toBe(1);
    await urlOnlyClient.close();
    await serverUrlOnly.close();

    // 2. Profile-level danger-full-access (without explicit sandbox arg) + legion add gating + MethodNotFound fallback vs fail-closed
    const runner2 = new TaskRunner({ marshaiHome: home, configPath, spawnFn: countingSpawn });
    const serverForm = createMarshaiServer({ marshaiHome: home, configPath, runner: runner2 });
    const formClient = new Client(
      { name: "form-elicit-client", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } }
    );
    let mode: "decline" | "method-not-found" | "internal-error" = "decline";
    formClient.setRequestHandler(ElicitRequestSchema, async () => {
      if (mode === "method-not-found") {
        throw new McpError(ErrorCode.MethodNotFound, "not implemented");
      }
      if (mode === "internal-error") {
        throw new Error("transport exploded");
      }
      return { action: "decline" as const };
    });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([serverForm.connect(st2), formClient.connect(ct2)]);

    // Profile default sandbox="danger-full-access" must trigger elicitation even without args.sandbox
    const profileBlocked = await formClient.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Profile danger run", wait_ms: 5000 },
    });
    expect(profileBlocked.isError).toBe(true);
    expect(spawnCount).toBe(1);

    // Legion add with danger-full-access must also gate via elicitation
    const createdRes = await formClient.callTool({
      name: "marshai_mission",
      arguments: { action: "create", title: "Add Gate", cwd: repo },
    });
    const legionId = JSON.parse((createdRes.content[0] as { text: string }).text).legion.legionId as string;
    const addBlocked = await formClient.callTool({
      name: "marshai_mission",
      arguments: {
        action: "add",
        legion_id: legionId,
        name: "coder",
        brief: "Work",
        sandbox: "danger-full-access",
      },
    });
    expect(addBlocked.isError).toBe(true);
    expect(spawnCount).toBe(1);

    // Non-MethodNotFound error fails closed
    mode = "internal-error";
    const errBlocked = await formClient.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Fail closed on error", sandbox: "danger-full-access", wait_ms: 5000 },
    });
    expect(errBlocked.isError).toBe(true);
    expect(spawnCount).toBe(1);

    // MethodNotFound falls back cleanly
    mode = "method-not-found";
    const mnfPassed = await formClient.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "MNF pass-through", sandbox: "danger-full-access", wait_ms: 5000 },
    });
    expect(mnfPassed.isError).not.toBe(true);
    expect(spawnCount).toBe(2);

    // Config opt-out hostFeatures.elicitations = false skips elicitation
    mode = "decline";
    cfg.hostFeatures = { elicitations: false };
    saveConfig(cfg, configPath);
    const optOutPassed = await formClient.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Opt-out run", sandbox: "danger-full-access", wait_ms: 5000 },
    });
    expect(optOutPassed.isError).not.toBe(true);
    expect(spawnCount).toBe(3);

    await formClient.close();
    await serverForm.close();
  });

  it("prevents out-of-order WorkspaceRootsTracker.refresh() responses from overwriting newer roots", async () => {
    const repoA = makeTempDir("marshai-race-a-");
    const repoB = makeTempDir("marshai-race-b-");
    let resolveFirst!: (value: { roots: Array<{ uri: string }> }) => void;
    let resolveSecond!: (value: { roots: Array<{ uri: string }> }) => void;
    let calls = 0;

    const fakeServer = {
      isConnected: () => true,
      server: {
        oninitialized: undefined as (() => void) | undefined,
        setNotificationHandler: () => undefined,
        getClientCapabilities: () => ({ roots: { listChanged: true } }),
        listRoots: () => {
          calls += 1;
          if (calls === 1) {
            return new Promise<{ roots: Array<{ uri: string }> }>((r) => {
              resolveFirst = r;
            });
          }
          return new Promise<{ roots: Array<{ uri: string }> }>((r) => {
            resolveSecond = r;
          });
        },
      },
    };

    const tracker = new WorkspaceRootsTracker(
      fakeServer as unknown as Parameters<typeof WorkspaceRootsTracker.prototype.refresh>[0] extends never
        ? never
        : import("@modelcontextprotocol/sdk/server/mcp.js").McpServer,
      () => ({ capabilities: { roots: { listChanged: true } } })
    );

    const p1 = tracker.refresh();
    const p2 = tracker.refresh();

    // Newer response (#2) resolves FIRST with repoB
    resolveSecond({ roots: [{ uri: pathToFileURL(repoB).href }] });
    await p2;
    expect(tracker.getRoots()).toEqual([path.resolve(repoB)]);

    // Older response (#1) resolves SECOND with stale repoA — MUST NOT overwrite repoB!
    resolveFirst({ roots: [{ uri: pathToFileURL(repoA).href }] });
    await p1;
    expect(tracker.getRoots()).toEqual([path.resolve(repoB)]);
  });

  it("respects logging/setLevel filtering and skips prompts/data resources in dashboardOnly mode", async () => {
    const home = makeTempDir();
    const repo = makeTempDir("marshai-dashonly-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    // 1. logging/setLevel filters out info logs when level is set to error
    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: makeFakeSpawn() });
    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client({ name: "loglevel-client", version: "1.0.0" });
    const logs: Array<{ level: string }> = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
      logs.push({ level: n.params.level });
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    await client.setLoggingLevel("error");
    await client.callTool({
      name: "marshai_run",
      arguments: { cwd: repo, prompt: "Quiet run", wait_ms: 5000 },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(logs).toEqual([]);
    await client.close();
    await server.close();

    // 2. dashboardOnly mode only exposes dashboard UI resource & tools (no prompts / data resources / roots request)
    let listRootsCalled = false;
    const dashServer = createMarshaiServer({ marshaiHome: home, configPath, dashboardOnly: true });
    const dashClient = new Client(
      { name: "dash-only-client", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } }
    );
    dashClient.setRequestHandler(ListRootsRequestSchema, async () => {
      listRootsCalled = true;
      return { roots: [] };
    });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await Promise.all([dashServer.connect(st2), dashClient.connect(ct2)]);

    const { resources } = await dashClient.listResources();
    expect(resources.map((r) => r.uri)).toEqual(["ui://marshai/dashboard.html"]);
    expect(dashClient.getServerCapabilities()?.prompts).toBeUndefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(listRootsCalled).toBe(false);

    await dashClient.close();
    await dashServer.close();
  });
});
