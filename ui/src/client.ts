import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type {
  DashboardBootstrapPayload,
  DashboardExecutorsResponse,
  DashboardSwarmBoardResponse,
  DashboardSwarmRawResponse,
  DashboardSwarmsResponse,
  DashboardTaskDetail,
  DashboardTaskItem,
  DashboardTasksResponse,
  HostCapabilitiesSummary,
  SwarmActionRequest,
  SwarmOverview,
  SwarmRawFileKind,
  SwarmTag,
  TaskGitDiffReport,
  TaskKind,
  TaskLogResponse,
  TaskStatsReport,
  TaskStatus,
} from "./types";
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

export interface GetSwarmBoardParams {
  swarmId: string;
  channel?: string;
  sinceSeq?: number;
  author?: string;
  query?: string;
  tag?: SwarmTag;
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
  listSwarms(limit?: number): Promise<DashboardSwarmsResponse>;
  getSwarmOverview(swarmId: string): Promise<SwarmOverview>;
  getSwarmBoard(params: GetSwarmBoardParams): Promise<DashboardSwarmBoardResponse>;
  getSwarmRaw(swarmId: string, file: SwarmRawFileKind): Promise<DashboardSwarmRawResponse>;
  runSwarmAction(req: SwarmActionRequest): Promise<Record<string, unknown>>;
  openFileInPane(absPath: string): Promise<boolean>;
  attachContextToChat(label: string, text: string): Promise<boolean>;
  openExternalLink(url: string): Promise<boolean>;
  dispose(): void;
}

function applyOsTheme(): void {
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  const theme = prefersDark ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
    document.documentElement.style.colorScheme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

class HttpDashboardClient implements DashboardClient {
  capabilities: HostCapabilitiesSummary = {
    mode: "http",
    canOpenFileInPane: false,
    canUpdateModelContext: false,
    canSendMessage: false,
    canOpenExternalLink: true,
    canCancelTasks: false,
    canMutateSwarms: false,
  };

  private mediaQuery: MediaQueryList | null = null;
  private onThemeChange = () => applyOsTheme();

  constructor() {
    applyOsTheme();
    if (typeof window !== "undefined" && window.matchMedia) {
      this.mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      this.mediaQuery.addEventListener?.("change", this.onThemeChange);
    }
  }

  onBootstrap(_cb: (payload: DashboardBootstrapPayload) => void): void {
    // HTTP mode loads directly via listTasks().
  }

  private async getJson<T>(url: string): Promise<T> {
    const res = await fetch(url, { cache: "no-store" });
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
    return this.getJson<DashboardTaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}`);
  }

  async getTaskLog(params: GetLogParams): Promise<TaskLogResponse> {
    const qs = new URLSearchParams();
    if (params.mode) qs.set("mode", params.mode);
    if (params.cursorByte !== undefined) qs.set("cursor_byte", String(params.cursorByte));
    if (params.beforeByte !== undefined) qs.set("before_byte", String(params.beforeByte));
    if (params.maxBytes !== undefined) qs.set("max_bytes", String(params.maxBytes));
    return this.getJson<TaskLogResponse>(
      `/api/tasks/${encodeURIComponent(params.taskId)}/log?${qs.toString()}`
    );
  }

  async getTaskDiff(taskId: string): Promise<TaskGitDiffReport> {
    return this.getJson<TaskGitDiffReport>(
      `/api/tasks/${encodeURIComponent(taskId)}/diff`
    );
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

  async listSwarms(limit = 50): Promise<DashboardSwarmsResponse> {
    const res = await this.getJson<DashboardSwarmsResponse>(`/api/swarms?limit=${limit}`);
    this.capabilities = { ...this.capabilities, canMutateSwarms: res.can_mutate_swarms };
    return res;
  }

  async getSwarmOverview(swarmId: string): Promise<SwarmOverview> {
    return this.getJson<SwarmOverview>(`/api/swarms/${encodeURIComponent(swarmId)}/overview`);
  }

  async getSwarmBoard(params: GetSwarmBoardParams): Promise<DashboardSwarmBoardResponse> {
    const qs = new URLSearchParams();
    if (params.channel) qs.set("channel", params.channel);
    if (params.sinceSeq !== undefined) qs.set("since_seq", String(params.sinceSeq));
    if (params.author) qs.set("author", params.author);
    if (params.query) qs.set("query", params.query);
    if (params.tag) qs.set("tag", params.tag);
    if (params.limit) qs.set("limit", String(params.limit));
    return this.getJson<DashboardSwarmBoardResponse>(
      `/api/swarms/${encodeURIComponent(params.swarmId)}/board?${qs.toString()}`
    );
  }

  async getSwarmRaw(swarmId: string, file: SwarmRawFileKind): Promise<DashboardSwarmRawResponse> {
    return this.getJson<DashboardSwarmRawResponse>(
      `/api/swarms/${encodeURIComponent(swarmId)}/raw?file=${encodeURIComponent(file)}`
    );
  }

  async runSwarmAction(req: SwarmActionRequest): Promise<Record<string, unknown>> {
    const res = await fetch("/api/swarms/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      cache: "no-store",
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Swarm action failed (${res.status})`);
    }
    return data;
  }

  async openFileInPane(): Promise<boolean> {
    return false;
  }

  async attachContextToChat(): Promise<boolean> {
    return false;
  }

  async openExternalLink(url: string): Promise<boolean> {
    if (!/^https?:\/\//i.test(url)) return false;
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }

  dispose(): void {
    this.mediaQuery?.removeEventListener?.("change", this.onThemeChange);
  }
}

class McpAppDashboardClient implements DashboardClient {
  private readonly app: App;
  private bootstrapCb: ((payload: DashboardBootstrapPayload) => void) | null = null;
  private pendingBootstrap: DashboardBootstrapPayload | null = null;
  private auxPaneSupported = true;
  capabilities: HostCapabilitiesSummary = {
    mode: "mcp",
    canOpenFileInPane: true,
    canUpdateModelContext: false,
    canSendMessage: false,
    canOpenExternalLink: false,
    canCancelTasks: true,
    canMutateSwarms: true,
  };

  private constructor(app: App) {
    this.app = app;
  }

  static async create(): Promise<McpAppDashboardClient> {
    const app = new App({ name: "MarshAI Dashboard", version: "0.4.1" }, {});
    const client = new McpAppDashboardClient(app);

    // Register handlers BEFORE connect() so initial tool input/result notifications are never missed.
    app.ontoolresult = (result) => {
      const sc = result.structuredContent as DashboardBootstrapPayload | undefined;
      if (sc && sc.snapshot && Array.isArray(sc.snapshot.tasks)) {
        if (client.bootstrapCb) {
          client.bootstrapCb(sc);
        } else {
          client.pendingBootstrap = sc;
        }
      }
    };

    app.onhostcontextchanged = (ctx) => {
      applyHostContext(ctx);
    };

    await app.connect();
    applyHostContext(app.getHostContext());

    const hostCaps = app.getHostCapabilities();
    client.capabilities = {
      mode: "mcp",
      canOpenFileInPane: true,
      canUpdateModelContext: Boolean(hostCaps?.updateModelContext),
      canSendMessage: Boolean(hostCaps?.message),
      canOpenExternalLink: Boolean(hostCaps?.openLinks),
      canCancelTasks: true,
      canMutateSwarms: true,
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

  async listSwarms(limit = 50): Promise<DashboardSwarmsResponse> {
    return this.callAppTool<DashboardSwarmsResponse>("marshai_app_swarms", { limit });
  }

  async getSwarmOverview(swarmId: string): Promise<SwarmOverview> {
    return this.callAppTool<SwarmOverview>("marshai_app_swarm_overview", {
      swarm_id: swarmId,
    });
  }

  async getSwarmBoard(params: GetSwarmBoardParams): Promise<DashboardSwarmBoardResponse> {
    return this.callAppTool<DashboardSwarmBoardResponse>("marshai_app_swarm_board", {
      swarm_id: params.swarmId,
      ...(params.channel ? { channel: params.channel } : {}),
      ...(params.sinceSeq !== undefined ? { since_seq: params.sinceSeq } : {}),
      ...(params.author ? { author: params.author } : {}),
      ...(params.query ? { query: params.query } : {}),
      ...(params.tag ? { tag: params.tag } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    });
  }

  async getSwarmRaw(swarmId: string, file: SwarmRawFileKind): Promise<DashboardSwarmRawResponse> {
    return this.callAppTool<DashboardSwarmRawResponse>("marshai_app_swarm_raw", {
      swarm_id: swarmId,
      file,
    });
  }

  async runSwarmAction(req: SwarmActionRequest): Promise<Record<string, unknown>> {
    return this.callAppTool<Record<string, unknown>>(
      "marshai_app_swarm_action",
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

  dispose(): void {
    void this.app.close().catch(() => undefined);
  }
}

export async function createDashboardClient(): Promise<DashboardClient> {
  const isEmbedded = typeof window !== "undefined" && window.parent !== window;
  if (isEmbedded) {
    try {
      return await McpAppDashboardClient.create();
    } catch {
      // Fallback to HTTP mode if hosted inside a local iframe preview (e.g. dev wrapper).
    }
  }
  return new HttpDashboardClient();
}
