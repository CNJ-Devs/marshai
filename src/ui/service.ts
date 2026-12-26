import path from "node:path";
import { getAdapter } from "../adapters/index.js";
import {
  getConfigPath,
  getMarshaiHome,
  loadConfig,
  resolveActiveStrategy,
} from "../config.js";
import type { TaskRunner } from "../runner.js";
import type { ServerRuntimeInfo } from "../runtime.js";
import { computeTaskStats, type TaskStatsReport } from "../stats.js";
import { listTasksDetailed, loadTask } from "../store.js";
import { resolveStrategyInfo } from "../strategy.js";
import type {
  AdapterHealth,
  AdapterKind,
  EffortLevel,
  GitSnapshot,
  RoutingPolicyConfig,
  SandboxMode,
  TaskKind,
  TaskRecord,
  TaskStatus,
} from "../types.js";
import { formatWorktreeVisibility } from "../wait.js";
import { parseDurationMs } from "../worktree.js";
import { inspectTaskGitDiff, type TaskGitDiffReport } from "./git-diff.js";
import { extractLiveActivity } from "./log-parser.js";
import {
  readTaskLogWindow,
  type LogReadMode,
  type TaskLogWindow,
} from "./log-reader.js";
import {
  assertSafeTaskId,
  isProcessAlive,
  readBoundedTextFile,
  readFileByteRange,
  resolveSafeTaskFile,
  statSafeRegularFile,
} from "./safe-fs.js";

export type LivenessState = "active" | "working" | "quiet" | "orphaned" | "terminal";

export interface DashboardTaskItem {
  task_id: string;
  kind: TaskKind;
  status: TaskStatus;
  executor: string;
  adapter: AdapterKind;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  use_output_schema?: boolean;
  cwd: string;
  cwd_name: string;
  title: string;
  prompt_preview?: string;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  duration_ms?: number;
  exit_code?: number | null;
  session_id?: string;
  parent_task_id?: string;
  resume_children_count: number;
  worktree: boolean;
  worktree_path: string | null;
  worktree_path_verified?: boolean;
  git_snapshot?: GitSnapshot;
  tokens_used?: number;
  result_status?: "completed" | "partial" | "blocked" | "failed";
  result_summary?: string;
  blockers_count: number;
  changed_files_count: number;
  has_raw_output: boolean;
  error?: string;
  log_path: string;
  log_bytes: number;
  last_activity_at: string | null;
  liveness: LivenessState;
  live_headline?: string;
  live_phase?: string;
  is_active: boolean;
  cancellable: boolean;
  pid?: number;
}

export interface DashboardTasksResponse {
  generated_at: string;
  server_mode: "mcp" | "http";
  total_matching: number;
  status_counts: Record<"all" | TaskStatus, number>;
  facets: {
    executors: string[];
    cwds: Array<{ path: string; name: string; count: number }>;
  };
  corrupt_count: number;
  tasks: DashboardTaskItem[];
}

export interface DashboardLineageNode {
  task_id: string;
  kind: TaskKind;
  status: TaskStatus;
  title: string;
  created_at: string;
}

export interface DashboardTaskDetail {
  task: DashboardTaskItem;
  prompt?: string;
  prompt_truncated: boolean;
  prompt_bytes: number;
  result?: TaskRecord["result"];
  raw_output?: string;
  raw_output_truncated: boolean;
  raw_output_bytes: number;
  is_markdown_output: boolean;
  lineage: {
    parent: DashboardLineageNode | null;
    children: DashboardLineageNode[];
  };
}

export interface DashboardExecutorEntry {
  name: string;
  is_default: boolean;
  adapter: AdapterKind;
  adapter_supported: boolean;
  enabled: boolean;
  command: string;
  sandbox?: SandboxMode;
  model?: string;
  effort?: EffortLevel;
  role?: string;
  tags?: string[];
  description?: string;
  health?: AdapterHealth;
}

export interface DashboardExecutorsResponse {
  generated_at: string;
  config_path: string;
  default_executor: string;
  default_wait_ms: number;
  default_timeout_ms: number;
  server: ServerRuntimeInfo;
  policy: RoutingPolicyConfig | null;
  strategy: ReturnType<typeof resolveStrategyInfo>;
  health_checked_at: string | null;
  executors: DashboardExecutorEntry[];
}

export interface DashboardBootstrapPayload {
  initial_view: "tasks" | "stats";
  initial_task_id: string | null;
  initial_cwd: string | null;
  initial_status: TaskStatus | "all";
  server_mode: "mcp" | "http";
  snapshot: DashboardTasksResponse;
}

const LIVE_PROBE_TAIL_BYTES = 24 * 1024;
const MAX_PROMPT_BYTES = 128 * 1024;
const MAX_RAW_OUTPUT_BYTES = 256 * 1024;
const HEALTH_CACHE_TTL_MS = 15_000;
const ACTIVE_MS = 30_000;
const WORKING_MS = 3 * 60_000;

function basenameOrSelf(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  return path.basename(cleaned) || dirPath;
}

function deriveTitle(record: TaskRecord): string {
  if (record.promptPreview?.trim()) {
    return record.promptPreview.trim();
  }
  if (record.result?.summary?.trim()) {
    const first = record.result.summary.trim().replace(/\s+/g, " ");
    return first.length > 120 ? `${first.slice(0, 119).trimEnd()}…` : first;
  }
  if (record.kind === "review") {
    return `Code review · ${basenameOrSelf(record.cwd)}`;
  }
  if (record.kind === "resume") {
    return `Resume · ${record.executor}`;
  }
  return record.taskId;
}

function looksLikeMarkdown(text: string): boolean {
  return /(^|\n)\s{0,3}(#{1,6}\s+|[-*]\s+|\d+\.\s+|```|\|.*\|)/m.test(text);
}

function computeLiveness(input: {
  status: TaskStatus;
  isActive: boolean;
  logMtimeMs: number | null;
  updatedAtMs: number;
  pid?: number;
  nowMs: number;
}): LivenessState {
  if (input.status !== "running") return "terminal";
  const alive = input.isActive ? true : isProcessAlive(input.pid);
  if (alive === false) return "orphaned";
  const latestMs = Math.max(input.logMtimeMs ?? 0, input.updatedAtMs);
  const ageMs = Math.max(0, input.nowMs - latestMs);
  if (ageMs < ACTIVE_MS) return "active";
  if (ageMs < WORKING_MS) return "working";
  return "quiet";
}

export interface MarshaiDashboardServiceOptions {
  marshaiHome?: string;
  configPath?: string;
  runner?: TaskRunner;
  mode: "mcp" | "http";
  runtimeInfoFn: () => ServerRuntimeInfo;
}

/** Shared backend service backing both the native MCP App tools and `marshai ui` HTTP API. */
export class MarshaiDashboardService {
  private readonly marshaiHome?: string;
  private readonly configPath?: string;
  private readonly runner?: TaskRunner;
  private readonly mode: "mcp" | "http";
  private readonly runtimeInfoFn: () => ServerRuntimeInfo;
  private healthCache: { atMs: number; byName: Map<string, AdapterHealth> } | null = null;

  constructor(options: MarshaiDashboardServiceOptions) {
    this.marshaiHome = options.marshaiHome;
    this.configPath = options.configPath;
    this.runner = options.runner;
    this.mode = options.mode;
    this.runtimeInfoFn = options.runtimeInfoFn;
  }

  private resolveHome(): string {
    if (this.marshaiHome) return this.marshaiHome;
    if (this.configPath) return path.dirname(this.configPath);
    return getMarshaiHome();
  }

  private resolveConfigPath(): string {
    return this.configPath ?? (this.marshaiHome ? path.join(this.marshaiHome, "config.json") : getConfigPath());
  }

  private safeLogFile(taskId: string, home: string): string | null {
    try {
      return resolveSafeTaskFile(taskId, "output.log", home);
    } catch {
      return null;
    }
  }

  private toTaskItem(
    record: TaskRecord,
    home: string,
    childrenCounts: Map<string, number>,
    nowMs: number,
    options?: { probeLiveTail?: boolean }
  ): DashboardTaskItem {
    const isActive = this.runner ? this.runner.isActive(record.taskId) : false;
    const logFile = this.safeLogFile(record.taskId, home);
    const logStat = logFile ? statSafeRegularFile(logFile) : null;
    const updatedMs = Date.parse(record.updatedAt) || Date.parse(record.createdAt) || nowMs;
    const liveness = computeLiveness({
      status: record.status,
      isActive,
      logMtimeMs: logStat?.mtimeMs ?? null,
      updatedAtMs: updatedMs,
      pid: record.pid,
      nowMs,
    });

    let liveHeadline: string | undefined;
    let livePhase: string | undefined;
    if (options?.probeLiveTail && record.status === "running" && logFile && logStat && logStat.size > 0) {
      const startOffset = Math.max(0, logStat.size - LIVE_PROBE_TAIL_BYTES);
      const tailRange = readFileByteRange(logFile, startOffset, logStat.size - startOffset);
      if (tailRange && tailRange.buffer.length > 0) {
        let buf = tailRange.buffer;
        if (startOffset > 0) {
          const nl = buf.indexOf(0x0a);
          if (nl !== -1) buf = buf.subarray(nl + 1);
        }
        const live = extractLiveActivity(buf.toString("utf8"), record.adapter);
        if (live) {
          liveHeadline = live.headline;
          livePhase = live.phase;
        }
      }
    }

    const worktreeVis = formatWorktreeVisibility(record);
    const lastActivityMs = Math.max(logStat?.mtimeMs ?? 0, updatedMs);
    const hasRawOutput =
      Boolean(record.rawLastMessage?.trim()) ||
      Boolean(resolveSafeTaskFile(record.taskId, "last-message.txt", home));

    return {
      task_id: record.taskId,
      kind: record.kind,
      status: record.status,
      executor: record.executor,
      adapter: record.adapter,
      model: record.model,
      effort: record.effort,
      sandbox: record.sandbox,
      use_output_schema: record.useOutputSchema,
      cwd: record.cwd,
      cwd_name: basenameOrSelf(record.cwd),
      title: deriveTitle(record),
      prompt_preview: record.promptPreview,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
      completed_at: record.completedAt,
      duration_ms: record.durationMs,
      exit_code: record.exitCode,
      session_id: record.sessionId,
      parent_task_id: record.parentTaskId,
      resume_children_count: childrenCounts.get(record.taskId) ?? 0,
      worktree: Boolean(record.worktree),
      worktree_path: worktreeVis.worktree_path,
      ...(worktreeVis.worktree_path_verified !== undefined
        ? { worktree_path_verified: worktreeVis.worktree_path_verified }
        : {}),
      ...(record.gitSnapshot ? { git_snapshot: record.gitSnapshot } : {}),
      tokens_used: record.tokensUsed,
      result_status: record.result?.status,
      result_summary: record.result?.summary,
      blockers_count: record.result?.blockers.length ?? 0,
      changed_files_count: record.result?.changed_files.length ?? 0,
      has_raw_output: hasRawOutput,
      error: record.error,
      log_path: record.logPath,
      log_bytes: logStat?.size ?? 0,
      last_activity_at: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : null,
      liveness,
      ...(liveHeadline ? { live_headline: liveHeadline } : {}),
      ...(livePhase ? { live_phase: livePhase } : {}),
      is_active: isActive,
      cancellable: this.mode === "mcp" && isActive && record.status === "running",
      pid: record.pid,
    };
  }

  private loadAllTasks(home: string): { tasks: TaskRecord[]; corruptCount: number } {
    const { tasks, corrupt } = listTasksDetailed(500, home);
    return { tasks, corruptCount: corrupt.length };
  }

  private buildChildrenCounts(tasks: TaskRecord[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const t of tasks) {
      if (t.parentTaskId) {
        counts.set(t.parentTaskId, (counts.get(t.parentTaskId) ?? 0) + 1);
      }
    }
    return counts;
  }

  listTasks(filters?: {
    status?: TaskStatus | "all";
    executor?: string;
    cwd?: string;
    query?: string;
    limit?: number;
  }): DashboardTasksResponse {
    const home = this.resolveHome();
    const nowMs = Date.now();
    const { tasks: allTasks, corruptCount } = this.loadAllTasks(home);
    const childrenCounts = this.buildChildrenCounts(allTasks);

    const statusCounts: Record<"all" | TaskStatus, number> = {
      all: allTasks.length,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      timed_out: 0,
    };
    const executorSet = new Set<string>();
    const cwdCounts = new Map<string, number>();

    for (const t of allTasks) {
      statusCounts[t.status] += 1;
      executorSet.add(t.executor);
      cwdCounts.set(t.cwd, (cwdCounts.get(t.cwd) ?? 0) + 1);
    }

    const statusFilter = filters?.status && filters.status !== "all" ? filters.status : undefined;
    const execFilter = filters?.executor?.trim() || undefined;
    const cwdFilter = filters?.cwd?.trim() || undefined;
    const q = filters?.query?.trim().toLowerCase() || undefined;
    const limit = Math.max(1, Math.min(filters?.limit ?? 60, 200));

    const filtered = allTasks.filter((t) => {
      if (statusFilter && t.status !== statusFilter) return false;
      if (execFilter && t.executor !== execFilter) return false;
      if (cwdFilter && t.cwd !== cwdFilter) return false;
      if (q) {
        const hay = [
          t.taskId,
          t.executor,
          t.adapter,
          t.model ?? "",
          t.cwd,
          t.promptPreview ?? "",
          t.result?.summary ?? "",
          t.error ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Always surface running tasks before historical ones so active batches stay pinned on top.
    filtered.sort((a, b) => {
      if (a.status === "running" && b.status !== "running") return -1;
      if (a.status !== "running" && b.status === "running") return 1;
      return b.createdAt.localeCompare(a.createdAt);
    });

    const visible = filtered.slice(0, limit);
    const items = visible.map((record) =>
      this.toTaskItem(record, home, childrenCounts, nowMs, {
        probeLiveTail: record.status === "running",
      })
    );

    const cwds = [...cwdCounts.entries()]
      .map(([cwdPath, count]) => ({
        path: cwdPath,
        name: basenameOrSelf(cwdPath),
        count,
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    return {
      generated_at: new Date(nowMs).toISOString(),
      server_mode: this.mode,
      total_matching: filtered.length,
      status_counts: statusCounts,
      facets: {
        executors: [...executorSet].sort((a, b) => a.localeCompare(b)),
        cwds,
      },
      corrupt_count: corruptCount,
      tasks: items,
    };
  }

  getTaskDetail(taskId: string): DashboardTaskDetail {
    const safeId = assertSafeTaskId(taskId);
    const home = this.resolveHome();
    const record = loadTask(safeId, home);
    if (!record) {
      throw new Error(`Task not found: ${safeId}`);
    }

    const { tasks: allTasks } = this.loadAllTasks(home);
    const childrenCounts = this.buildChildrenCounts(allTasks);
    const nowMs = Date.now();
    const item = this.toTaskItem(record, home, childrenCounts, nowMs, {
      probeLiveTail: record.status === "running",
    });

    let prompt: string | undefined;
    let promptTruncated = false;
    let promptBytes = 0;
    const promptPath = resolveSafeTaskFile(safeId, "prompt.txt", home);
    if (promptPath) {
      const read = readBoundedTextFile(promptPath, MAX_PROMPT_BYTES);
      if (read && read.text.length > 0) {
        prompt = read.text;
        promptTruncated = read.truncated;
        promptBytes = read.totalBytes;
      }
    }

    let rawOutput: string | undefined;
    let rawOutputTruncated = false;
    let rawOutputBytes = 0;
    const outputPath = resolveSafeTaskFile(safeId, "last-message.txt", home);
    if (outputPath) {
      const read = readBoundedTextFile(outputPath, MAX_RAW_OUTPUT_BYTES);
      if (read && read.text.trim().length > 0) {
        rawOutput = read.text.trim();
        rawOutputTruncated = read.truncated;
        rawOutputBytes = read.totalBytes;
      }
    }
    if (!rawOutput && record.rawLastMessage?.trim()) {
      const fullBytes = Buffer.byteLength(record.rawLastMessage, "utf8");
      rawOutputBytes = fullBytes;
      if (fullBytes > MAX_RAW_OUTPUT_BYTES) {
        rawOutput = Buffer.from(record.rawLastMessage, "utf8")
          .subarray(0, MAX_RAW_OUTPUT_BYTES)
          .toString("utf8");
        rawOutputTruncated = true;
      } else {
        rawOutput = record.rawLastMessage.trim();
      }
    }

    const parentRecord = record.parentTaskId
      ? allTasks.find((t) => t.taskId === record.parentTaskId) ?? null
      : null;
    const childrenRecords = allTasks
      .filter((t) => t.parentTaskId === safeId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const toLineage = (t: TaskRecord): DashboardLineageNode => ({
      task_id: t.taskId,
      kind: t.kind,
      status: t.status,
      title: deriveTitle(t),
      created_at: t.createdAt,
    });

    return {
      task: item,
      ...(prompt !== undefined ? { prompt } : {}),
      prompt_truncated: promptTruncated,
      prompt_bytes: promptBytes,
      ...(record.result ? { result: record.result } : {}),
      ...(rawOutput !== undefined ? { raw_output: rawOutput } : {}),
      raw_output_truncated: rawOutputTruncated,
      raw_output_bytes: rawOutputBytes,
      is_markdown_output: Boolean(rawOutput && !record.result && looksLikeMarkdown(rawOutput)),
      lineage: {
        parent: parentRecord ? toLineage(parentRecord) : null,
        children: childrenRecords.map(toLineage),
      },
    };
  }

  getTaskLog(params: {
    taskId: string;
    mode?: LogReadMode;
    cursorByte?: number;
    beforeByte?: number;
    maxBytes?: number;
  }): TaskLogWindow & { task_id: string; status: TaskStatus; is_active: boolean } {
    const safeId = assertSafeTaskId(params.taskId);
    const home = this.resolveHome();
    const record = loadTask(safeId, home);
    if (!record) {
      throw new Error(`Task not found: ${safeId}`);
    }
    const logPath = this.safeLogFile(safeId, home);
    const window = readTaskLogWindow({
      logPath,
      adapter: record.adapter,
      isRunning: record.status === "running",
      mode: params.mode,
      cursorByte: params.cursorByte,
      beforeByte: params.beforeByte,
      maxBytes: params.maxBytes,
    });
    return {
      task_id: safeId,
      status: record.status,
      is_active: this.runner ? this.runner.isActive(safeId) : false,
      ...window,
    };
  }

  getTaskDiff(taskId: string, maxDiffBytes?: number): TaskGitDiffReport & { task_id: string } {
    const safeId = assertSafeTaskId(taskId);
    const home = this.resolveHome();
    const record = loadTask(safeId, home);
    if (!record) {
      throw new Error(`Task not found: ${safeId}`);
    }
    return {
      task_id: safeId,
      ...inspectTaskGitDiff(record, { maxDiffBytes }),
    };
  }

  getStats(filters?: {
    since?: string;
    executor?: string;
    kind?: TaskKind;
    cwd?: string;
  }): TaskStatsReport {
    const sinceRaw = filters?.since && filters.since !== "all" ? filters.since : undefined;
    const sinceMs = sinceRaw ? parseDurationMs(sinceRaw) : undefined;
    return computeTaskStats({
      marshaiHome: this.resolveHome(),
      sinceRaw,
      sinceMs,
      executor: filters?.executor || undefined,
      kind: filters?.kind,
      cwd: filters?.cwd || undefined,
    });
  }

  async getExecutors(options?: { checkHealth?: boolean }): Promise<DashboardExecutorsResponse> {
    const home = this.resolveHome();
    const configPath = this.resolveConfigPath();
    const cfg = loadConfig(configPath);
    const strategy = resolveStrategyInfo(resolveActiveStrategy(cfg), home);
    const server = this.runtimeInfoFn();

    const nowMs = Date.now();
    let healthByName: Map<string, AdapterHealth> | null = this.healthCache?.byName ?? null;
    let healthCheckedAt: string | null = this.healthCache
      ? new Date(this.healthCache.atMs).toISOString()
      : null;

    if (
      options?.checkHealth &&
      (!this.healthCache || nowMs - this.healthCache.atMs > HEALTH_CACHE_TTL_MS)
    ) {
      const fresh = new Map<string, AdapterHealth>();
      await Promise.all(
        Object.entries(cfg.executors).map(async ([name, profile]) => {
          const adapter = getAdapter(profile.adapter);
          try {
            fresh.set(name, await adapter.healthcheck(profile));
          } catch (err) {
            fresh.set(name, {
              status: "unavailable",
              available: false,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        })
      );
      this.healthCache = { atMs: nowMs, byName: fresh };
      healthByName = fresh;
      healthCheckedAt = new Date(nowMs).toISOString();
    }

    const executors: DashboardExecutorEntry[] = Object.entries(cfg.executors).map(
      ([name, profile]) => {
        const adapter = getAdapter(profile.adapter);
        const health = healthByName?.get(name);
        return {
          name,
          is_default: name === cfg.defaultExecutor,
          adapter: profile.adapter,
          adapter_supported: adapter.supported,
          enabled: profile.enabled,
          command: profile.command,
          sandbox: profile.sandbox,
          model: profile.model,
          effort: profile.effort,
          role: profile.role,
          tags: profile.tags,
          description: profile.description,
          ...(health ? { health } : {}),
        };
      }
    );

    return {
      generated_at: new Date(nowMs).toISOString(),
      config_path: configPath,
      default_executor: cfg.defaultExecutor,
      default_wait_ms: cfg.defaultWaitMs,
      default_timeout_ms: cfg.defaultTimeoutMs,
      server,
      policy: cfg.policy ?? null,
      strategy,
      health_checked_at: healthCheckedAt,
      executors,
    };
  }

  async cancelTask(
    taskId: string,
    confirm: boolean
  ): Promise<{ ok: boolean; signal_sent: boolean; message: string; task: DashboardTaskItem }> {
    const safeId = assertSafeTaskId(taskId);
    if (!confirm) {
      throw new Error("Cancellation requires explicit confirmation (confirm: true).");
    }
    const home = this.resolveHome();
    if (!this.runner || this.mode !== "mcp") {
      throw new Error(
        "Cancel is only supported from the owning MarshAI MCP Server process. In standalone `marshai ui` mode, use your Commander host's marshai_cancel tool."
      );
    }
    const outcome = await this.runner.cancel(safeId);
    const { tasks: allTasks } = this.loadAllTasks(home);
    const childrenCounts = this.buildChildrenCounts(allTasks);
    return {
      ok: true,
      signal_sent: outcome.signalSent,
      message: outcome.message,
      task: this.toTaskItem(outcome.task, home, childrenCounts, Date.now(), {
        probeLiveTail: false,
      }),
    };
  }

  getBootstrapPayload(args?: {
    task_id?: string;
    cwd?: string;
    status?: TaskStatus | "all";
    view?: "tasks" | "stats";
  }): DashboardBootstrapPayload {
    const initialStatus = args?.status ?? "all";
    const initialCwd = args?.cwd?.trim() || null;
    const initialTaskId = args?.task_id ? assertSafeTaskId(args.task_id) : null;
    const snapshot = this.listTasks({
      status: initialStatus,
      cwd: initialCwd ?? undefined,
      limit: 60,
    });
    return {
      initial_view: args?.view ?? "tasks",
      initial_task_id: initialTaskId,
      initial_cwd: initialCwd,
      initial_status: initialStatus,
      server_mode: this.mode,
      snapshot,
    };
  }
}
