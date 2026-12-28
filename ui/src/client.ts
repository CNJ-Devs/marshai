import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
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
import { pathToFileUri } from "./utils";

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
  getExecutors(checkHealth?: boolean): Promise<DashboardExecutorsResponse>;
  cancelTask(
    taskId: string
  ): Promise<{ ok: boolean; signal_sent: boolean; message: string; task: DashboardTaskItem }>;
  listLegions(limit?: number): Promise<DashboardLegionsResponse>;
  getLegionOverview(legionId: string): Promise<LegionOverview>;
  getLegionBoard(params: GetLegionBoardParams): Promise<DashboardLegionBoardResponse>;
  getLegionRaw(legionId: string, file: LegionRawFileKind): Promise<DashboardLegionRawResponse>;
  runLegionAction(req: LegionActionRequest): Promise<Record<string, unknown>>;
  openFileInPane(absPath: string): Promise<boolean>;
  attachContextToChat(label: string, text: string): Promise<boolean>;
  startBackgroundConversation(prompt: string): Promise<boolean>;
  openExternalLink(url: string): Promise<boolean>;
  getDisplayMode(): DisplayMode;
  onDisplayModeChange(
    cb: (mode: DisplayMode, canToggleFullscreen: boolean) => void
  ): () => void;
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

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    const resolved = syncHostTheme(ctx.theme === "light" ? "light" : "dark");
    applyDocumentTheme(resolved);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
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

function getAntigravitySidecar(): AntigravitySidecarBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { sidecar?: AntigravitySidecarBridge }).sidecar;
  if (!candidate || typeof candidate !== "object") return null;
  return candidate;
}

class HttpDashboardClient implements DashboardClient {
  private readonly sidecar: AntigravitySidecarBridge | null;
  capabilities: HostCapabilitiesSummary;

  private mediaQuery: MediaQueryList | null = null;
  private onThemeChange = () => {
    syncOsTheme();
  };

  constructor(options?: { sidecar?: AntigravitySidecarBridge | null }) {
    this.sidecar = options?.sidecar ?? null;
    this.capabilities = {
      mode: "http",
      canOpenFileInPane: Boolean(this.sidecar?.ui?.toggleAuxPane),
      canUpdateModelContext: false,
      canSendMessage: false,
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

  async getExecutors(checkHealth = false): Promise<DashboardExecutorsResponse> {
    return this.getJson<DashboardExecutorsResponse>(
      `/api/executors${checkHealth ? "?check_health=true" : ""}`
    );
  }

  async cancelTask(): Promise<never> {
    throw new Error(
      "Cancel is disabled in standalone read-only HTTP mode. Use marshai_cancel in your Commander host."
    );
  }

  async listLegions(limit = 50): Promise<DashboardLegionsResponse> {
    const res = await this.getJson<DashboardLegionsResponse>(`/api/legions?limit=${limit}`);
    this.capabilities = { ...this.capabilities, canMutateLegions: res.can_mutate_legions };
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

  async openFileInPane(absPath: string): Promise<boolean> {
    if (!this.sidecar?.ui?.toggleAuxPane) {
      return false;
    }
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

  async attachContextToChat(): Promise<boolean> {
    return false;
  }

  async startBackgroundConversation(): Promise<boolean> {
    return false;
  }

  async openExternalLink(url: string): Promise<boolean> {
    if (!/^https?:\/\//i.test(url)) return false;
    if (this.sidecar?.ui?.openExternal) {
      try {
        await this.sidecar.ui.openExternal(url);
        return true;
      } catch {
        return false;
      }
    }
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }

  getDisplayMode(): DisplayMode {
    return "inline";
  }

  onDisplayModeChange(): () => void {
    return () => undefined;
  }

  async requestDisplayMode(): Promise<DisplayMode | null> {
    return null;
  }

  dispose(): void {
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
      const resolved = syncHostTheme(theme);
      applyDocumentTheme(resolved);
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
    initThemeController();
    if (bridge.theme === "light" || bridge.theme === "dark") {
      const resolved = syncHostTheme(bridge.theme);
      applyDocumentTheme(resolved);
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
    const raw = await this.bridge.callTool(name, args);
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

  async getExecutors(checkHealth = false): Promise<DashboardExecutorsResponse> {
    return this.callAppTool<DashboardExecutorsResponse>("marshai_app_executors", {
      check_health: checkHealth,
    });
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
      req as unknown as Record<string, unknown>
    );
  }

  async openFileInPane(): Promise<boolean> {
    return false;
  }

  async attachContextToChat(): Promise<boolean> {
    return false;
  }

  async startBackgroundConversation(prompt: string): Promise<boolean> {
    if (!this.bridge.sendFollowUpMessage) return false;
    try {
      await this.bridge.sendFollowUpMessage({ prompt });
      return true;
    } catch {
      return false;
    }
  }

  async openExternalLink(url: string): Promise<boolean> {
    if (!/^https?:\/\//i.test(url)) return false;
    if (!this.bridge.openExternal) return false;
    try {
      await this.bridge.openExternal({ href: url });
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

class McpAppDashboardClient implements DashboardClient {
  private readonly app: App;
  private bootstrapCb: ((payload: DashboardBootstrapPayload) => void) | null = null;
  private pendingBootstrap: DashboardBootstrapPayload | null = null;
  private auxPaneSupported = true;
  private displayMode: DisplayMode = "inline";
  private readonly displayModeListeners = new Set<
    (mode: DisplayMode, canToggleFullscreen: boolean) => void
  >();
  capabilities: HostCapabilitiesSummary = {
    mode: "mcp",
    canOpenFileInPane: true,
    canUpdateModelContext: false,
    canSendMessage: false,
    canOpenExternalLink: false,
    canCancelTasks: true,
    canMutateLegions: true,
    canToggleFullscreen: false,
  };

  private constructor(app: App) {
    this.app = app;
  }

  private emitDisplayMode(): void {
    for (const cb of this.displayModeListeners) {
      cb(this.displayMode, this.capabilities.canToggleFullscreen);
    }
  }

  private syncHostDisplayMode(ctx: McpUiHostContext | undefined): void {
    if (!ctx) return;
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

  static async create(): Promise<McpAppDashboardClient> {
    initThemeController();
    const app = new App({ name: "MarshAI Dashboard", version: "0.4.1" }, {});
    const client = new McpAppDashboardClient(app);

    // Register handlers BEFORE connect() so initial tool input/result notifications are never missed.
    app.ontoolresult = (result) => {
      const sc = result.structuredContent as DashboardBootstrapPayload | undefined;
      if (isBootstrapPayload(sc)) {
        if (client.bootstrapCb) {
          client.bootstrapCb(sc);
        } else {
          client.pendingBootstrap = sc;
        }
      }
    };

    app.onhostcontextchanged = (ctx) => {
      applyHostContext(ctx);
      client.syncHostDisplayMode(ctx);
    };

    await app.connect();
    const hostCtx = app.getHostContext();
    applyHostContext(hostCtx);

    const hostCaps = app.getHostCapabilities();
    const initialCanFs = Boolean(hostCtx?.availableDisplayModes?.includes("fullscreen"));
    const initialMode = normalizeDisplayMode(hostCtx?.displayMode) ?? "inline";
    client.displayMode = initialMode;
    client.capabilities = {
      mode: "mcp",
      canOpenFileInPane: true,
      canUpdateModelContext: Boolean(hostCaps?.updateModelContext),
      canSendMessage: Boolean(hostCaps?.message),
      canOpenExternalLink: Boolean(hostCaps?.openLinks),
      canCancelTasks: true,
      canMutateLegions: true,
      canToggleFullscreen: initialCanFs,
    };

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
    const res = await this.app.callServerTool({ name, arguments: args });
    const sc = res.structuredContent as (T & { error?: string }) | undefined;
    if (res.isError) {
      const text =
        sc?.error ||
        (res.content?.find((c) => c.type === "text") as { text?: string } | undefined)?.text ||
        `Tool ${name} failed`;
      throw new Error(text);
    }
    if (sc !== undefined) {
      return sc;
    }
    const textBlock = res.content?.find((c) => c.type === "text") as { text?: string } | undefined;
    if (textBlock?.text) {
      return JSON.parse(textBlock.text) as T;
    }
    throw new Error(`Empty response from ${name}`);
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

  async getExecutors(checkHealth = false): Promise<DashboardExecutorsResponse> {
    return this.callAppTool<DashboardExecutorsResponse>("marshai_app_executors", {
      check_health: checkHealth,
    });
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
      req as unknown as Record<string, unknown>
    );
  }

  async openFileInPane(absPath: string): Promise<boolean> {
    if (!this.auxPaneSupported) return false;
    try {
      const schema = {
        "~standard": {
          version: 1 as const,
          vendor: "marshai",
          validate: (value: unknown) => ({
            value: (value ?? {}) as { isError?: boolean },
          }),
        },
      };
      const result = (await this.app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri: pathToFileUri(absPath) },
        },
        schema
      )) as { isError?: boolean } | undefined;
      return !result?.isError;
    } catch {
      this.auxPaneSupported = false;
      this.capabilities = { ...this.capabilities, canOpenFileInPane: false };
      return false;
    }
  }

  async attachContextToChat(label: string, text: string): Promise<boolean> {
    if (!this.capabilities.canUpdateModelContext) return false;
    try {
      await this.app.updateModelContext({
        content: [
          {
            type: "text",
            text,
            _meta: { "com.google.antigravity/ui": { label } },
          },
        ],
      });
      return true;
    } catch {
      return false;
    }
  }

  async startBackgroundConversation(prompt: string): Promise<boolean> {
    if (!this.capabilities.canSendMessage) return false;
    try {
      const res = await this.app.sendMessage({
        role: "user",
        content: [{ type: "text", text: prompt }],
        _meta: { "com.google.antigravity/message": { target: "new" } },
      } as Parameters<App["sendMessage"]>[0]);
      return !res.isError;
    } catch {
      return false;
    }
  }

  async openExternalLink(url: string): Promise<boolean> {
    if (!/^https?:\/\//i.test(url)) return false;
    if (!this.capabilities.canOpenExternalLink) return false;
    try {
      const res = await this.app.openLink({ url });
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

  async requestDisplayMode(mode: "inline" | "fullscreen"): Promise<DisplayMode | null> {
    if (!this.capabilities.canToggleFullscreen) return null;
    try {
      const res = await this.app.requestDisplayMode({ mode });
      const effective = normalizeDisplayMode(res?.mode) ?? mode;
      this.displayMode = effective;
      this.emitDisplayMode();
      return effective;
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.displayModeListeners.clear();
    void this.app.close().catch(() => undefined);
  }
}

export async function createDashboardClient(): Promise<DashboardClient> {
  // 1. Antigravity Sidecar bridge (`window.sidecar`) boots directly over authenticated sidecar fetch.
  const sidecar = getAntigravitySidecar();
  if (sidecar) {
    return new HttpDashboardClient({ sidecar });
  }
  // 2. OpenAI Apps SDK widget bridge (`window.openai`).
  const openai = getOpenAiBridge();
  if (openai) {
    return new OpenAiWidgetDashboardClient(openai);
  }
  // 3. Standard SEP-1865 MCP Apps iframe (`@modelcontextprotocol/ext-apps`).
  const isEmbedded = typeof window !== "undefined" && window.parent !== window;
  if (isEmbedded) {
    try {
      return await McpAppDashboardClient.create();
    } catch {
      // Fallback to HTTP mode if hosted inside a local iframe preview (e.g. dev wrapper).
    }
  }
  // 4. Standalone local HTTP mode (`marshai ui`).
  return new HttpDashboardClient();
}
