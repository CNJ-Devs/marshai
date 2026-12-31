// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MARSHAI_VERSION } from "../src/runtime.js";
import { createDashboardClient } from "../ui/src/client";
import type {
  DashboardBootstrapPayload,
  DashboardLegionsResponse,
  DashboardTasksResponse,
} from "../ui/src/types";
import { mockMcpHost } from "./ui-mcp-host";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty("--host-test");
});

it("initializes SEP-1865 in a Codex iframe before consulting its injected OpenAI shim", async () => {
  const bootstrap = { snapshot: { tasks: [] }, editor_scheme: "vscode" };
  const { postMessage, request, send, origin } = mockMcpHost({
    capabilities: { openLinks: {}, message: {}, updateModelContext: {} },
    context: { displayMode: "fullscreen", availableDisplayModes: ["inline", "fullscreen"],
      theme: "dark", styles: { variables: { "--host-test": "initial", color: "red" } } },
    bootstrap,
  });
  const shim = vi.fn(() => vi.fn());
  vi.stubGlobal("openai", { get callTool() { return shim(); } });
  const client = await createDashboardClient();
  try {
    expect(postMessage.mock.calls).toEqual([
      [{ jsonrpc: "2.0", id: expect.any(Number), method: "ui/initialize", params: {
        protocolVersion: "2026-01-26",
        appInfo: { name: "MarshAI Dashboard", version: MARSHAI_VERSION },
        appCapabilities: {},
      } }, "*"],
      [{ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, origin],
    ]);
    expect(client.capabilities).toMatchObject({
      mode: "mcp", editorScheme: "vscode", canOpenFileInPane: true, canUpdateModelContext: true,
      canSendMessage: true, canOpenExternalLink: true, canToggleFullscreen: true,
    });
    const receive = vi.fn();
    client.onBootstrap(receive);
    expect(receive).toHaveBeenCalledExactlyOnceWith(bootstrap);
    expect(client.getDisplayMode()).toBe("fullscreen");
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--host-test")).toBe("initial");
    expect(style.color).not.toBe("red");
    expect(style.colorScheme).toBe("dark");

    const change = vi.fn();
    client.onDisplayModeChange(change);
    const update = { method: "ui/notifications/host-context-changed", params: {
      displayMode: "inline", theme: "light", styles: { variables: { "--host-test": "updated" } },
    } };
    send(update, "https://unrelated.example");
    window.dispatchEvent(new MessageEvent("message", {
      source: window, origin, data: { jsonrpc: "2.0", ...update },
    }));
    expect(change).not.toHaveBeenCalled();
    send(update);
    expect(change).toHaveBeenCalledExactlyOnceWith("inline", true);
    expect(style.getPropertyValue("--host-test")).toBe("updated");
    expect(style.colorScheme).toBe("light");
    request.mockReturnValueOnce({ mode: "fullscreen" });
    expect(await client.requestDisplayMode("fullscreen")).toBe("fullscreen");
    expect(request).toHaveBeenLastCalledWith("ui/request-display-mode", { mode: "fullscreen" });

    request.mockReturnValueOnce({ structuredContent: { tasks: [] } });
    expect(await client.listTasks({ query: "test" })).toEqual({ tasks: [] });
    expect(request).toHaveBeenLastCalledWith("tools/call", { name: "marshai_app_tasks", arguments: { query: "test" } });
    request.mockReturnValueOnce({ isError: true, structuredContent: { error: "Denied" } });
    await expect(client.cancelTask("t1")).rejects.toThrow("Denied");
    expect(request).toHaveBeenLastCalledWith("tools/call", {
      name: "marshai_app_cancel", arguments: { task_id: "t1", confirm: true },
    });
    expect(await client.openFileInPane("/repo/a b.ts", 5)).toBe(true);
    expect(request).toHaveBeenLastCalledWith("ui/open-link", { url: "vscode://file/repo/a%20b.ts:5" });
    expect(await client.openFileInPane("/repo/../escape")).toBe(false);
    expect(await client.openExternalLink("javascript:alert(1)")).toBe(false);
    expect(request).toHaveBeenCalledTimes(4);
    expect(shim).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(20);
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      method: "ui/notifications/size-changed",
      params: { width: expect.any(Number), height: expect.any(Number) },
    }), origin);
  } finally {
    client.dispose();
  }
  send({ method: "ui/notifications/host-context-changed", params: { theme: "dark" } });
  expect(document.documentElement.style.colorScheme).toBe("light");
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["mcp", "openai"])("sends the same dashboard tool arguments over %s", async (mode) => {
  const callTool = vi.fn((_name: unknown, _args: unknown) => ({ structuredContent: { ok: true } }));
  if (mode === "mcp") {
    mockMcpHost().request.mockImplementation((method, params) => {
      expect(method).toBe("tools/call");
      return callTool(params.name, params.arguments);
    });
  } else {
    vi.stubGlobal("openai", { callTool });
  }
  const client = await createDashboardClient();
  try {
    expect(client.capabilities.mode).toBe(mode);
    await client.listTasks({ status: "running", limit: 5 });
    await client.getTaskDetail("t");
    await client.getTaskLog({ taskId: "t", cursorByte: 0, maxBytes: 4096 });
    await client.getTaskDiff("t");
    await client.getStats({ kind: "review" });
    await client.getExecutors({ checkHealth: true, force: true });
    await client.cancelTask("t");
    await client.listLegions();
    await client.getLegionOverview("team");
    await client.getLegionBoard({ legionId: "team", sinceSeq: 0 });
    await client.getLegionRaw("team", "board");
    await client.runLegionAction({ action: "post", legion_id: "team", text: "Hi" });
    expect(callTool.mock.calls).toEqual([
      ["marshai_app_tasks", { status: "running", limit: 5 }],
      ["marshai_app_task_detail", { task_id: "t" }],
      ["marshai_app_task_log", { task_id: "t", cursor_byte: 0, max_bytes: 4096 }],
      ["marshai_app_task_diff", { task_id: "t" }],
      ["marshai_app_stats", { kind: "review" }],
      ["marshai_app_executors", { check_health: true, force: true }],
      ["marshai_app_cancel", { task_id: "t", confirm: true }],
      ["marshai_app_legions", { limit: 50 }],
      ["marshai_app_legion_overview", { legion_id: "team" }],
      ["marshai_app_legion_board", { legion_id: "team", since_seq: 0 }],
      ["marshai_app_legion_raw", { legion_id: "team", file: "board" }],
      ["marshai_app_legion_action", { action: "post", legion_id: "team", text: "Hi" }],
    ]);
  } finally {
    client.dispose();
  }
});

it("keeps long-running tools on SEP-1865 past the handshake deadline and rejects malformed results", async () => {
  const options = { silent: false };
  const { send, request, postMessage } = mockMcpHost(options);
  const client = await createDashboardClient();
  try {
    options.silent = true;
    const pending = client.listTasks({});
    await vi.advanceTimersByTimeAsync(35_000);
    const call = postMessage.mock.calls.find(([message]) => message.method === "tools/call")!;
    send({ id: call[0].id, result: { content: [{ type: "text", text: '{"tasks":[]}' }] } });
    expect(await pending).toEqual({ tasks: [] });
    options.silent = false;
    request.mockReturnValueOnce({ unrelated: "unexpected" });
    await expect(client.listTasks({})).rejects.toThrow("Empty response from marshai_app_tasks");
  } finally {
    client.dispose();
  }
});

it("releases a timed-out iframe before using the legacy OpenAI widget bridge", async () => {
  const { postMessage, send } = mockMcpHost({ silent: true });
  const widget = {
    callTool: vi.fn().mockResolvedValue({ result: { structuredContent: { tasks: [] } } }),
    sendFollowUpMessage: vi.fn(), openExternal: vi.fn(),
  };
  vi.stubGlobal("openai", widget);
  const pending = createDashboardClient();
  expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "ui/initialize" }), "*");
  await vi.advanceTimersByTimeAsync(4000);
  const client = await pending;
  try {
    expect(client.capabilities.mode).toBe("openai");
    send({ id: postMessage.mock.calls[0][0].id, result: {
      protocolVersion: "2026-01-26", hostContext: {}, hostCapabilities: {},
    } });
    expect(await client.listTasks({})).toEqual({ tasks: [] });
    expect(widget.callTool).toHaveBeenCalledExactlyOnceWith("marshai_app_tasks", {});
    expect(await client.startBackgroundConversation("Hello")).toBe(true);
    expect(widget.sendFollowUpMessage).toHaveBeenCalledExactlyOnceWith({ prompt: "Hello" });
    expect(await client.openExternalLink("https://example.org/help")).toBe(true);
    expect(await client.openExternalLink("cursor://file/repo/file.ts")).toBe(true);
    expect(widget.openExternal.mock.calls).toEqual([
      [{ href: "https://example.org/help" }], [{ href: "cursor://file/repo/file.ts" }],
    ]);
    expect(postMessage).toHaveBeenCalledTimes(1);
  } finally {
    client.dispose();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("preserves Antigravity pane requests and new-conversation metadata over the pinned transport", async () => {
  const { request, origin, postMessage } = mockMcpHost({ capabilities: { message: {} } });
  const client = await createDashboardClient();
  try {
    expect(await client.openFileInPane("/repo/a b.ts")).toBe(true);
    expect(request).toHaveBeenCalledExactlyOnceWith("com.google.antigravity/toggle-aux-pane", {
      tabType: "fileView", uri: "file:///repo/a%20b.ts",
    });
    expect(await client.startBackgroundConversation("Triage")).toBe(true);
    expect(request).toHaveBeenLastCalledWith("ui/message", {
      role: "user", content: [{ type: "text", text: "Triage" }],
      _meta: { "com.google.antigravity/message": { target: "new" } },
    });
    request.mockImplementationOnce(() => { throw new Error("Unsupported"); });
    expect(await client.openFileInPane("/repo/b.ts")).toBe(false);
    expect(client.capabilities.canOpenFileInPane).toBe(false);
    expect(await client.openFileInPane("/repo/c.ts")).toBe(false);
    expect(request).toHaveBeenCalledTimes(3);
    for (const [, target] of postMessage.mock.calls.slice(1)) expect(target).toBe(origin);
  } finally {
    client.dispose();
  }
});

it("acknowledges resource teardown and cancels size notifications", async () => {
  const { postMessage, send, origin } = mockMcpHost();
  const client = await createDashboardClient();
  try {
    send({ id: "close", method: "ui/resource-teardown", params: {} });
    await vi.advanceTimersByTimeAsync(20);
    expect(postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "close", result: {} }, origin);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    client.dispose();
  }
});

it("falls back to HTTP after an unsupported initialization in a plain iframe", async () => {
  const { postMessage, send } = mockMcpHost({ silent: true });
  const fetch = vi.fn().mockResolvedValue({ ok: false });
  vi.stubGlobal("fetch", fetch);
  const pending = createDashboardClient();
  send({ id: postMessage.mock.calls[0][0].id, error: { code: -32601, message: "Method not found" } });
  const client = await pending;
  expect(client.capabilities.mode).toBe("http");
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/health", expect.anything());
  client.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("continues to prefer explicit sidecar transport over every iframe bridge", async () => {
  const { postMessage } = mockMcpHost();
  vi.stubGlobal("sidecar", { fetch: vi.fn() });
  vi.stubGlobal("openai", { callTool: vi.fn() });
  const client = await createDashboardClient();
  expect(client.capabilities.mode).toBe("http");
  expect(postMessage).not.toHaveBeenCalled();
  client.dispose();
});

it("syncs canMutateLegions from /api/health on HTTP init and from payloads on MCP and OpenAI clients (#110)", async () => {
  // Type-level verification of current_commander_id on all 3 UI response/payload types
  const tasksPayload: DashboardTasksResponse = {
    current_commander_id: "cmd_1",
    generated_at: "2026-12-31T00:00:00Z",
    server_mode: "http",
    total_matching: 0,
    status_counts: { all: 0, running: 0, completed: 0, failed: 0, cancelled: 0, timed_out: 0 },
    facets: { executors: [], cwds: [] },
    corrupt_count: 0,
    tasks: [],
  };
  const legionsPayload: DashboardLegionsResponse = {
    current_commander_id: "cmd_1",
    generated_at: "2026-12-31T00:00:00Z",
    server_mode: "mcp",
    can_mutate_legions: true,
    legions: [],
  };
  const bootstrapPayload: DashboardBootstrapPayload = {
    current_commander_id: "cmd_1",
    initial_view: "tasks",
    initial_task_id: null,
    initial_cwd: null,
    initial_status: "all",
    server_mode: "mcp",
    can_mutate_legions: false,
    snapshot: tasksPayload,
  };

  // 1. HTTP client syncs canMutateLegions during /api/health init
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, mode: "http", editor_scheme: "vscode", can_mutate_legions: true }),
    })
  );
  const httpClient = await createDashboardClient();
  try {
    expect(httpClient.capabilities.mode).toBe("http");
    expect(httpClient.capabilities.canMutateLegions).toBe(true);
    expect(httpClient.capabilities.editorScheme).toBe("vscode");
  } finally {
    httpClient.dispose();
  }
  vi.unstubAllGlobals();

  // 2. MCP App client syncs canMutateLegions from bootstrap and listLegions responses
  const { request } = mockMcpHost({ bootstrap: bootstrapPayload });
  const mcpClient = await createDashboardClient();
  try {
    expect(mcpClient.capabilities.mode).toBe("mcp");
    expect(mcpClient.capabilities.canMutateLegions).toBe(false);
    const onCap = vi.fn();
    mcpClient.onCapabilitiesChange(onCap);
    request.mockReturnValueOnce({ structuredContent: legionsPayload });
    await mcpClient.listLegions();
    expect(mcpClient.capabilities.canMutateLegions).toBe(true);
    expect(onCap).toHaveBeenCalledWith(expect.objectContaining({ canMutateLegions: true }));
  } finally {
    mcpClient.dispose();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();

  // 3. OpenAI Widget client syncs canMutateLegions from initial toolOutput, set_globals, and listLegions
  const callTool = vi.fn().mockResolvedValue({ structuredContent: legionsPayload });
  const bridge = { callTool, toolOutput: bootstrapPayload };
  vi.stubGlobal("openai", bridge);
  const openaiClient = await createDashboardClient();
  try {
    expect(openaiClient.capabilities.mode).toBe("openai");
    expect(openaiClient.capabilities.canMutateLegions).toBe(false);
    const onCap = vi.fn();
    openaiClient.onCapabilitiesChange(onCap);
    await openaiClient.listLegions();
    expect(openaiClient.capabilities.canMutateLegions).toBe(true);
    expect(onCap).toHaveBeenCalledWith(expect.objectContaining({ canMutateLegions: true }));
    window.dispatchEvent(
      new CustomEvent("openai:set_globals", {
        detail: { globals: { toolOutput: { ...bootstrapPayload, can_mutate_legions: false } } },
      })
    );
    expect(openaiClient.capabilities.canMutateLegions).toBe(false);
    expect(onCap).toHaveBeenLastCalledWith(expect.objectContaining({ canMutateLegions: false }));
  } finally {
    openaiClient.dispose();
  }
});
