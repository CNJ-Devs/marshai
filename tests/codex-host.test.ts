import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import {
  codexHostAdapter,
  CodexAppServerWakeupDispatcher,
  evaluateCodexHook,
  SEP_1865_UI_EXTENSION_ID,
  validateCodexThreadId,
  validateLoopbackAppServerUrl,
  type WebSocketLike,
} from "../src/hosts/index.js";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import { saveTask } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";
import { DASHBOARD_RESOURCE_URI } from "../src/ui/mcp-app.js";
import { unwrapOpenAiToolResult } from "../ui/src/client.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-codex-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("OpenAI / Codex Universal Dual-Mode Widget, Hooks & App Server Wakeup (PR #28)", () => {
  it("emits OpenAI Apps SDK dual-mode metadata for MARSHAI_HOST=codex and honors openaiWidgetMeta: false opt-out", async () => {
    const home = makeTempDir("marshai-codex-meta-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    // 1. Default dual-mode (openaiWidgetMeta enabled by default)
    const serverDefault = createMarshaiServer({
      marshaiHome: home,
      configPath,
      env: { ...process.env, MARSHAI_HOST: "codex" },
    });
    const [clientT1, serverT1] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: "codex-cli", version: "0.178.0" });
    await Promise.all([serverDefault.connect(serverT1), client1.connect(clientT1)]);
    try {
      const { tools } = await client1.listTools();
      const dashTool = tools.find((t) => t.name === "marshai_dashboard");
      expect(dashTool?._meta).toEqual({
        ui: { resourceUri: DASHBOARD_RESOURCE_URI },
        "openai/ui": {
          entrypoints: [
            { type: "global", greeting: "Monitor tasks and Legions in MarshAI." },
            { type: "thread" },
          ],
        },
        "openai/outputTemplate": DASHBOARD_RESOURCE_URI,
        "openai/widgetAccessible": true,
        "openai/widgetCSP": { connect_domains: [], resource_domains: [] },
        "openai/toolInvocation/invoking": "Opening MarshAI dashboard…",
        "openai/toolInvocation/invoked": "MarshAI dashboard ready",
      });

      const appTasksTool = tools.find((t) => t.name === "marshai_app_tasks");
      expect(appTasksTool?._meta).toEqual({
        ui: { visibility: ["app"] },
        "openai/widgetAccessible": true,
        "openai/visibility": "private",
      });

      const { resources } = await client1.listResources();
      const dashRes = resources.find((r) => r.uri === DASHBOARD_RESOURCE_URI);
      expect(dashRes?._meta).toEqual({
        ui: { prefersBorder: false },
        "openai/widgetCSP": { connect_domains: [], resource_domains: [] },
      });
    } finally {
      await Promise.all([client1.close(), serverDefault.close()]);
    }

    // 2. Opt-out via config.hostFeatures.openaiWidgetMeta = false
    const optOutCfg = getDefaultConfig();
    optOutCfg.hostFeatures = { openaiWidgetMeta: false };
    saveConfig(optOutCfg, configPath);

    const serverOptOut = createMarshaiServer({
      marshaiHome: home,
      configPath,
      env: { ...process.env, MARSHAI_HOST: "codex" },
    });
    const [clientT2, serverT2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "codex-cli", version: "0.178.0" });
    await Promise.all([serverOptOut.connect(serverT2), client2.connect(clientT2)]);
    try {
      const { tools } = await client2.listTools();
      const dashTool = tools.find((t) => t.name === "marshai_dashboard");
      expect(dashTool?._meta).toEqual({
        ui: { resourceUri: DASHBOARD_RESOURCE_URI },
      });
      const appTasksTool = tools.find((t) => t.name === "marshai_app_tasks");
      expect(appTasksTool?._meta).toEqual({
        ui: { visibility: ["app"] },
      });

      const { resources } = await client2.listResources();
      const dashRes = resources.find((r) => r.uri === DASHBOARD_RESOURCE_URI);
      expect(dashRes?._meta).toEqual({
        ui: { prefersBorder: false },
      });
    } finally {
      await Promise.all([client2.close(), serverOptOut.close()]);
    }

    // 3. Codex open_board hint adapts when MCP Apps capability is advertised
    const cliHint = codexHostAdapter.getOpenBoardHint({ taskId: "tsk_1" }, { env: {} });
    expect(cliHint).toContain("marshai ui --open");
    expect(cliHint).not.toContain("marshai_dashboard");

    const widgetHint = codexHostAdapter.getOpenBoardHint(
      { legionId: "lgn_42" },
      {
        capabilities: {
          extensions: {
            [SEP_1865_UI_EXTENSION_ID]: { mimeTypes: ["text/html;profile=mcp-app"] },
          },
        },
      }
    );
    expect(widgetHint).toContain("marshai_dashboard");
    expect(widgetHint).toContain("lgn_42");
  });

  it("evaluates Codex UserPromptSubmit & Stop hooks safely with stop_hook_active loop guard and subprocess wrapper", async () => {
    const home = makeTempDir("marshai-codex-hook-home-");
    const repo = makeTempDir("marshai-codex-hook-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    // 1. Seed baseline cleanly -> {}
    expect(
      evaluateCodexHook(
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sess_codex_1" }),
        { marshaiHome: home }
      )
    ).toEqual({});

    // 2. Record a finished task
    const task1: TaskRecord = {
      taskId: "tsk_20261228T010001Z_cdx001",
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: repo,
      status: "completed",
      createdAt: "2026-12-28T01:00:01.000Z",
      updatedAt: "2026-12-28T01:00:10.000Z",
      logPath: path.join(home, "tasks", "tsk_20261228T010001Z_cdx001", "output.log"),
      outputPath: path.join(home, "tasks", "tsk_20261228T010001Z_cdx001", "last-message.txt"),
      result: {
        status: "completed",
        summary: "Added OpenAI widget bridge",
        changed_files: [],
        commands_run: [],
        blockers: [],
        next_steps: [],
      },
    };
    saveTask(task1, home);

    // 3. Unknown event & Stop(stop_hook_active=true) MUST return {} WITHOUT advancing cursor
    expect(
      evaluateCodexHook(
        JSON.stringify({ hook_event_name: "PreToolUse", session_id: "sess_codex_1" }),
        { marshaiHome: home }
      )
    ).toEqual({});
    expect(
      evaluateCodexHook(
        JSON.stringify({
          hook_event_name: "Stop",
          session_id: "sess_codex_1",
          stop_hook_active: true,
        }),
        { marshaiHome: home }
      )
    ).toEqual({});

    // 4. UserPromptSubmit returns hookSpecificOutput.additionalContext
    const promptOut = evaluateCodexHook(
      JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sess_codex_1" }),
      { marshaiHome: home }
    );
    expect(promptOut.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");
    expect(promptOut.hookSpecificOutput?.additionalContext).toContain("tsk_20261228T010001Z_cdx001");
    expect(promptOut.hookSpecificOutput?.additionalContext).toContain("Added OpenAI widget bridge");
    expect(promptOut.hookSpecificOutput?.additionalContext).not.toContain("sidecar://");

    // 5. Repeat call is deduplicated -> {}
    expect(
      evaluateCodexHook(
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sess_codex_1" }),
        { marshaiHome: home }
      )
    ).toEqual({});

    // 6. Add an unread Legion board message -> Stop (non-recursive) returns informational systemMessage
    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    const created = engine.createLegion({ title: "Codex Hook Legion", cwd: repo });
    await engine.postMessage({
      legionId: created.legion.legionId,
      author: "worker-1",
      text: "@coordinator Ready for review [done]",
      wake: false,
    });

    const stopOut = evaluateCodexHook(
      JSON.stringify({
        hook_event_name: "Stop",
        session_id: "sess_codex_1",
        stop_hook_active: false,
      }),
      { marshaiHome: home }
    );
    expect(stopOut.systemMessage).toContain(created.legion.legionId);
    expect(stopOut.systemMessage).toContain("Ready for review");
    expect(stopOut.hookSpecificOutput).toBeUndefined();

    // 7. Malformed JSON fails open -> {}
    expect(evaluateCodexHook("{not-json", { marshaiHome: home })).toEqual({});

    // 8. Subprocess wrapper tests: fast-path skip, bad JSON, >256KB overflow, open-pipe timeout
    const hookScript = path.join(REPO_ROOT, "plugins", "codex", "hooks", "codex-hook.mjs");
    expect(
      JSON.parse(
        execFileSync(process.execPath, [hookScript], {
          input: JSON.stringify({
            hook_event_name: "Stop",
            session_id: "sub_1",
            stop_hook_active: true,
          }),
          env: { ...process.env, MARSHAI_HOME: home },
          encoding: "utf8",
        })
      )
    ).toEqual({});

    const bigRes = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [hookScript], {
        env: { ...process.env, MARSHAI_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      // Hook closes stdin immediately after >256KB cap, which can emit EPIPE on Linux writers.
      child.stdin.on("error", () => undefined);
      child.on("close", (code) => resolve({ code, stdout }));
      child.stdin.end(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "sub_big",
          prompt: "x".repeat(300 * 1024),
        })
      );
    });
    expect(bigRes.code).toBe(0);
    expect(JSON.parse(bigRes.stdout)).toEqual({});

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

  it("validates loopback-only Codex App Server URLs and sends deduplicated HTTP/WS turn/start wakeups", async () => {
    // 1. Strict loopback URL & thread ID validation
    expect(validateLoopbackAppServerUrl("http://127.0.0.1:4123/rpc")).not.toBeNull();
    expect(validateLoopbackAppServerUrl("ws://localhost:4123/ws")).not.toBeNull();
    expect(validateLoopbackAppServerUrl("http://[::1]:4123")).not.toBeNull();

    expect(validateLoopbackAppServerUrl("https://127.0.0.1:4123")).toBeNull();
    expect(validateLoopbackAppServerUrl("wss://localhost:4123")).toBeNull();
    expect(validateLoopbackAppServerUrl("http://example.com:4123")).toBeNull();
    expect(validateLoopbackAppServerUrl("http://169.254.169.254/latest")).toBeNull();
    expect(validateLoopbackAppServerUrl("http://user:pass@127.0.0.1:4123")).toBeNull();
    expect(validateLoopbackAppServerUrl("http://127.0.0.1:4123#frag")).toBeNull();
    expect(validateLoopbackAppServerUrl("file:///etc/passwd")).toBeNull();

    expect(validateCodexThreadId("thr_20261228_abc")).toBe("thr_20261228_abc");
    expect(validateCodexThreadId("--evil")).toBeNull();
    expect(validateCodexThreadId("../escape")).toBeNull();

    // 2. Real loopback HTTP server: verifies JSON-RPC turn/start payload, retry on 500/non-JSON, dedup on 200, and redirect rejection
    const receivedBodies: unknown[] = [];
    let mode: "fail500" | "nonJson200" | "redirect" | "ok" = "fail500";
    const srv = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += String(c);
      });
      req.on("end", () => {
        try {
          receivedBodies.push(JSON.parse(raw));
        } catch {
          receivedBodies.push(raw);
        }
        if (mode === "redirect") {
          res.writeHead(302, { Location: "http://example.com/steal" });
          res.end();
          return;
        }
        if (mode === "fail500") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: -32000, message: "busy" } }));
          return;
        }
        if (mode === "nonJson200") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("<html>not json-rpc</html>");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { turn: { id: "turn_1" } } }));
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = srv.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      const httpDispatcher = new CodexAppServerWakeupDispatcher({
        env: {
          MARSHAI_CODEX_APP_SERVER_URL: `http://127.0.0.1:${addr.port}/rpc`,
          CODEX_THREAD_ID: "thr_live_001",
        },
      });
      expect(httpDispatcher.isAvailable()).toBe(true);

      // Transient 500 fails cleanly without poisoning dedup cache
      const rFail = await httpDispatcher.sendWakeup("evt:1", "[MarshAI] Task tsk_1 completed.");
      expect(rFail.sent).toBe(false);

      // Non-JSON HTTP 200 body fails cleanly without poisoning dedup cache
      mode = "nonJson200";
      const rNonJson = await httpDispatcher.sendWakeup("evt:1", "[MarshAI] Task tsk_1 completed.");
      expect(rNonJson.sent).toBe(false);

      // 302 redirect is rejected by redirect: "error"
      mode = "redirect";
      const rRedir = await httpDispatcher.sendWakeup("evt:1", "[MarshAI] Task tsk_1 completed.");
      expect(rRedir.sent).toBe(false);

      // Concurrent calls for the same key deduplicate in-flight
      mode = "ok";
      const [rOk, rConcurrent] = await Promise.all([
        httpDispatcher.sendWakeup("evt:1", "[MarshAI] Task tsk_1 completed."),
        httpDispatcher.sendWakeup("evt:1", "[MarshAI] Task tsk_1 completed."),
      ]);
      expect(rOk).toEqual({ sent: true });
      expect(rConcurrent).toEqual({
        sent: false,
        deduplicated: true,
        skippedReason: "already_sent",
      });
      expect(receivedBodies.at(-1)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        method: "turn/start",
        params: {
          threadId: "thr_live_001",
          input: [{ type: "text", text: "[MarshAI] Task tsk_1 completed." }],
        },
      });

      // Duplicate key after success is deduplicated
      const rDup = await httpDispatcher.sendWakeup("evt:1", "[MarshAI] Task tsk_1 completed.");
      expect(rDup.sent).toBe(false);
      expect(rDup.deduplicated).toBe(true);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // 3. WebSocket handshake ignores server-initiated requests (with `method` + colliding `id: 2`) and completes turn/start
    const sentFrames: unknown[] = [];
    const removedTypes: string[] = [];
    const wsDispatcher = new CodexAppServerWakeupDispatcher({
      env: {
        MARSHAI_CODEX_APP_SERVER_URL: "ws://127.0.0.1:4999/ws",
        CODEX_THREAD_ID: "thr_ws_001",
      },
      webSocketFactory: (): WebSocketLike => {
        const listeners = new Map<string, Array<(evt: unknown) => void>>();
        const emit = (type: string, evt: unknown = {}) => {
          for (const fn of listeners.get(type) ?? []) fn(evt);
        };
        const fakeWs: WebSocketLike = {
          readyState: 1,
          addEventListener(type, listener) {
            const list = listeners.get(type) ?? [];
            list.push(listener);
            listeners.set(type, list);
            if (type === "open") {
              queueMicrotask(() => emit("open"));
            }
          },
          removeEventListener(type) {
            removedTypes.push(type);
          },
          send(data) {
            const frame = JSON.parse(data) as { id?: number; method?: string };
            sentFrames.push(frame);
            if (frame.method === "initialize") {
              queueMicrotask(() => {
                // Server-initiated request with colliding id=2 BEFORE init completes must be ignored!
                emit("message", {
                  data: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/ping", params: {} }),
                });
                emit("message", {
                  data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }),
                });
              });
            } else if (frame.method === "turn/start") {
              queueMicrotask(() =>
                emit("message", {
                  data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { turn: { id: "t1" } } }),
                })
              );
            }
          },
          close() {
            fakeWs.readyState = 3;
          },
        };
        return fakeWs;
      },
    });

    const wsRes = await wsDispatcher.sendWakeup("ws:evt:1", "[MarshAI] Legion board update #4");
    expect(wsRes).toEqual({ sent: true });
    expect(removedTypes).toEqual(expect.arrayContaining(["open", "message", "error", "close"]));
    expect(sentFrames.map((f) => (f as { method?: string }).method)).toEqual([
      "initialize",
      "initialized",
      "turn/start",
    ]);
    expect((sentFrames[2] as { params?: unknown }).params).toEqual({
      threadId: "thr_ws_001",
      input: [{ type: "text", text: "[MarshAI] Legion board update #4" }],
    });
  });

  it("unwraps OpenAI bridge envelopes safely without breaking raw string content or DashboardTaskDetail.result", () => {
    // Direct DashboardLegionRawResponse (`content` is string, not MCP ContentBlock[])
    const rawResp = {
      legion_id: "lgn_1",
      file: "board",
      exists: true,
      bytes: 12,
      truncated: false,
      content: '{"seq":1}\n',
    };
    expect(unwrapOpenAiToolResult("marshai_app_legion_raw", rawResp)).toEqual(rawResp);

    // Direct DashboardTaskDetail (`result` is StructuredTaskResult, not RPC envelope)
    const detailResp = {
      task: { task_id: "tsk_1", status: "completed" },
      result: { status: "completed", summary: "ok", changed_files: [], commands_run: [], blockers: [], next_steps: [] },
      prompt_truncated: false,
      prompt_bytes: 10,
      raw_output_truncated: false,
      raw_output_bytes: 0,
      is_markdown_output: false,
      lineage: { parent: null, children: [] },
    };
    expect(unwrapOpenAiToolResult("marshai_app_task_detail", detailResp)).toEqual(detailResp);

    // Nested RPC wrapper `{ result: { structuredContent } }`
    expect(
      unwrapOpenAiToolResult("marshai_app_tasks", {
        result: {
          structuredContent: { tasks: [{ task_id: "tsk_2" }] },
        },
      })
    ).toEqual({ tasks: [{ task_id: "tsk_2" }] });

    // Nested RPC error `{ result: { isError: true, structuredContent: { error } } }`
    expect(() =>
      unwrapOpenAiToolResult("marshai_app_cancel", {
        result: {
          isError: true,
          structuredContent: { error: "Task already terminal" },
        },
      })
    ).toThrow("Task already terminal");
  });

  it("keeps plugins/codex manifest and PLUGIN_ROOT-anchored hooks.json valid", () => {
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "plugins", "codex", ".codex-plugin", "plugin.json"),
        "utf8"
      )
    ) as { hooks?: string; mcpServers?: string; skills?: string };
    expect(manifest.hooks).toBe("./hooks.json");
    expect(manifest.mcpServers).toBe("./.mcp.json");
    expect(manifest.skills).toBe("./skills/");

    const hooksJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "plugins", "codex", "hooks.json"), "utf8")
    ) as {
      hooks: {
        UserPromptSubmit?: Array<{ hooks: Array<{ command: string }> }>;
        Stop?: Array<{ hooks: Array<{ command: string }> }>;
      };
    };
    const promptCmd = hooksJson.hooks.UserPromptSubmit?.[0]?.hooks?.[0]?.command ?? "";
    const stopCmd = hooksJson.hooks.Stop?.[0]?.hooks?.[0]?.command ?? "";
    expect(promptCmd).toContain("${PLUGIN_ROOT}/hooks/codex-hook.mjs");
    expect(stopCmd).toContain("${PLUGIN_ROOT}/hooks/codex-hook.mjs");
    expect(promptCmd).not.toContain("./hooks/");
    expect(stopCmd).not.toContain("./hooks/");
  });
});
