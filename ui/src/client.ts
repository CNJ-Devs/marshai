import {
  applyHostCssVariables,
  createEndogentClient,
  observeAutoResize,
  type EndogentClient,
  type PostMessageOptions,
} from "endogent/client";
import type { Metadata } from "endogent/contracts";
import { createOpenAiWindowBridge } from "endogent/hosts/codex";
import type {
  DashboardBootstrapPayload,
  DashboardExecutorsResponse,
  DashboardLegionBoardResponse,
  DashboardLegionRawResponse,
  DashboardLegionsResponse,
  DashboardTaskDetail,
  DashboardTaskItem,
  DashboardTasksResponse,
  DisplayMode,
  EditorScheme,
  HostCapabilitiesSummary,
  LegionActionRequest,
  LegionOverview,
  LegionRawFileKind,
  LegionTag,
  TaskGitDiffReport,
  TaskKind,
  TaskLogResponse,
  TaskStatsReport,
  TaskStatus,
} from "./types";
import { initThemeController, syncHostTheme, syncOsTheme } from "./theme";
import { buildEditorDeepLink, isAllowedEditorUri, pathToFileUri } from "./utils";

export interface ListTasksParams {
  status?: TaskStatus | "all";
  executor?: string;
  cwd?: string;
  query?: string;
  limit?: number;
}

export interface GetLogParams {
  taskId: string;
  mode?: "timeline" | "raw" | "both";
  cursorByte?: number;
  beforeByte?: number;
  maxBytes?: number;
}

export interface GetStatsParams {
  since?: string;
  executor?: string;
  kind?: TaskKind;
  cwd?: string;
}

type GetExecutorsParams = boolean | { checkHealth?: boolean; force?: boolean };

function executorParams(options: GetExecutorsParams = false) {
  const { checkHealth, force } = typeof options === "boolean" ? { checkHealth: options } : options;
  return { check_health: checkHealth ?? false, ...(checkHealth && force ? { force: true } : {}) };
}

export interface GetLegionBoardParams {
  legionId: string;
  channel?: string;
  sinceSeq?: number;
  author?: string;
  query?: string;
  tag?: LegionTag;
  limit?: number;
}

export interface DashboardClient {
  readonly capabilities: HostCapabilitiesSummary;
  onBootstrap(cb: (payload: DashboardBootstrapPayload) => void): void;
  listTasks(params: ListTasksParams): Promise<DashboardTasksResponse>;
  getTaskDetail(taskId: string): Promise<DashboardTaskDetail>;
  getTaskLog(params: GetLogParams): Promise<TaskLogResponse>;
  getTaskDiff(taskId: string): Promise<TaskGitDiffReport>;
  getStats(params: GetStatsParams): Promise<TaskStatsReport>;
  getExecutors(options?: GetExecutorsParams): Promise<DashboardExecutorsResponse>;
  cancelTask(
    taskId: string
  ): Promise<{ ok: boolean; signal_sent: boolean; message: string; task: DashboardTaskItem }>;
  listLegions(limit?: number): Promise<DashboardLegionsResponse>;
  getLegionOverview(legionId: string): Promise<LegionOverview>;
  getLegionBoard(params: GetLegionBoardParams): Promise<DashboardLegionBoardResponse>;
  getLegionRaw(legionId: string, file: LegionRawFileKind): Promise<DashboardLegionRawResponse>;
  runLegionAction(req: LegionActionRequest): Promise<Record<string, unknown>>;
  openFileInPane(absPath: string, line?: number): Promise<boolean>;
  attachContextToChat(label: string, text: string): Promise<boolean>;
  syncAttachedContext(blocks: string[]): Promise<boolean>;
  clearAttachedContext(): Promise<boolean>;
  startBackgroundConversation(prompt: string): Promise<boolean>;
  openExternalLink(url: string): Promise<boolean>;
  getDisplayMode(): DisplayMode;
  onDisplayModeChange(
    cb: (mode: DisplayMode, canToggleFullscreen: boolean) => void
  ): () => void;
  onCapabilitiesChange(cb: (caps: HostCapabilitiesSummary) => void): () => void;
  requestDisplayMode(mode: "inline" | "fullscreen"): Promise<DisplayMode | null>;
  dispose(): void;
}

function normalizeDisplayMode(raw: unknown): DisplayMode | null {
  if (raw === "inline" || raw === "fullscreen" || raw === "pip") {
    return raw;
  }
  return null;
}

function isBootstrapPayload(value: unknown): value is DashboardBootstrapPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DashboardBootstrapPayload>;
  return Boolean(candidate.snapshot && Array.isArray(candidate.snapshot.tasks));
}

function applyHostContext(ctx: Metadata): void {
  const theme = ctx.theme === "light" || ctx.theme === "dark" ? syncHostTheme(ctx.theme) : undefined;
  const variables = (ctx.styles as Metadata | undefined)?.variables;
  applyHostCssVariables(
    document.documentElement.style,
    variables && typeof variables === "object" ? variables as Metadata : {},
    theme
  );
}

interface AntigravitySidecarBridge {
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  conversationId?: string;
  ui?: {
    toggleAuxPane?: (opts: { tabType: string; uri: string }) => void | Promise<void>;
    toggleConversation?: (convId: string) => void | Promise<void>;
    openExternal?: (url: string) => void | Promise<void>;
  };
}

function normalizeEditorScheme(raw: unknown): EditorScheme | null {
  if (
    raw === "antigravity-pane" ||
    raw === "cursor" ||
    raw === "vscode" ||
    raw === "vscode-insiders" ||
    raw === "zed" ||
    raw === "copy"
  ) {
    return raw;
  }
  return null;
}

function triggerEditorDeepLink(url: string): boolean {
  if (!isAllowedEditorUri(url) || typeof document === "undefined") {
    return false;
  }
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    anchor.remove();
  }
}

function getAntigravitySidecar(): AntigravitySidecarBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { sidecar?: AntigravitySidecarBridge }).sidecar;
  if (!candidate || typeof candidate !== "object") return null;
  return candidate;
}

const VSCODE_BRIDGE_TOKEN_RE = /^[a-f0-9]{16,64}$/;
const LOOPBACK_HTTP_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function isLoopbackHttpLocation(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.location.protocol === "http:" &&
    LOOPBACK_HTTP_HOSTS.has(window.location.hostname.toLowerCase())
  );
}

function getVscodeBridgeToken(): string | null {
  if (typeof window === "undefined" || !isLoopbackHttpLocation() || window.parent === window) {
    return null;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("bridge") !== "vscode") return null;
    const token = params.get("token")?.trim() ?? "";
    return VSCODE_BRIDGE_TOKEN_RE.test(token) ? token : null;
  } catch {
    return null;
  }
}

class HttpDashboardClient implements DashboardClient {
  private readonly sidecar: AntigravitySidecarBridge | null;
  private readonly vscodeBridgeToken: string | null;
  private readonly capListeners = new Set<(caps: HostCapabilitiesSummary) => void>();
  capabilities: HostCapabilitiesSummary;

  private mediaQuery: MediaQueryList | null = null;
  private onThemeChange = () => {
    syncOsTheme();
  };

  constructor(options?: {
    sidecar?: AntigravitySidecarBridge | null;
    vscodeBridgeToken?: string | null;
  }) {
    this.sidecar = options?.sidecar ?? null;
    this.vscodeBridgeToken = options?.vscodeBridgeToken ?? null;
    const initialScheme: EditorScheme = this.sidecar?.ui?.toggleAuxPane
      ? "antigravity-pane"
      : this.vscodeBridgeToken
        ? "vscode"
        : "copy";
    this.capabilities = {
      mode: "http",
      editorScheme: initialScheme,
      canOpenFileInPane: initialScheme !== "copy" || Boolean(this.vscodeBridgeToken),
      canUpdateModelContext: false,
      canSendMessage: Boolean(this.vscodeBridgeToken),
      canOpenExternalLink: true,
      canCancelTasks: false,
      canMutateLegions: Boolean(this.sidecar),
      canToggleFullscreen: false,
    };
    initThemeController();
    if (typeof window !== "undefined" && window.matchMedia) {
      this.mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      this.mediaQuery.addEventListener?.("change", this.onThemeChange);
    }
  }

  static async create(options?: {
    sidecar?: AntigravitySidecarBridge | null;
    vscodeBridgeToken?: string | null;
  }): Promise<HttpDashboardClient> {
    const client = new HttpDashboardClient(options);
    if (!options?.sidecar) {
      await client.probeHealthEditorScheme();
    }
    return client;
  }

  private emitCapabilities(): void {
    for (const cb of this.capListeners) {
      cb(this.capabilities);
    }
  }

  private async probeHealthEditorScheme(): Promise<void> {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 1500) : null;
    try {
      const res = await this.doFetch("/api/health", {
        cache: "no-store",
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res.ok) return;
      const health = (await res.json().catch(() => ({}))) as { editor_scheme?: unknown };
      const scheme = normalizeEditorScheme(health.editor_scheme);
      if (scheme && scheme !== "antigravity-pane") {
        this.capabilities = {
          ...this.capabilities,
          editorScheme: scheme,
          canOpenFileInPane: scheme !== "copy" || Boolean(this.vscodeBridgeToken),
        };
        this.emitCapabilities();
      }
    } catch {
      // Non-fatal: keep default scheme.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  onBootstrap(_cb: (payload: DashboardBootstrapPayload) => void): void {
    // HTTP and Sidecar modes load directly via listTasks() / listLegions().
  }

  private doFetch(url: string, init?: RequestInit): Promise<Response> {
    if (this.sidecar?.fetch) {
      return this.sidecar.fetch(url, init);
    }
    return fetch(url, init);
  }

  private async getJson<T>(url: string): Promise<T> {
    const res = await this.doFetch(url, { cache: "no-store" });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  async listTasks(params: ListTasksParams): Promise<DashboardTasksResponse> {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.executor) qs.set("executor", params.executor);
    if (params.cwd) qs.set("cwd", params.cwd);
    if (params.query) qs.set("query", params.query);
    if (params.limit) qs.set("limit", String(params.limit));
    return this.getJson<DashboardTasksResponse>(`/api/tasks?${qs.toString()}`);
  }

  async getTaskDetail(taskId: string): Promise<DashboardTaskDetail> {
    const url = this.sidecar
      ? `/api/task/detail?task_id=${encodeURIComponent(taskId)}`
      : `/api/tasks/${encodeURIComponent(taskId)}`;
    return this.getJson<DashboardTaskDetail>(url);
  }

  async getTaskLog(params: GetLogParams): Promise<TaskLogResponse> {
    const qs = new URLSearchParams();
    if (this.sidecar) qs.set("task_id", params.taskId);
    if (params.mode) qs.set("mode", params.mode);
    if (params.cursorByte !== undefined) qs.set("cursor_byte", String(params.cursorByte));
    if (params.beforeByte !== undefined) qs.set("before_byte", String(params.beforeByte));
    if (params.maxBytes !== undefined) qs.set("max_bytes", String(params.maxBytes));
    const url = this.sidecar
      ? `/api/task/log?${qs.toString()}`
      : `/api/tasks/${encodeURIComponent(params.taskId)}/log?${qs.toString()}`;
    return this.getJson<TaskLogResponse>(url);
  }

  async getTaskDiff(taskId: string): Promise<TaskGitDiffReport> {
    const url = this.sidecar
      ? `/api/task/diff?task_id=${encodeURIComponent(taskId)}`
      : `/api/tasks/${encodeURIComponent(taskId)}/diff`;
    return this.getJson<TaskGitDiffReport>(url);
  }

  async getStats(params: GetStatsParams): Promise<TaskStatsReport> {
    const qs = new URLSearchParams();
    if (params.since) qs.set("since", params.since);
    if (params.executor) qs.set("executor", params.executor);
    if (params.kind) qs.set("kind", params.kind);
    if (params.cwd) qs.set("cwd", params.cwd);
    return this.getJson<TaskStatsReport>(`/api/stats?${qs.toString()}`);
  }

  async getExecutors(options?: GetExecutorsParams): Promise<DashboardExecutorsResponse> {
    const { check_health, force } = executorParams(options);
    const query = check_health ? `?check_health=true${force ? "&force=true" : ""}` : "";
    return this.getJson<DashboardExecutorsResponse>(`/api/executors${query}`);
  }

  async cancelTask(): Promise<never> {
    throw new Error(
      "Cancel is disabled in standalone read-only HTTP mode. Use marshai_cancel in your Commander host."
    );
  }

  async listLegions(limit = 50): Promise<DashboardLegionsResponse> {
    const res = await this.getJson<DashboardLegionsResponse>(`/api/legions?limit=${limit}`);
    if (res.can_mutate_legions !== this.capabilities.canMutateLegions) {
      this.capabilities = { ...this.capabilities, canMutateLegions: res.can_mutate_legions };
      this.emitCapabilities();
    }
    return res;
  }

  async getLegionOverview(legionId: string): Promise<LegionOverview> {
    const url = this.sidecar
      ? `/api/legion/overview?legion_id=${encodeURIComponent(legionId)}`
      : `/api/legions/${encodeURIComponent(legionId)}/overview`;
    return this.getJson<LegionOverview>(url);
  }

  async getLegionBoard(params: GetLegionBoardParams): Promise<DashboardLegionBoardResponse> {
    const qs = new URLSearchParams();
    if (this.sidecar) qs.set("legion_id", params.legionId);
    if (params.channel) qs.set("channel", params.channel);
    if (params.sinceSeq !== undefined) qs.set("since_seq", String(params.sinceSeq));
    if (params.author) qs.set("author", params.author);
    if (params.query) qs.set("query", params.query);
    if (params.tag) qs.set("tag", params.tag);
    if (params.limit) qs.set("limit", String(params.limit));
    const url = this.sidecar
      ? `/api/legion/board?${qs.toString()}`
      : `/api/legions/${encodeURIComponent(params.legionId)}/board?${qs.toString()}`;
    return this.getJson<DashboardLegionBoardResponse>(url);
  }

  async getLegionRaw(legionId: string, file: LegionRawFileKind): Promise<DashboardLegionRawResponse> {
    const url = this.sidecar
      ? `/api/legion/raw?legion_id=${encodeURIComponent(legionId)}&file=${encodeURIComponent(file)}`
      : `/api/legions/${encodeURIComponent(legionId)}/raw?file=${encodeURIComponent(file)}`;
    return this.getJson<DashboardLegionRawResponse>(url);
  }

  async runLegionAction(req: LegionActionRequest): Promise<Record<string, unknown>> {
    const res = await this.doFetch("/api/legions/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      cache: "no-store",
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Legion action failed (${res.status})`);
    }
    return data;
  }

  async openFileInPane(absPath: string, line?: number): Promise<boolean> {
    if (this.sidecar?.ui?.toggleAuxPane) {
      try {
        await this.sidecar.ui.toggleAuxPane({
          tabType: "fileView",
          uri: pathToFileUri(absPath),
        });
        return true;
      } catch {
        return false;
      }
    }
    if (this.vscodeBridgeToken && typeof window !== "undefined" && window.parent !== window) {
      try {
        window.parent.postMessage(
          {
            type: "marshai:openFile",
            token: this.vscodeBridgeToken,
            path: absPath,
            ...(line !== undefined ? { line } : {}),
          },
          "*"
        );
        return true;
      } catch {
        return false;
      }
    }
    const deepLink = buildEditorDeepLink(this.capabilities.editorScheme, absPath, line);
    if (deepLink) {
      return triggerEditorDeepLink(deepLink);
    }
    return false;
  }

  async attachContextToChat(): Promise<boolean> {
    return false;
  }

  async syncAttachedContext(): Promise<boolean> {
    return false;
  }

  async clearAttachedContext(): Promise<boolean> {
    return false;
  }

  async startBackgroundConversation(prompt: string): Promise<boolean> {
    if (this.vscodeBridgeToken && typeof window !== "undefined" && window.parent !== window) {
      try {
        window.parent.postMessage(
          {
            type: "marshai:sendToChat",
            token: this.vscodeBridgeToken,
            prompt,
          },
          "*"
        );
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async openExternalLink(url: string): Promise<boolean> {
    if (!/^https?:\/\//i.test(url) && !isAllowedEditorUri(url)) return false;
    if (this.sidecar?.ui?.openExternal) {
      try {
        await this.sidecar.ui.openExternal(url);
        return true;
      } catch {
        return false;
      }
    }
    if (isAllowedEditorUri(url)) return triggerEditorDeepLink(url);
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }

  getDisplayMode(): DisplayMode {
    return "inline";
  }

  onDisplayModeChange(): () => void {
    return () => undefined;
  }

  onCapabilitiesChange(cb: (caps: HostCapabilitiesSummary) => void): () => void {
    this.capListeners.add(cb);
    return () => {
      this.capListeners.delete(cb);
    };
  }

  async requestDisplayMode(): Promise<DisplayMode | null> {
    return null;
  }

  dispose(): void {
    this.capListeners.clear();
    this.mediaQuery?.removeEventListener?.("change", this.onThemeChange);
  }
}

interface OpenAiWidgetBridge {
  callTool?: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  requestDisplayMode?: (opts: {
    mode: "inline" | "fullscreen" | "pip";
  }) => Promise<{ mode?: DisplayMode } | void>;
  sendFollowUpMessage?: (opts: { prompt: string }) => Promise<void>;
  setWidgetState?: (state: Record<string, unknown>) => Promise<void> | void;
  openExternal?: (opts: { href: string }) => Promise<void> | void;
  theme?: "light" | "dark";
  displayMode?: DisplayMode;
  toolOutput?: unknown;
}

function getOpenAiBridge(): OpenAiWidgetBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { openai?: OpenAiWidgetBridge }).openai;
  if (!candidate || typeof candidate !== "object" || typeof candidate.callTool !== "function") {
    return null;
  }
  return candidate;
}

const MCP_ENVELOPE_KEYS = new Set(["isError", "structuredContent", "content", "_meta", "error"]);

function isDomainPayloadObject(rec: Record<string, unknown>): boolean {
  // Known MarshAI domain responses (e.g. DashboardTaskDetail has `task` + `result`,
  // DashboardLegionRawResponse has `legion_id` + `file` + `content: string`).
  return (
    "task" in rec ||
    "tasks" in rec ||
    "legion" in rec ||
    "legions" in rec ||
    "executors" in rec ||
    "summary" in rec ||
    "events" in rec ||
    ("legion_id" in rec && "file" in rec)
  );
}

export function unwrapOpenAiToolResult<T>(name: string, raw: unknown, depth = 0): T {
  if (depth > 3) {
    throw new Error(`Nested tool response exceeded max depth for ${name}`);
  }
  if (typeof raw === "string") {
    return JSON.parse(raw) as T;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const contentBlocks = Array.isArray(rec.content)
      ? (rec.content as Array<{ type?: string; text?: string }>)
      : null;

    if (rec.isError === true) {
      const sc =
        rec.structuredContent && typeof rec.structuredContent === "object"
          ? (rec.structuredContent as { error?: string })
          : undefined;
      const text =
        sc?.error ||
        (typeof rec.error === "string" ? rec.error : undefined) ||
        contentBlocks?.find((c) => c?.type === "text")?.text ||
        `Tool ${name} failed`;
      throw new Error(text);
    }

    if (rec.structuredContent !== undefined) {
      return rec.structuredContent as T;
    }

    // Only unwrap `result` when this is an RPC/bridge wrapper rather than a domain object
    // such as DashboardTaskDetail (which legitimately carries `task` + `result?: StructuredTaskResult`).
    if ("result" in rec && rec.result !== undefined && !isDomainPayloadObject(rec)) {
      return unwrapOpenAiToolResult<T>(name, rec.result, depth + 1);
    }

    if (contentBlocks) {
      const textBlock = contentBlocks.find((c) => c?.type === "text" && typeof c.text === "string");
      if (textBlock?.text) {
        return JSON.parse(textBlock.text) as T;
      }
      throw new Error(`Empty response from ${name}`);
    }

    const keys = Object.keys(rec);
    if (keys.length > 0 && keys.some((k) => !MCP_ENVELOPE_KEYS.has(k))) {
      return raw as T;
    }
  }
  throw new Error(`Empty response from ${name}`);
}

class OpenAiWidgetDashboardClient implements DashboardClient {
  private readonly bridge: OpenAiWidgetBridge;
  private readonly widget: ReturnType<typeof createOpenAiWindowBridge>;
  private bootstrapCb: ((payload: DashboardBootstrapPayload) => void) | null = null;
  private pendingBootstrap: DashboardBootstrapPayload | null = null;
  private lastBootstrapRef: unknown = null;
  private displayMode: DisplayMode = "inline";
  private readonly displayModeListeners = new Set<
    (mode: DisplayMode, canToggleFullscreen: boolean) => void
  >();
  capabilities: HostCapabilitiesSummary;

  private readonly onGlobalsEvent = (event: Event) => {
    const detail = (event as CustomEvent<{ globals?: Partial<OpenAiWidgetBridge> }>).detail;
    const globals = detail?.globals;
    const theme = globals?.theme ?? this.bridge.theme;
    if (theme === "light" || theme === "dark") {
      syncHostTheme(theme);
    }
    const nextMode = normalizeDisplayMode(globals?.displayMode ?? this.bridge.displayMode);
    if (nextMode && nextMode !== this.displayMode) {
      this.displayMode = nextMode;
      this.emitDisplayMode();
    }
    const nextOut = globals && "toolOutput" in globals ? globals.toolOutput : this.bridge.toolOutput;
    if (nextOut && nextOut !== this.lastBootstrapRef && isBootstrapPayload(nextOut)) {
      this.lastBootstrapRef = nextOut;
      if (this.bootstrapCb) {
        this.bootstrapCb(nextOut);
      } else {
        this.pendingBootstrap = nextOut;
      }
    }
  };

  constructor(bridge: OpenAiWidgetBridge) {
    this.bridge = bridge;
    this.widget = createOpenAiWindowBridge({ openai: bridge });
    initThemeController();
    if (bridge.theme === "light" || bridge.theme === "dark") {
      syncHostTheme(bridge.theme);
    }
    const initialMode = normalizeDisplayMode(bridge.displayMode);
    if (initialMode) {
      this.displayMode = initialMode;
    }
    if (isBootstrapPayload(bridge.toolOutput)) {
      this.lastBootstrapRef = bridge.toolOutput;
      this.pendingBootstrap = bridge.toolOutput;
    }
    this.capabilities = {
      mode: "openai",
      editorScheme: "copy",
      canOpenFileInPane: false,
      canUpdateModelContext: false,
      canSendMessage: typeof bridge.sendFollowUpMessage === "function",
      canOpenExternalLink: typeof bridge.openExternal === "function",
      canCancelTasks: true,
      canMutateLegions: true,
      canToggleFullscreen: typeof bridge.requestDisplayMode === "function",
    };
    if (typeof window !== "undefined") {
      window.addEventListener("openai:set_globals", this.onGlobalsEvent);
    }
  }

  private emitDisplayMode(): void {
    for (const cb of this.displayModeListeners) {
      cb(this.displayMode, this.capabilities.canToggleFullscreen);
    }
  }

  onBootstrap(cb: (payload: DashboardBootstrapPayload) => void): void {
    this.bootstrapCb = cb;
    if (this.pendingBootstrap) {
      const payload = this.pendingBootstrap;
      this.pendingBootstrap = null;
      cb(payload);
    }
  }

  private async callAppTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    if (!this.bridge.callTool) {
      throw new Error("OpenAI widget bridge callTool unavailable");
    }
    const raw = await this.widget.callTool(name, args);
    return unwrapOpenAiToolResult<T>(name, raw);
  }

  async listTasks(params: ListTasksParams): Promise<DashboardTasksResponse> {
    return this.callAppTool<DashboardTasksResponse>("marshai_app_tasks", {
      ...(params.status ? { status: params.status } : {}),
      ...(params.executor ? { executor: params.executor } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.query ? { query: params.query } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    });
  }

  async getTaskDetail(taskId: string): Promise<DashboardTaskDetail> {
    return this.callAppTool<DashboardTaskDetail>("marshai_app_task_detail", {
      task_id: taskId,
    });
  }

  async getTaskLog(params: GetLogParams): Promise<TaskLogResponse> {
    return this.callAppTool<TaskLogResponse>("marshai_app_task_log", {
      task_id: params.taskId,
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.cursorByte !== undefined ? { cursor_byte: params.cursorByte } : {}),
      ...(params.beforeByte !== undefined ? { before_byte: params.beforeByte } : {}),
      ...(params.maxBytes !== undefined ? { max_bytes: params.maxBytes } : {}),
    });
  }

  async getTaskDiff(taskId: string): Promise<TaskGitDiffReport> {
    return this.callAppTool<TaskGitDiffReport>("marshai_app_task_diff", {
      task_id: taskId,
    });
  }

  async getStats(params: GetStatsParams): Promise<TaskStatsReport> {
    return this.callAppTool<TaskStatsReport>("marshai_app_stats", {
      ...(params.since ? { since: params.since } : {}),
      ...(params.executor ? { executor: params.executor } : {}),
      ...(params.kind ? { kind: params.kind } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
    });
  }

  async getExecutors(options?: GetExecutorsParams): Promise<DashboardExecutorsResponse> {
    return this.callAppTool<DashboardExecutorsResponse>("marshai_app_executors", executorParams(options));
  }

  async cancelTask(
    taskId: string
  ): Promise<{ ok: boolean; signal_sent: boolean; message: string; task: DashboardTaskItem }> {
    return this.callAppTool("marshai_app_cancel", {
      task_id: taskId,
      confirm: true,
    });
  }

  async listLegions(limit = 50): Promise<DashboardLegionsResponse> {
    return this.callAppTool<DashboardLegionsResponse>("marshai_app_legions", { limit });
  }

  async getLegionOverview(legionId: string): Promise<LegionOverview> {
    return this.callAppTool<LegionOverview>("marshai_app_legion_overview", {
      legion_id: legionId,
    });
  }

  async getLegionBoard(params: GetLegionBoardParams): Promise<DashboardLegionBoardResponse> {
    return this.callAppTool<DashboardLegionBoardResponse>("marshai_app_legion_board", {
      legion_id: params.legionId,
      ...(params.channel ? { channel: params.channel } : {}),
      ...(params.sinceSeq !== undefined ? { since_seq: params.sinceSeq } : {}),
      ...(params.author ? { author: params.author } : {}),
      ...(params.query ? { query: params.query } : {}),
      ...(params.tag ? { tag: params.tag } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    });
  }

  async getLegionRaw(legionId: string, file: LegionRawFileKind): Promise<DashboardLegionRawResponse> {
    return this.callAppTool<DashboardLegionRawResponse>("marshai_app_legion_raw", {
      legion_id: legionId,
      file,
    });
  }

  async runLegionAction(req: LegionActionRequest): Promise<Record<string, unknown>> {
    return this.callAppTool<Record<string, unknown>>(
      "marshai_app_legion_action",
      { ...req }
    );
  }

  async openFileInPane(): Promise<boolean> {
    return false;
  }

  async attachContextToChat(): Promise<boolean> {
    return false;
  }

  async syncAttachedContext(): Promise<boolean> {
    return false;
  }

  async clearAttachedContext(): Promise<boolean> {
    return false;
  }

  async startBackgroundConversation(prompt: string): Promise<boolean> {
    if (!this.bridge.sendFollowUpMessage) return false;
    try {
      await this.widget.sendMessage(prompt);
      return true;
    } catch {
      return false;
    }
  }

  async openExternalLink(url: string): Promise<boolean> {
    if (!/^https?:\/\//i.test(url) && !isAllowedEditorUri(url)) return false;
    if (!this.bridge.openExternal) return false;
    try {
      if (isAllowedEditorUri(url)) await this.bridge.openExternal({ href: url });
      else await this.widget.openLink(url);
      return true;
    } catch {
      return false;
    }
  }

  getDisplayMode(): DisplayMode {
    return this.displayMode;
  }

  onDisplayModeChange(
    cb: (mode: DisplayMode, canToggleFullscreen: boolean) => void
  ): () => void {
    this.displayModeListeners.add(cb);
    return () => {
      this.displayModeListeners.delete(cb);
    };
  }

  onCapabilitiesChange(): () => void {
    return () => undefined;
  }

  async requestDisplayMode(mode: "inline" | "fullscreen"): Promise<DisplayMode | null> {
    if (!this.bridge.requestDisplayMode) return null;
    try {
      const res = await this.bridge.requestDisplayMode({ mode });
      const effective =
        normalizeDisplayMode(res?.mode) ??
        normalizeDisplayMode(this.bridge.displayMode) ??
        mode;
      this.displayMode = effective;
      this.emitDisplayMode();
      return effective;
    } catch {
      return null;
    }
  }

  dispose(): void {
    if (typeof window !== "undefined") {
      window.removeEventListener("openai:set_globals", this.onGlobalsEvent);
    }
    this.displayModeListeners.clear();
  }
}

const AUX_PANE_METHOD = "com.google.antigravity/toggle-aux-pane";
const EDITOR_LINK_METHOD = "ui/open-link";

// Endogent restricts openLink to HTTP(S) and has no arbitrary host RPC. Translate just
// these two calls at dispatch so its request IDs, origin pinning and cleanup still apply.
function dashboardTransport(): Pick<PostMessageOptions, "host" | "view"> {
  const parent = window.parent;
  const host = {
    postMessage(message: unknown, targetOrigin: string) {
      const rpc = message as { method?: string; params?: Metadata };
      const name = rpc.method === "tools/call" && rpc.params?.name;
      if (name === AUX_PANE_METHOD || name === EDITOR_LINK_METHOD) {
        message = { ...rpc, method: name, params: rpc.params?.arguments };
      } else if (rpc.method === "ui/message") {
        message = {
          ...rpc,
          params: {
            ...rpc.params,
            _meta: { "com.google.antigravity/message": { target: "new" } },
          },
        };
      }
      parent.postMessage(message, targetOrigin);
    },
  };
  let receive: Parameters<PostMessageOptions["view"]["addEventListener"]>[1];
  function forward({ origin, source, data }: MessageEvent) {
    if (source === parent) receive({ origin, source: host, data });
  }
  return {
    host,
    view: {
      addEventListener(type, listener) {
        receive = listener;
        window.addEventListener(type, forward);
      },
      removeEventListener(type) {
        window.removeEventListener(type, forward);
      },
    },
  };
}

function observeDashboardSize(app: EndogentClient): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  const root = document.documentElement;
  return observeAutoResize(
    () => {
      const previous = root.style.height;
      root.style.height = "max-content";
      const height = Math.ceil(root.getBoundingClientRect().height);
      root.style.height = previous;
      return { width: Math.ceil(window.innerWidth), height };
    },
    (size) => { void app.notifySizeChanged(size).catch(() => undefined); },
    {
      subscribe(schedule) {
        const observer = new ResizeObserver(schedule);
        observer.observe(root);
        observer.observe(document.body);
        return () => observer.disconnect();
      },
    }
  );
}

class McpAppDashboardClient implements DashboardClient {
  private readonly app: EndogentClient;
  private stopResize?: () => void;
  private nextMessageId = 0;
  private bootstrapCb: ((payload: DashboardBootstrapPayload) => void) | null = null;
  private pendingBootstrap: DashboardBootstrapPayload | null = null;
  private auxPaneSupported = true;
  private displayMode: DisplayMode = "inline";
  private readonly displayModeListeners = new Set<
    (mode: DisplayMode, canToggleFullscreen: boolean) => void
  >();
  private readonly capListeners = new Set<(caps: HostCapabilitiesSummary) => void>();
  capabilities: HostCapabilitiesSummary = {
    mode: "mcp",
    editorScheme: "antigravity-pane",
    canOpenFileInPane: true,
    canUpdateModelContext: false,
    canSendMessage: false,
    canOpenExternalLink: false,
    canCancelTasks: true,
    canMutateLegions: true,
    canToggleFullscreen: false,
  };

  private constructor(app: EndogentClient) {
    this.app = app;
  }

  private emitCapabilities(): void {
    for (const cb of this.capListeners) {
      cb(this.capabilities);
    }
  }

  private emitDisplayMode(): void {
    for (const cb of this.displayModeListeners) {
      cb(this.displayMode, this.capabilities.canToggleFullscreen);
    }
  }

  private syncHostDisplayMode(ctx: Metadata): void {
    let changed = false;
    const nextMode = normalizeDisplayMode(ctx.displayMode);
    if (nextMode && nextMode !== this.displayMode) {
      this.displayMode = nextMode;
      changed = true;
    }
    if (Array.isArray(ctx.availableDisplayModes)) {
      const canFs = ctx.availableDisplayModes.includes("fullscreen");
      if (canFs !== this.capabilities.canToggleFullscreen) {
        this.capabilities = { ...this.capabilities, canToggleFullscreen: canFs };
        changed = true;
      }
    }
    if (changed) {
      this.emitDisplayMode();
    }
  }

  private applyBootstrapEditorScheme(payload: DashboardBootstrapPayload): void {
    const scheme = normalizeEditorScheme(payload.editor_scheme);
    if (!scheme) return;
    const canOpen =
      scheme === "antigravity-pane"
        ? this.auxPaneSupported
        : scheme === "copy"
          ? false
          : this.capabilities.canOpenExternalLink;
    this.capabilities = {
      ...this.capabilities,
      editorScheme: scheme,
      canOpenFileInPane: canOpen,
    };
    this.emitCapabilities();
  }

  static async create(): Promise<McpAppDashboardClient> {
    initThemeController();
    const app = createEndogentClient({
      transport: "postMessage",
      appInfo: { name: "MarshAI Dashboard", version: "0.4.1" },
      timeoutMs: 60_000,
      ...dashboardTransport(),
    });
    const client = new McpAppDashboardClient(app);

    // Hosts can deliver the initial result as soon as they receive ui/notifications/initialized.
    app.onToolResult((result) => {
      const sc = result.structuredContent;
      if (isBootstrapPayload(sc)) {
        client.applyBootstrapEditorScheme(sc);
        if (client.bootstrapCb) {
          client.bootstrapCb(sc);
        } else {
          client.pendingBootstrap = sc;
        }
      }
    });

    app.onHostContext((ctx) => {
      applyHostContext(ctx);
      client.syncHostDisplayMode(ctx);
    });
    app.onHostRequest("ui/resource-teardown", () => {
      client.stopResize?.();
      return {};
    });

    // Limit only the handshake. Long-running dashboard actions need the normal RPC timeout.
    const timeout = setTimeout(() => app.close(), MCP_APP_CONNECT_TIMEOUT_MS);
    try {
      const hostCaps = await app.initialize();
      client.capabilities = {
        ...client.capabilities,
        canUpdateModelContext: Boolean(hostCaps.updateModelContext),
        canSendMessage: Boolean(hostCaps.message),
        canOpenExternalLink: Boolean(hostCaps.openLinks),
      };
      if (client.pendingBootstrap) client.applyBootstrapEditorScheme(client.pendingBootstrap);
      client.stopResize = observeDashboardSize(app);
    } catch (error) {
      client.dispose();
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    return client;
  }

  onBootstrap(cb: (payload: DashboardBootstrapPayload) => void): void {
    this.bootstrapCb = cb;
    if (this.pendingBootstrap) {
      const payload = this.pendingBootstrap;
      this.pendingBootstrap = null;
      cb(payload);
    }
  }

  private async callAppTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const { isError, structuredContent, content } = await this.app.callTool(name, args) as Metadata;
    return unwrapOpenAiToolResult<T>(name, { isError, structuredContent, content });
  }

  private async requestHost(
    method: typeof AUX_PANE_METHOD | typeof EDITOR_LINK_METHOD,
    params: Metadata
  ): Promise<boolean> {
    const result = await this.app.callTool(method, params) as Metadata;
    return !result.isError;
  }

  async listTasks(params: ListTasksParams): Promise<DashboardTasksResponse> {
    return this.callAppTool<DashboardTasksResponse>("marshai_app_tasks", {
      ...(params.status ? { status: params.status } : {}),
      ...(params.executor ? { executor: params.executor } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.query ? { query: params.query } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    });
  }

  async getTaskDetail(taskId: string): Promise<DashboardTaskDetail> {
    return this.callAppTool<DashboardTaskDetail>("marshai_app_task_detail", {
      task_id: taskId,
    });
  }

  async getTaskLog(params: GetLogParams): Promise<TaskLogResponse> {
    return this.callAppTool<TaskLogResponse>("marshai_app_task_log", {
      task_id: params.taskId,
      ...(params.mode ? { mode: params.mode } : {}),
      ...(params.cursorByte !== undefined ? { cursor_byte: params.cursorByte } : {}),
      ...(params.beforeByte !== undefined ? { before_byte: params.beforeByte } : {}),
      ...(params.maxBytes !== undefined ? { max_bytes: params.maxBytes } : {}),
    });
  }

  async getTaskDiff(taskId: string): Promise<TaskGitDiffReport> {
    return this.callAppTool<TaskGitDiffReport>("marshai_app_task_diff", {
      task_id: taskId,
    });
  }

  async getStats(params: GetStatsParams): Promise<TaskStatsReport> {
    return this.callAppTool<TaskStatsReport>("marshai_app_stats", {
      ...(params.since ? { since: params.since } : {}),
      ...(params.executor ? { executor: params.executor } : {}),
      ...(params.kind ? { kind: params.kind } : {}),
      ...(params.cwd ? { cwd: params.cwd } : {}),
    });
  }

  async getExecutors(options?: GetExecutorsParams): Promise<DashboardExecutorsResponse> {
    return this.callAppTool<DashboardExecutorsResponse>("marshai_app_executors", executorParams(options));
  }

  async cancelTask(
    taskId: string
  ): Promise<{ ok: boolean; signal_sent: boolean; message: string; task: DashboardTaskItem }> {
    return this.callAppTool("marshai_app_cancel", {
      task_id: taskId,
      confirm: true,
    });
  }

  async listLegions(limit = 50): Promise<DashboardLegionsResponse> {
    return this.callAppTool<DashboardLegionsResponse>("marshai_app_legions", { limit });
  }

  async getLegionOverview(legionId: string): Promise<LegionOverview> {
    return this.callAppTool<LegionOverview>("marshai_app_legion_overview", {
      legion_id: legionId,
    });
  }

  async getLegionBoard(params: GetLegionBoardParams): Promise<DashboardLegionBoardResponse> {
    return this.callAppTool<DashboardLegionBoardResponse>("marshai_app_legion_board", {
      legion_id: params.legionId,
      ...(params.channel ? { channel: params.channel } : {}),
      ...(params.sinceSeq !== undefined ? { since_seq: params.sinceSeq } : {}),
      ...(params.author ? { author: params.author } : {}),
      ...(params.query ? { query: params.query } : {}),
      ...(params.tag ? { tag: params.tag } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    });
  }

  async getLegionRaw(legionId: string, file: LegionRawFileKind): Promise<DashboardLegionRawResponse> {
    return this.callAppTool<DashboardLegionRawResponse>("marshai_app_legion_raw", {
      legion_id: legionId,
      file,
    });
  }

  async runLegionAction(req: LegionActionRequest): Promise<Record<string, unknown>> {
    return this.callAppTool<Record<string, unknown>>(
      "marshai_app_legion_action",
      { ...req }
    );
  }

  async openFileInPane(absPath: string, line?: number): Promise<boolean> {
    const scheme = this.capabilities.editorScheme;
    if (scheme === "copy") {
      return false;
    }
    if (scheme !== "antigravity-pane") {
      const deepLink = buildEditorDeepLink(scheme, absPath, line);
      return deepLink ? this.openExternalLink(deepLink) : false;
    }
    if (!this.auxPaneSupported) return false;
    try {
      return await this.requestHost(AUX_PANE_METHOD, { tabType: "fileView", uri: pathToFileUri(absPath) });
    } catch {
      this.auxPaneSupported = false;
      this.capabilities = { ...this.capabilities, canOpenFileInPane: false };
      this.emitCapabilities();
      return false;
    }
  }

  async attachContextToChat(label: string, text: string): Promise<boolean> {
    if (!this.capabilities.canUpdateModelContext) return false;
    try {
      await this.app.updateModelContext([
        { type: "text", text, _meta: { "com.google.antigravity/ui": { label } } },
      ]);
      return true;
    } catch {
      return false;
    }
  }

  async syncAttachedContext(blocks: string[]): Promise<boolean> {
    if (!this.capabilities.canUpdateModelContext) return false;
    try {
      await this.app.updateModelContext(blocks.map((text) => ({ type: "text", text })));
      return true;
    } catch {
      return false;
    }
  }

  clearAttachedContext(): Promise<boolean> {
    return this.syncAttachedContext([]);
  }

  async startBackgroundConversation(prompt: string): Promise<boolean> {
    if (!this.capabilities.canSendMessage) return false;
    try {
      const res = await this.app.sendMessage(prompt, { idempotencyKey: String(++this.nextMessageId) });
      return res.status === "sent";
    } catch {
      return false;
    }
  }

  async openExternalLink(url: string): Promise<boolean> {
    if (!/^https?:\/\//i.test(url) && !isAllowedEditorUri(url)) return false;
    if (!this.capabilities.canOpenExternalLink) return false;
    try {
      if (isAllowedEditorUri(url)) return await this.requestHost(EDITOR_LINK_METHOD, { url });
      const res = await this.app.openLink(url);
      return !res.isError;
    } catch {
      return false;
    }
  }

  getDisplayMode(): DisplayMode {
    return this.displayMode;
  }

  onDisplayModeChange(
    cb: (mode: DisplayMode, canToggleFullscreen: boolean) => void
  ): () => void {
    this.displayModeListeners.add(cb);
    return () => {
      this.displayModeListeners.delete(cb);
    };
  }

  onCapabilitiesChange(cb: (caps: HostCapabilitiesSummary) => void): () => void {
    this.capListeners.add(cb);
    return () => {
      this.capListeners.delete(cb);
    };
  }

  async requestDisplayMode(mode: "inline" | "fullscreen"): Promise<DisplayMode | null> {
    if (!this.capabilities.canToggleFullscreen) return null;
    try {
      const res = await this.app.requestDisplayMode(mode);
      const effective = normalizeDisplayMode(res?.mode) ?? mode;
      this.displayMode = effective;
      this.emitDisplayMode();
      return effective;
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.capListeners.clear();
    this.displayModeListeners.clear();
    this.stopResize?.();
    this.app.close();
  }
}

const MCP_APP_CONNECT_TIMEOUT_MS = 4000;

export async function createDashboardClient(): Promise<DashboardClient> {
  const sidecar = getAntigravitySidecar();
  if (sidecar) return HttpDashboardClient.create({ sidecar });

  const vscodeBridgeToken = getVscodeBridgeToken();
  if (vscodeBridgeToken) return HttpDashboardClient.create({ vscodeBridgeToken });

  // Codex Desktop also injects window.openai, but waits for the SEP-1865 handshake.
  if (typeof window !== "undefined" && window.parent !== window) {
    try {
      return await McpAppDashboardClient.create();
    } catch {
      // Legacy widgets and plain iframe previews may not implement SEP-1865.
    }
  }
  const openai = getOpenAiBridge();
  if (openai) return new OpenAiWidgetDashboardClient(openai);
  return HttpDashboardClient.create();
}
