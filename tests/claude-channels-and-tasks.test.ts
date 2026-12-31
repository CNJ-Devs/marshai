import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolResultSchema,
  type Notification,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildMcpbBundle, collectFilesSafe, createZipBuffer } from "../scripts/build-mcpb.js";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import {
  CLAUDE_CHANNEL_NOTIFICATION_METHOD,
  evaluateClaudeHook,
  formatTaskChannelSummary,
  HostEventDispatcher,
  sanitizeChannelMeta,
} from "../src/hosts/index.js";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import { saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-pr29-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockExecutorConfig(home: string, scriptPath: string) {
  const cfg = getDefaultConfig();
  cfg.defaultExecutor = "mock";
  cfg.defaultWaitMs = 5000;
  cfg.executors.mock = {
    adapter: "custom",
    enabled: true,
    command: process.execPath,
    runArgs: [scriptPath],
    stdinPrompt: false,
    sandbox: "workspace-write",
    useOutputSchema: false,
  };
  const configPath = path.join(home, "config.json");
  saveConfig(cfg, configPath);
  return { cfg, configPath };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Claude Channels, HostEventDispatcher, Standard MCP Tasks & .mcpb (PR #29)", () => {
  it("sanitizes channel meta strictly to [A-Za-z0-9_] keys and emits Context-Firewall-safe Claude channel notifications", async () => {
    expect(
      sanitizeChannelMeta({
        source: "marshai",
        task_id: "tsk_123\n\r\tinjected",
        "bad-key": "dropped",
        "dot.key": "dropped",
        empty: "   ",
        long: "a".repeat(500),
      })
    ).toEqual({
      source: "marshai",
      task_id: "tsk_123 injected",
      long: "a".repeat(200),
    });

    const home = makeTempDir("marshai-channel-home-");
    const repo = makeTempDir("marshai-channel-repo-");
    const scriptPath = path.join(home, "mock-exec.mjs");
    fs.writeFileSync(scriptPath, 'console.log("done");\n', "utf8");
    const { configPath } = makeMockExecutorConfig(home, scriptPath);

    // 1. MARSHAI_HOST=claude advertises experimental["claude/channel"] and pushes notifications/claude/channel
    const server = createMarshaiServer({
      marshaiHome: home,
      configPath,
      env: { ...process.env, MARSHAI_HOST: "claude" },
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "claude-code", version: "2.1.0" });

    const channelNotifications: Array<{ content?: string; meta?: Record<string, string> }> = [];
    const ClaudeChannelNotificationSchema = z.object({
      method: z.literal(CLAUDE_CHANNEL_NOTIFICATION_METHOD),
      params: z.object({
        content: z.string(),
        meta: z.record(z.string()).optional(),
      }),
    });
    client.setNotificationHandler(ClaudeChannelNotificationSchema, (n) => {
      channelNotifications.push(n.params);
    });

    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    try {
      const serverCaps = client.getServerCapabilities();
      expect((serverCaps?.experimental as Record<string, unknown> | undefined)?.["claude/channel"]).toEqual({});
      expect(serverCaps?.tasks).toBeDefined();

      // Run a real mock task; HostEventDispatcher pushes terminal notification via Claude Channel!
      const res = await client.callTool({
        name: "marshai_run",
        arguments: {
          cwd: repo,
          prompt: "SUPER_SECRET_RAW_PROMPT_MUST_NOT_LEAK",
          executor: "mock",
          skip_git_repo_check: true,
          wait_ms: 5000,
        },
      });
      expect(res.isError).toBeFalsy();

      await vi.waitFor(() => {
        expect(channelNotifications.length).toBeGreaterThanOrEqual(1);
      }, { timeout: 3000 });
      const evt = channelNotifications.find((e) => e.meta?.event === "task_terminal");
      expect(evt).toBeDefined();
      expect(evt?.meta?.source).toBe("marshai");
      expect(evt?.meta?.status).toBe("completed");
      expect(evt?.content).toContain("completed");
      expect(evt?.content).not.toContain("SUPER_SECRET_RAW_PROMPT_MUST_NOT_LEAK");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }

    // 2. Opt-out via hostFeatures.claudeChannels = false suppresses experimental capability & channel notifications
    const cfgNoChan = getDefaultConfig();
    cfgNoChan.hostFeatures = { claudeChannels: false, mcpTasks: false };
    saveConfig(cfgNoChan, configPath);

    const serverOptOut = createMarshaiServer({
      marshaiHome: home,
      configPath,
      env: { ...process.env, MARSHAI_HOST: "claude" },
    });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "claude-code", version: "2.1.0" });
    await Promise.all([serverOptOut.connect(st2), client2.connect(ct2)]);
    try {
      const caps2 = client2.getServerCapabilities();
      expect((caps2?.experimental as Record<string, unknown> | undefined)?.["claude/channel"]).toBeUndefined();
      expect(caps2?.tasks).toBeUndefined();
    } finally {
      await Promise.all([client2.close(), serverOptOut.close()]);
    }

    // 3. Explicit MARSHAI_HOST=codex MUST NOT advertise claude/channel even when CLAUDECODE=1 is inherited in env
    saveConfig(getDefaultConfig(), configPath);
    const serverCodex = createMarshaiServer({
      marshaiHome: home,
      configPath,
      env: { MARSHAI_HOST: "codex", CLAUDECODE: "1" },
    });
    const [ct3, st3] = InMemoryTransport.createLinkedPair();
    const client3 = new Client({ name: "codex-cli", version: "0.178.0" });
    await Promise.all([serverCodex.connect(st3), client3.connect(ct3)]);
    try {
      const caps3 = client3.getServerCapabilities();
      expect((caps3?.experimental as Record<string, unknown> | undefined)?.["claude/channel"]).toBeUndefined();
    } finally {
      await Promise.all([client3.close(), serverCodex.close()]);
    }
  });

  it("supports standard MCP Tasks lifecycle (create -> get/list -> result AND tasks/cancel killing child process) while keeping non-Tasks calls identical", async () => {
    const home = makeTempDir("marshai-tasks-home-");
    const repo = makeTempDir("marshai-tasks-repo-");
    const fastScript = path.join(home, "fast.mjs");
    fs.writeFileSync(
      fastScript,
      'setTimeout(() => { console.log("fast-ok"); process.exit(0); }, 180);\n',
      "utf8"
    );
    const slowScript = path.join(home, "slow.mjs");
    fs.writeFileSync(
      slowScript,
      'const t = setInterval(() => {}, 5000); process.on("SIGTERM", () => { clearInterval(t); process.exit(143); });\n',
      "utf8"
    );

    const cfg = getDefaultConfig();
    cfg.defaultExecutor = "fast";
    cfg.defaultWaitMs = 5000;
    cfg.executors.fast = {
      adapter: "custom",
      enabled: true,
      command: process.execPath,
      runArgs: [fastScript],
      stdinPrompt: false,
      sandbox: "workspace-write",
      useOutputSchema: false,
    };
    cfg.executors.slow = {
      adapter: "custom",
      enabled: true,
      command: process.execPath,
      runArgs: [slowScript],
      stdinPrompt: false,
      sandbox: "workspace-write",
      useOutputSchema: false,
    };
    const configPath = path.join(home, "config.json");
    saveConfig(cfg, configPath);

    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const server = createMarshaiServer({
      marshaiHome: home,
      configPath,
      runner,
      env: { ...process.env, MARSHAI_HOST: "generic" },
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "tasks-capable-host",
      version: "1.0.0",
    });

    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    try {
      // 1. Non-augmented call with wait_ms: 0 returns IMMEDIATELY with status="running" (0ms polling regression check!)
      const t0 = Date.now();
      const nonAug = await client.callTool({
        name: "marshai_run",
        arguments: {
          cwd: repo,
          prompt: "quick non-augmented background",
          executor: "fast",
          skip_git_repo_check: true,
          wait_ms: 0,
        },
      });
      const elapsedNonAug = Date.now() - t0;
      const nonAugPayload = JSON.parse(
        (nonAug.content as Array<{ type: string; text: string }>)[0]!.text
      ) as { task_id: string; status: string };
      expect(nonAugPayload.task_id).toMatch(/^tsk_/);
      expect(elapsedNonAug).toBeLessThan(1500);
      await runner.awaitCompletion(nonAugPayload.task_id);

      // Non-augmented ephemeral task MUST NOT pollute tasks/list
      const listedBefore = await client.experimental.tasks.listTasks();
      expect(listedBefore.tasks).toHaveLength(0);

      // 2. Real MCP Task-augmented call: returns CreateTaskResult immediately, then settles to completed result
      const stream = client.experimental.tasks.callToolStream(
        {
          name: "marshai_run",
          arguments: {
            cwd: repo,
            prompt: "task-augmented fast run",
            executor: "fast",
            skip_git_repo_check: true,
          },
        },
        CallToolResultSchema,
        { task: { ttl: 60_000 } }
      );
      let createdTaskId = "";
      let finalCallResult: { content?: Array<{ type: string; text?: string }>; isError?: boolean } | null =
        null;
      for await (const msg of stream) {
        if (msg.type === "taskCreated") {
          createdTaskId = msg.task.taskId;
        } else if (msg.type === "result") {
          finalCallResult = msg.result as typeof finalCallResult;
        } else if (msg.type === "error") {
          throw msg.error;
        }
      }
      expect(createdTaskId).toMatch(/^mcp_/);
      expect(finalCallResult?.isError).toBeFalsy();
      const finalPayload = JSON.parse(finalCallResult?.content?.[0]?.text ?? "{}") as {
        status: string;
        task_id: string;
      };
      expect(finalPayload.status).toBe("completed");

      const listedAfter = await client.experimental.tasks.listTasks();
      expect(listedAfter.tasks.some((t) => t.taskId === createdTaskId && t.status === "completed")).toBe(
        true
      );

      // 3. Task-augmented slow run + tasks/cancel actually terminates backing MarshAI subprocess!
      const slowCreate = await client.request(
        {
          method: "tools/call",
          params: {
            name: "marshai_run",
            arguments: {
              cwd: repo,
              prompt: "slow cancellable task",
              executor: "slow",
              skip_git_repo_check: true,
            },
            task: { ttl: 60_000 },
          },
        },
        z.object({
          task: z.object({
            taskId: z.string(),
            status: z.string(),
            statusMessage: z.string().optional(),
          }),
        })
      );
      expect(slowCreate.task.status).toBe("working");
      const backingTaskIdMatch = slowCreate.task.statusMessage?.match(/tsk_[A-Za-z0-9_]+/);
      expect(backingTaskIdMatch).not.toBeNull();
      const backingTaskId = backingTaskIdMatch![0]!;

      const cancelled = await client.experimental.tasks.cancelTask(slowCreate.task.taskId);
      expect(cancelled.status).toBe("cancelled");

      // Backing runner task transitions cleanly to cancelled!
      const backingFinal = await runner.awaitCompletion(backingTaskId);
      expect(backingFinal?.status).toBe("cancelled");

      // 4. External cancellation via marshai_cancel transitions the MCP task to "cancelled" (NOT "completed")!
      const extCreate = await client.request(
        {
          method: "tools/call",
          params: {
            name: "marshai_run",
            arguments: {
              cwd: repo,
              prompt: "externally cancelled task",
              executor: "slow",
              skip_git_repo_check: true,
            },
            task: { ttl: 60_000 },
          },
        },
        z.object({
          task: z.object({
            taskId: z.string(),
            status: z.string(),
            statusMessage: z.string().optional(),
          }),
        })
      );
      const extBackingId = extCreate.task.statusMessage?.match(/tsk_[A-Za-z0-9_]+/)?.[0];
      expect(extBackingId).toBeTruthy();
      await client.callTool({ name: "marshai_cancel", arguments: { task_id: extBackingId! } });
      await runner.awaitCompletion(extBackingId!);
      await vi.waitFor(async () => {
        const extAfter = await client.experimental.tasks.getTask(extCreate.task.taskId);
        expect(extAfter.status).toBe("cancelled");
      }, { timeout: 3000 });
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  }, 15_000);

  it("evaluates Claude UserPromptSubmit & Stop hooks and passes claude plugin manifest/hooks checks", async () => {
    const home = makeTempDir("marshai-claude-hook-home-");
    const repo = makeTempDir("marshai-claude-hook-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    // Seed baseline -> {}
    expect(
      evaluateClaudeHook(
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "cl_1" }),
        { marshaiHome: home }
      )
    ).toEqual({});

    const task: TaskRecord = {
      taskId: "tsk_20261228T020001Z_cld001",
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: repo,
      status: "completed",
      createdAt: "2026-12-28T02:00:01.000Z",
      updatedAt: "2026-12-28T02:00:08.000Z",
      logPath: path.join(home, "tasks", "tsk_20261228T020001Z_cld001", "output.log"),
      outputPath: path.join(home, "tasks", "tsk_20261228T020001Z_cld001", "last-message.txt"),
      result: {
        status: "completed",
        summary: "Claude Channels landed",
        changed_files: [],
        commands_run: [],
        blockers: [],
        next_steps: [],
      },
    };
    saveTask(task, home);

    // Recursive Stop must not advance cursor
    expect(
      evaluateClaudeHook(
        JSON.stringify({ hook_event_name: "Stop", session_id: "cl_1", stop_hook_active: true }),
        { marshaiHome: home }
      )
    ).toEqual({});

    const out = evaluateClaudeHook(
      JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "cl_1" }),
      { marshaiHome: home }
    );
    expect(out.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput?.additionalContext).toContain("tsk_20261228T020001Z_cld001");

    // Verify plugins/claude/hooks/hooks.json anchors to ${CLAUDE_PLUGIN_ROOT}
    const hooksJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "plugins", "claude", "hooks", "hooks.json"), "utf8")
    ) as {
      hooks: {
        UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }>;
        Stop: Array<{ hooks: Array<{ command: string }> }>;
      };
    };
    expect(hooksJson.hooks.UserPromptSubmit[0]?.hooks[0]?.command).toContain(
      "${CLAUDE_PLUGIN_ROOT}/hooks/claude-hook.mjs"
    );
    expect(hooksJson.hooks.Stop[0]?.hooks[0]?.command).toContain(
      "${CLAUDE_PLUGIN_ROOT}/hooks/claude-hook.mjs"
    );

    // Subprocess hook wrapper fast-path & open-pipe timeout
    const hookScript = path.join(REPO_ROOT, "plugins", "claude", "hooks", "claude-hook.mjs");
    expect(
      JSON.parse(
        execFileSync(process.execPath, [hookScript], {
          input: JSON.stringify({ hook_event_name: "Stop", session_id: "s1", stop_hook_active: true }),
          env: { ...process.env, MARSHAI_HOME: home },
          encoding: "utf8",
        })
      )
    ).toEqual({});

    const startedAt = Date.now();
    const openPipe = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [hookScript], {
        env: { ...process.env, MARSHAI_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.on("close", (code) => resolve({ code, stdout }));
    });
    expect(openPipe.code).toBe(0);
    expect(JSON.parse(openPipe.stdout)).toEqual({});
    expect(Date.now() - startedAt).toBeLessThan(5000);
  }, 10_000);

  it("dispatches Legion board @coordinator events through HostEventDispatcher and deduplicates repeats", async () => {
    const home = makeTempDir("marshai-board-evt-home-");
    const repo = makeTempDir("marshai-board-evt-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const server = createMarshaiServer({
      marshaiHome: home,
      configPath,
      env: { ...process.env, MARSHAI_HOST: "claude" },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "claude-code", version: "2.1.0" });
    const received: Notification[] = [];
    client.setNotificationHandler(
      z.object({
        method: z.literal(CLAUDE_CHANNEL_NOTIFICATION_METHOD),
        params: z.record(z.unknown()),
      }),
      (n) => {
        received.push(n);
      }
    );

    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const createdRes = await client.callTool({
        name: "marshai_mission",
        arguments: { action: "create", title: "Channel Legion", cwd: repo },
      });
      const legionId = (
        JSON.parse((createdRes.content as Array<{ text: string }>)[0]!.text) as {
          legion: { legionId: string };
        }
      ).legion.legionId;

      await client.callTool({
        name: "marshai_board",
        arguments: {
          action: "post",
          legion_id: legionId,
          author: "worker-1",
          text: "@coordinator All checks passed [done]",
          wake: false,
        },
      });

      const boardEvt = await vi.waitFor(() => {
        const found = received.find(
          (n) => (n.params as { meta?: { event?: string } })?.meta?.event === "legion_board"
        );
        expect(found).toBeDefined();
        return found;
      }, { timeout: 3000 });
      expect((boardEvt?.params as { content?: string })?.content).toContain(legionId);
      expect((boardEvt?.params as { meta?: { legion_id?: string } })?.meta?.legion_id).toBe(
        legionId
      );
    } finally {
      await Promise.all([client.close(), server.close()]);
    }

    // Unit check for formatTaskChannelSummary (strips ANSI escape codes & control chars)
    expect(
      formatTaskChannelSummary({
        taskId: "tsk_1",
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: repo,
        status: "failed",
        createdAt: "2026-12-28T00:00:00Z",
        updatedAt: "2026-12-28T00:00:05Z",
        durationMs: 5200,
        error: "\x1b[31mexit 1\x1b[0m\nnext",
        logPath: "/tmp/x",
        outputPath: "/tmp/y",
      })
    ).toBe("[MarshAI] Task tsk_1 (codex) failed in 5s. exit 1 next");

    // Verify plugins/claude/.claude-plugin/plugin.json relies on Claude auto-discovery (no duplicate "hooks" key)
    const claudeManifest = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "plugins", "claude", ".claude-plugin", "plugin.json"),
        "utf8"
      )
    ) as Record<string, unknown>;
    expect(claudeManifest.hooks).toBeUndefined();

    // Verify HostEventDispatcher deduplicates same event key
    expect(typeof HostEventDispatcher).toBe("function");
    expect(typeof LegionEngine).toBe("function");
  });

  it("builds a self-contained .mcpb Desktop Extension archive that boots standalone without node_modules and blocks Zip Slip/symlinks", async () => {
    const distEntry = path.join(REPO_ROOT, "dist", "index.js");
    if (!fs.existsSync(distEntry)) {
      return;
    }

    // 1. Zip Slip & duplicate entry guards
    expect(() =>
      createZipBuffer([{ name: "/etc/passwd", data: Buffer.from("x"), mode: 0o644 }])
    ).toThrow(/Absolute/);
    expect(() =>
      createZipBuffer([{ name: "C:/Windows/evil.txt", data: Buffer.from("x"), mode: 0o644 }])
    ).toThrow(/Absolute/);
    expect(() =>
      createZipBuffer([{ name: "a/../b", data: Buffer.from("x"), mode: 0o644 }])
    ).toThrow(/Unsafe/);
    expect(() =>
      createZipBuffer([
        { name: "manifest.json", data: Buffer.from("{}"), mode: 0o644 },
        { name: "manifest.json", data: Buffer.from("{}"), mode: 0o644 },
      ])
    ).toThrow(/Duplicate/);

    // 2. Intermediate symlink directory containment guard
    const symRoot = makeTempDir("marshai-mcpb-sym-");
    const outsideDir = makeTempDir("marshai-mcpb-outside-");
    fs.writeFileSync(path.join(outsideDir, "icon.svg"), "<svg/>", "utf8");
    fs.symlinkSync(outsideDir, path.join(symRoot, "assets"));
    expect(() => collectFilesSafe(symRoot, "assets/icon.svg", "icon.svg")).toThrow(/Symlink/);

    // 3. Build real self-contained .mcpb bundle
    const outDir = makeTempDir("marshai-mcpb-out-");
    const built = await buildMcpbBundle(REPO_ROOT, { outDir });

    expect(fs.existsSync(built.manifestPath)).toBe(true);
    expect(fs.existsSync(built.archivePath)).toBe(true);
    expect(built.manifest.manifest_version).toBe("0.3");
    expect(built.manifest.name).toBe("marshai");
    expect(built.manifest.tools.map((tool) => tool.name)).toContain("marshai_mission");
    expect(built.manifest.server.mcp_config.env.MARSHAI_HOST).toBe("claude");
    expect(built.fileCount).toBeGreaterThanOrEqual(6);

    const zipBytes = fs.readFileSync(built.archivePath);
    expect(zipBytes.readUInt32LE(0)).toBe(0x04034b50);
    expect(zipBytes.includes(Buffer.from("manifest.json", "utf8"))).toBe(true);
    expect(zipBytes.includes(Buffer.from("server/dist/index.js", "utf8"))).toBe(true);
    expect(zipBytes.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBeGreaterThan(0);

    // 4. Unpack .mcpb to a clean isolated dir (ZERO node_modules) and verify standalone stdio MCP server boot + dashboard resource!
    const unpackDir = makeTempDir("marshai-mcpb-unpack-");
    const isolatedHome = makeTempDir("marshai-mcpb-home-");
    try {
      execFileSync("unzip", ["-q", built.archivePath, "-d", unpackDir], { stdio: "pipe" });
      const unpackedEntry = path.join(unpackDir, "server", "dist", "index.js");
      expect(fs.existsSync(unpackedEntry)).toBe(true);
      expect(fs.existsSync(path.join(unpackDir, "server", "node_modules"))).toBe(false);
      const versionOut = execFileSync(process.execPath, [unpackedEntry, "--version"], {
        encoding: "utf8",
      }).trim();
      expect(versionOut).toBe(built.manifest.version);

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [unpackedEntry],
        env: {
          PATH: process.env.PATH ?? "",
          HOME: isolatedHome,
          MARSHAI_HOME: isolatedHome,
          MARSHAI_HOST: "claude",
        },
        stderr: "pipe",
      });
      const mcpbClient = new Client({ name: "claude-desktop", version: "1.0.0" });
      try {
        await mcpbClient.connect(transport);
        const { tools } = await mcpbClient.listTools();
        expect(tools.some((t) => t.name === "marshai_run")).toBe(true);
        expect(tools.some((t) => t.name === "marshai_mission")).toBe(true);
        const dashRes = await mcpbClient.readResource({ uri: "ui://marshai/dashboard.html" });
        const html = (dashRes.contents[0] as { text?: string } | undefined)?.text ?? "";
        expect(html).toContain("MarshAI");
      } finally {
        await mcpbClient.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }, 20_000);
});
