import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadCommanderIndex, type CommanderAttribution } from "../commanders.js";
import {
  DEFAULT_QUOTA_PROBE_TIMEOUT_MS,
  getAdapter,
  probeQuotasForProfiles,
  type ExecutorQuotaEntry,
  type QuotaProbeFn,
  type QuotaSummary,
} from "../adapters/index.js";
import {
  getConfigPath,
  getMarshaiHome,
  loadConfig,
  resolveActiveStrategy,
} from "../config.js";
import { accountScope } from "../isolation.js";
import { inspectTaskProcessState, type RecordedProcessStatus } from "../liveness.js";
import type { TaskRunner } from "../runner.js";
import type { EditorScheme } from "../hosts/types.js";
import type { ServerRuntimeInfo } from "../runtime.js";
import { computeTaskStats, type TaskStatsReport } from "../stats.js";
import { listTaskInventory, loadTask } from "../store.js";
import { resolveStrategyInfo } from "../strategy.js";
import type { LegionEngine } from "../legion/engine.js";
import { describeTaskIntervention, formatMemberAction } from "../legion/intervention.js";
import { readBoardStats, readLegionOverview, readLegionSummary } from "../legion/overview.js";
import { WargameConfigSchema } from "../legion/wargame.js";
import { getHumanTakeover, InterventionTier } from "../takeover-store.js";
import {
  assertSafeLegionDir,
  assertSafeLegionId,
  LegionOutcomeSchema,
  listLegions as listStoredLegions,
  loadLegion,
  loadMembers,
  readBoardMessages,
} from "../legion/store.js";
import type {
  LegionBoardMessage,
  LegionChannelRecord,
  LegionHumanIntervention,
  LegionOutcome,
  LegionOverview,
  LegionPlanStep,
  LegionRecord,
  LegionTag,
  LegionWorkspaceMode,
} from "../legion/types.js";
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
import { initialDashboardView, type DashboardMainView } from "./initial-view.js";
import { extractLiveActivity } from "./log-parser.js";
import {
  readTaskLogWindow,
  type LogReadMode,
  type TaskLogWindow,
} from "./log-reader.js";
import {
  assertSafeTaskId,
  readBoundedTextFile,
  readFileByteRange,
  resolveSafeTaskFile,
  statSafeRegularFile,
} from "./safe-fs.js";

export type LivenessState = "active" | "working" | "quiet" | "orphaned" | "terminal";

/** Raised when `cancelTask` receives an `expectedStatus` precondition that disagrees with the task's current status. */
export class TaskStatusMismatchError extends Error {
  readonly code = "status_mismatch";
  readonly taskId: string;
  readonly expectedStatus: TaskStatus;
  readonly actualStatus: TaskStatus;

  constructor(taskId: string, expectedStatus: TaskStatus, actualStatus: TaskStatus) {
    super(
      `Refused to cancel task "${taskId}": current status is "${actualStatus}", expected "${expectedStatus}".`
    );
    this.name = "TaskStatusMismatchError";
    this.taskId = taskId;
    this.expectedStatus = expectedStatus;
    this.actualStatus = actualStatus;
  }
}

export interface DashboardCommander {
  id: string;
  host?: string;
  client_name?: string;
  label?: string;
  pid?: number;
  is_current: boolean;
}

export interface DashboardCommanderSummary extends Omit<DashboardCommander, "id"> {
  id: string | null;
  mission_ids: string[];
  wargame_ids: string[];
  standalone_task_ids: string[];
  missions: number;
  wargames: number;
  standalone_tasks: number;
  active_missions: number;
  active_wargames: number;
  active_standalone_tasks: number;
  waiting_for_human_count: number;
  stalls_count: number;
}

export interface DashboardCommandersResponse {
  generated_at: string;
  server_mode: "mcp" | "http";
  current_commander_id?: string;
  commanders: DashboardCommanderSummary[];
}

export interface DashboardTaskItem {
  commander?: DashboardCommander;
  legion_id?: string;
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
  human_intervention?: {
    tier: LegionHumanIntervention["tier"];
    reason_code: LegionHumanIntervention["reasonCode"];
    reason?: string;
    remediation: LegionHumanIntervention["remediation"];
    editor_url?: string;
    active_takeover: boolean;
  };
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
  current_commander_id?: string;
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

export interface DashboardQuotasResponse {
  generated_at: string;
  checked_at: string;
  cached: boolean;
  ttl_ms: number;
  summary: QuotaSummary;
  entries: ExecutorQuotaEntry[];
}

export type { ExecutorQuotaEntry, QuotaSummary };

export type { DashboardMainView };

export const LEGION_RAW_FILES = ["meta", "members", "board", "plan", "view", "dag", "wargame", "verdict"] as const;
export type LegionRawFileKind = typeof LEGION_RAW_FILES[number];

export interface DashboardLegionListItem {
  commander?: DashboardCommander;
  legion_id: string;
  kind?: LegionRecord["kind"];
  title: string;
  goal?: string;
  cwd: string;
  cwd_name: string;
  status: "active" | "finished";
  outcome?: LegionOutcome;
  created_at: string;
  updated_at: string;
  finished_at?: string;
  channels_count: number;
  counts: LegionOverview["counts"];
  progress_pct: number;
  stalls_count: number;
  waiting_for_human_count?: number;
  active_members: string[];
}

export interface DashboardLegionsResponse {
  current_commander_id?: string;
  generated_at: string;
  server_mode: "mcp" | "http";
  editor_scheme: EditorScheme;
  can_mutate_legions: boolean;
  legions: DashboardLegionListItem[];
}

export interface DashboardLegionBoardResponse {
  legion_id: string;
  latest_seq: number;
  channels: LegionChannelRecord[];
  messages: LegionBoardMessage[];
}

export interface DashboardLegionRawResponse {
  legion_id: string;
  file: LegionRawFileKind;
  exists: boolean;
  bytes: number;
  truncated: boolean;
  content: string;
}

const legionTarget = { legion_id: z.string().min(1) };
const memberTarget = { ...legionTarget, name: z.string().trim().min(1) };
const timing = {
  wait_ms: z.number().int().min(0).max(2_147_483_647).optional(),
  timeout_ms: z.number().int().min(0).max(2_147_483_647).optional(),
};
const instruction = z.string().trim().min(1);
const takeoverFields = { tier: InterventionTier.optional(), reason: z.string().optional() };
const resumeFields = { instruction: instruction.optional(), continue_run: z.boolean().optional() };
const judgeFields = {
  judges: WargameConfigSchema.shape.judges, judge_executor: z.string().trim().min(1).optional(),
  instructions: z.string().trim().min(1).optional(),
};
const revisionFields = { candidate: z.string().min(1), feedback: z.string().trim().min(1) };

export const dashboardControlFields = {
  ...timing, ...takeoverFields, ...resumeFields, ...judgeFields,
  candidate: revisionFields.candidate.optional(), feedback: revisionFields.feedback.optional(),
};

const DashboardControl = z.discriminatedUnion("action", [
  z.object({ action: z.literal("take_over"), ...memberTarget, ...takeoverFields }),
  z.object({ action: z.literal("resume_takeover"), ...memberTarget, ...timing, ...resumeFields }),
  z.object({ action: z.literal("steer"), ...memberTarget, ...timing, instruction }),
  z.object({ action: z.literal("wargame_judge"), ...legionTarget, ...timing, ...judgeFields }),
  z.object({ action: z.literal("wargame_revise"), ...legionTarget, ...revisionFields }),
]);

export type LegionActionRequest =
  | z.input<typeof DashboardControl>
  | {
      action: "create";
      title: string;
      goal?: string;
      cwd: string;
    }
  | {
      action: "add_worker";
      legion_id: string;
      name: string;
      role?: "coordinator" | "worker" | "monitor" | "narrator";
      brief: string;
      executor?: string;
      model?: string;
      effort?: EffortLevel;
      sandbox?: SandboxMode;
      workspace?: LegionWorkspaceMode;
      fork?: string;
      n?: number;
      tasks?: string[];
      channels?: string[];
    }
  | {
      action: "post";
      legion_id: string;
      author?: string;
      text: string;
      channel?: string;
      wake?: boolean;
    }
  | {
      action: "switch_model";
      legion_id: string;
      name: string;
      executor?: string;
      model?: string;
      effort?: EffortLevel;
      wake?: boolean;
    }
  | {
      action: "kill_member";
      legion_id: string;
      name: string;
      confirm: boolean;
      force?: boolean;
    }
  | {
      action: "finish";
      legion_id: string;
      summary?: string;
      outcome?: LegionOutcome;
    }
  | {
      action: "update_plan";
      legion_id: string;
      goal?: string;
      steps?: LegionPlanStep[];
    };

export interface DashboardBootstrapPayload {
  current_commander_id?: string;
  initial_view: DashboardMainView;
  initial_task_id: string | null;
  initial_legion_id: string | null;
  initial_cwd: string | null;
  initial_status: TaskStatus | "all";
  server_mode: "mcp" | "http";
  editor_scheme: EditorScheme;
  can_mutate_legions: boolean;
  legions_summary: {
    total: number;
    active: number;
    working_members: number;
  };
  snapshot: DashboardTasksResponse;
}

const LIVE_PROBE_TAIL_BYTES = 24 * 1024;
const MAX_PROMPT_BYTES = 128 * 1024;
const MAX_RAW_OUTPUT_BYTES = 256 * 1024;
const MAX_LEGION_RAW_BYTES = 512 * 1024;
const HEALTH_CACHE_TTL_MS = 15_000;
const DEFAULT_QUOTA_CACHE_TTL_MS = 60_000;
const ACTIVE_MS = 30_000;
const WORKING_MS = 3 * 60_000;

function computeQuotaConfigSignature(
  executors: Record<string, import("../types.js").ExecutorProfileConfig>
): string {
  const entries = Object.entries(executors)
    .filter(([, profile]) => profile.enabled !== false)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, profile]) => {
      let scope: string | undefined;
      if (profile.trustProfile === "isolated-app") {
        try {
          scope = accountScope(profile);
        } catch {
          scope = undefined;
        }
      }
      const envEntries = profile.env
        ? Object.entries(profile.env).sort(([a], [b]) => a.localeCompare(b))
        : [];
      return [
        name,
        profile.adapter,
        profile.command,
        profile.trustProfile ?? "host-workspace",
        profile.profileDir ?? null,
        scope ?? null,
        envEntries,
      ];
    });
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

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
  processStatus: RecordedProcessStatus;
  logMtimeMs: number | null;
  updatedAtMs: number;
  nowMs: number;
}): LivenessState {
  if (input.status !== "running") return "terminal";
  if (!input.isActive && input.processStatus.status === "dead") return "orphaned";
  const latestMs = Math.max(input.logMtimeMs ?? 0, input.updatedAtMs);
  const ageMs = Math.max(0, input.nowMs - latestMs);
  if (ageMs < ACTIVE_MS) return "active";
  if (ageMs < WORKING_MS) return "working";
  return "quiet";
}

export interface MarshaiDashboardServiceOptions {
  getCommander?: () => CommanderAttribution;
  marshaiHome?: string;
  configPath?: string;
  runner?: TaskRunner;
  legionEngine?: LegionEngine;
  allowMutations?: boolean;
  mode: "mcp" | "http";
  runtimeInfoFn: () => ServerRuntimeInfo;
  editorSchemeFn?: () => EditorScheme;
  probeQuotaFn?: QuotaProbeFn;
  quotaCacheTtlMs?: number;
  quotaTimeoutMs?: number;
}

/** Shared backend service backing both the native MCP App tools and `marshai ui` HTTP API. */
export class MarshaiDashboardService {
  private readonly getCommander?: () => CommanderAttribution;
  private readonly marshaiHome?: string;
  private readonly configPath?: string;
  private readonly runner?: TaskRunner;
  private readonly legionEngine?: LegionEngine;
  private readonly mutateLegions: boolean;
  private readonly mode: "mcp" | "http";
  private readonly runtimeInfoFn: () => ServerRuntimeInfo;
  private readonly editorSchemeFn?: () => EditorScheme;
  private readonly probeQuotaFn?: QuotaProbeFn;
  private readonly quotaCacheTtlMs: number;
  private readonly quotaTimeoutMs: number;
  private healthCache: { atMs: number; byName: Map<string, AdapterHealth> } | null = null;
  private healthCheckSeq = 0;
  private quotaCache: {
    configSignature: string;
    checkedAtMs: number;
    checkedAtIso: string;
    entries: ExecutorQuotaEntry[];
    summary: QuotaSummary;
    seq: number;
  } | null = null;
  private quotaInFlight: {
    configSignature: string;
    forced: boolean;
    seq: number;
    invalidatedGen: number;
    promise: Promise<{
      checkedAtMs: number;
      checkedAtIso: string;
      entries: ExecutorQuotaEntry[];
      summary: QuotaSummary;
    }>;
  } | null = null;
  private quotaProbeSeq = 0;
  private quotaInvalidationGen = 0;
  private terminalAlerts = new Map<string, { version: string; waiting: boolean }>();

  constructor(options: MarshaiDashboardServiceOptions) {
    this.getCommander = options.getCommander;
    this.marshaiHome = options.marshaiHome;
    this.configPath = options.configPath;
    this.runner = options.runner;
    this.legionEngine = options.legionEngine;
    this.mode = options.mode;
    this.mutateLegions = Boolean(
      (options.allowMutations ?? options.mode === "mcp") && options.legionEngine
    );
    this.runtimeInfoFn = options.runtimeInfoFn;
    this.editorSchemeFn = options.editorSchemeFn;
    this.probeQuotaFn = options.probeQuotaFn;
    this.quotaCacheTtlMs = Math.max(0, options.quotaCacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS);
    this.quotaTimeoutMs = options.quotaTimeoutMs ?? DEFAULT_QUOTA_PROBE_TIMEOUT_MS;
  }

  invalidateQuotaCache(): void {
    this.quotaCache = null;
    this.quotaInvalidationGen += 1;
  }

  canMutateLegions(): boolean {
    return this.mutateLegions;
  }

  private commanderItem({ id, host, clientName, label, pid }: CommanderAttribution): DashboardCommander {
    return { id, host, client_name: clientName, label, pid, is_current: id === this.getCommander?.().id };
  }

  getEditorScheme(): EditorScheme {
    try {
      return this.editorSchemeFn?.() ?? "copy";
    } catch {
      return "copy";
    }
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

  private maybeReconcileTask(record: TaskRecord): TaskRecord {
    if (this.mode !== "mcp" || !this.runner || record.status !== "running") {
      return record;
    }
    return this.runner.reconcileTaskRecord(record);
  }

  private toTaskItem(
    record: TaskRecord,
    home: string,
    childrenCounts: Map<string, number>,
    nowMs: number,
    options?: { probeLiveTail?: boolean }
  ): DashboardTaskItem {
    const isActive = this.runner ? this.runner.isActive(record.taskId) : false;
    const processStatus: RecordedProcessStatus =
      record.status !== "running"
        ? { status: "unknown" }
        : this.runner
          ? this.runner.inspectTaskLiveness(record)
          : inspectTaskProcessState(record);
    const logFile = this.safeLogFile(record.taskId, home);
    const logStat = logFile ? statSafeRegularFile(logFile) : null;
    const updatedMs = Date.parse(record.updatedAt) || Date.parse(record.createdAt) || nowMs;
    const liveness = computeLiveness({
      status: record.status,
      isActive,
      processStatus,
      logMtimeMs: logStat?.mtimeMs ?? null,
      updatedAtMs: updatedMs,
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

    const intervention = describeTaskIntervention(record, home, this.getEditorScheme());
    const worktreeVis = formatWorktreeVisibility(record);
    const lastActivityMs = Math.max(logStat?.mtimeMs ?? 0, updatedMs);
    let safeOutputFile: string | null = null;
    try {
      safeOutputFile = resolveSafeTaskFile(record.taskId, "last-message.txt", home);
    } catch {
      safeOutputFile = null;
    }
    const hasRawOutput = Boolean(record.rawLastMessage?.trim()) || Boolean(safeOutputFile);

    return {
      task_id: record.taskId,
      ...(record.commander && { commander: this.commanderItem(record.commander) }),
      ...(record.legionId && { legion_id: record.legionId }),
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
      ...(intervention && {
        human_intervention: {
          tier: intervention.tier, reason_code: intervention.reasonCode,
          reason: intervention.reason, remediation: intervention.remediation,
          editor_url: intervention.editorUrl, active_takeover: intervention.activeTakeover,
        },
      }),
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
      cancellable:
        this.mode === "mcp" &&
        Boolean(this.runner) &&
        record.status === "running" &&
        (isActive ||
          processStatus.status === "dead" ||
          (processStatus.status === "alive_verified" && processStatus.canSignal)),
      pid: record.pid,
    };
  }

  private loadTaskInventory(home: string) {
    return listTaskInventory(home, {
      reconcileRunning: (record) => this.maybeReconcileTask(record),
    });
  }

  private buildChildrenCounts(
    tasks: TaskRecord[],
    targetIds?: ReadonlySet<string>
  ): Map<string, number> {
    const counts = new Map<string, number>();
    for (const t of tasks) {
      if (t.parentTaskId && (!targetIds || targetIds.has(t.parentTaskId))) {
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
    const {
      tasks: allTasks,
      runningTasks,
      statusCounts,
      corrupt,
    } = this.loadTaskInventory(home);

    const executorSet = new Set<string>();
    const cwdCounts = new Map<string, number>();

    for (const t of allTasks) {
      executorSet.add(t.executor);
      cwdCounts.set(t.cwd, (cwdCounts.get(t.cwd) ?? 0) + 1);
    }

    const statusFilter = filters?.status && filters.status !== "all" ? filters.status : undefined;
    const execFilter = filters?.executor?.trim() || undefined;
    const cwdFilter = filters?.cwd?.trim() || undefined;
    const q = filters?.query?.trim().toLowerCase() || undefined;
    const limit = Math.max(1, Math.min(filters?.limit ?? 60, 200));

    const candidates = statusFilter === "running" ? runningTasks : allTasks;
    const matchedRunning: TaskRecord[] = [];
    const matchedHistorical: TaskRecord[] = [];

    for (const t of candidates) {
      if (statusFilter && t.status !== statusFilter) continue;
      if (execFilter && t.executor !== execFilter) continue;
      if (cwdFilter && t.cwd !== cwdFilter) continue;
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
        if (!hay.includes(q)) continue;
      }
      if (t.status === "running") {
        matchedRunning.push(t);
      } else {
        matchedHistorical.push(t);
      }
    }

    // Both partitions preserve newest-first order from listTaskInventory; pin running tasks on top.
    const totalMatching = matchedRunning.length + matchedHistorical.length;
    const visible =
      matchedRunning.length >= limit
        ? matchedRunning.slice(0, limit)
        : matchedRunning.concat(matchedHistorical.slice(0, limit - matchedRunning.length));

    const visibleIds = new Set(visible.map((t) => t.taskId));
    const childrenCounts = this.buildChildrenCounts(allTasks, visibleIds);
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
      current_commander_id: this.getCommander?.().id,
      total_matching: totalMatching,
      status_counts: statusCounts,
      facets: {
        executors: [...executorSet].sort((a, b) => a.localeCompare(b)),
        cwds,
      },
      corrupt_count: corrupt.length,
      tasks: items,
    };
  }

  getTaskDetail(taskId: string): DashboardTaskDetail {
    const safeId = assertSafeTaskId(taskId);
    const home = this.resolveHome();
    const rawRecord = loadTask(safeId, home);
    if (!rawRecord) {
      throw new Error(`Task not found: ${safeId}`);
    }
    const record = this.maybeReconcileTask(rawRecord);

    const { tasks: allTasks } = listTaskInventory(home);
    const childrenCounts = this.buildChildrenCounts(allTasks, new Set([safeId]));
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

    const rawParent = record.parentTaskId
      ? allTasks.find((t) => t.taskId === record.parentTaskId) ?? null
      : null;
    const parentRecord = rawParent ? this.maybeReconcileTask(rawParent) : null;
    const childrenRecords = allTasks
      .filter((t) => t.parentTaskId === safeId)
      .map((t) => this.maybeReconcileTask(t))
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
    const rawRecord = loadTask(safeId, home);
    if (!rawRecord) {
      throw new Error(`Task not found: ${safeId}`);
    }
    const record = this.maybeReconcileTask(rawRecord);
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

  async getExecutors(options?: { checkHealth?: boolean; force?: boolean }): Promise<DashboardExecutorsResponse> {
    const home = this.resolveHome();
    const configPath = this.resolveConfigPath();
    const cfg = loadConfig(configPath, home);
    const strategy = resolveStrategyInfo(resolveActiveStrategy(cfg), home);
    const server = this.runtimeInfoFn();

    const nowMs = Date.now();
    let healthByName: Map<string, AdapterHealth> | null = this.healthCache?.byName ?? null;
    let healthCheckedAt: string | null = this.healthCache
      ? new Date(this.healthCache.atMs).toISOString()
      : null;

    if (
      options?.checkHealth &&
      (options.force || !this.healthCache || nowMs - this.healthCache.atMs > HEALTH_CACHE_TTL_MS)
    ) {
      const seq = ++this.healthCheckSeq;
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
      if (seq === this.healthCheckSeq) this.healthCache = { atMs: nowMs, byName: fresh };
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

  async getQuotas(options?: { force?: boolean }): Promise<DashboardQuotasResponse> {
    const force = Boolean(options?.force);
    const home = this.resolveHome();
    const configPath = this.resolveConfigPath();
    const cfg = loadConfig(configPath, home);
    const configSignature = computeQuotaConfigSignature(cfg.executors);
    const nowMs = Date.now();

    if (
      !force &&
      this.quotaCache &&
      this.quotaCache.configSignature === configSignature &&
      nowMs - this.quotaCache.checkedAtMs < this.quotaCacheTtlMs
    ) {
      return {
        generated_at: new Date(nowMs).toISOString(),
        checked_at: this.quotaCache.checkedAtIso,
        cached: true,
        ttl_ms: this.quotaCacheTtlMs,
        summary: this.quotaCache.summary,
        entries: this.quotaCache.entries,
      };
    }

    const active = this.quotaInFlight;
    if (
      active &&
      active.configSignature === configSignature &&
      active.invalidatedGen === this.quotaInvalidationGen &&
      (!force || active.forced)
    ) {
      const coalesced = await active.promise;
      return {
        generated_at: new Date().toISOString(),
        checked_at: coalesced.checkedAtIso,
        cached: false,
        ttl_ms: this.quotaCacheTtlMs,
        summary: coalesced.summary,
        entries: coalesced.entries,
      };
    }

    const seq = ++this.quotaProbeSeq;
    const invalidatedGen = this.quotaInvalidationGen;
    const promise = probeQuotasForProfiles(cfg.executors, {
      timeoutMs: this.quotaTimeoutMs,
      probeQuotaFn: this.probeQuotaFn,
    })
      .then((res) => {
        const checkedAtMs = Date.now();
        const checkedAtIso = new Date(checkedAtMs).toISOString();
        const snapshot = {
          checkedAtMs,
          checkedAtIso,
          entries: res.entries,
          summary: res.summary,
        };
        if (
          seq === this.quotaProbeSeq &&
          invalidatedGen === this.quotaInvalidationGen
        ) {
          this.quotaCache = {
            configSignature,
            ...snapshot,
            seq,
          };
        }
        return snapshot;
      })
      .finally(() => {
        if (this.quotaInFlight?.seq === seq) {
          this.quotaInFlight = null;
        }
      });

    this.quotaInFlight = {
      configSignature,
      forced: force,
      seq,
      invalidatedGen,
      promise,
    };

    const fresh = await promise;
    return {
      generated_at: new Date().toISOString(),
      checked_at: fresh.checkedAtIso,
      cached: false,
      ttl_ms: this.quotaCacheTtlMs,
      summary: fresh.summary,
      entries: fresh.entries,
    };
  }

  async cancelTask(
    taskId: string,
    confirm: boolean,
    expectedStatus?: TaskStatus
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
    if (expectedStatus !== undefined) {
      const rawCurrent = loadTask(safeId, home);
      if (!rawCurrent) {
        throw new Error(`Task not found: ${safeId}`);
      }
      const current = this.maybeReconcileTask(rawCurrent);
      if (current.status !== expectedStatus) {
        throw new TaskStatusMismatchError(safeId, expectedStatus, current.status);
      }
    }
    const outcome = await this.runner.cancel(safeId);
    const { tasks: allTasks } = listTaskInventory(home);
    const childrenCounts = this.buildChildrenCounts(allTasks, new Set([outcome.task.taskId]));
    return {
      ok: true,
      signal_sent: outcome.signalSent,
      message: outcome.message,
      task: this.toTaskItem(outcome.task, home, childrenCounts, Date.now(), {
        probeLiveTail: false,
      }),
    };
  }

  private buildReadOnlyOverview(legionId: string, home: string): LegionOverview {
    const safeId = assertSafeLegionId(legionId);
    const legion = loadLegion(safeId, home);
    if (!legion) {
      throw new Error(`Legion not found: ${safeId}`);
    }
    return readLegionOverview(legion, home, this.getEditorScheme());
  }

  listCommanders(): DashboardCommandersResponse {
    const home = this.resolveHome();
    const { commanders: groups, stamps } = loadCommanderIndex(home, { tasks: loadTask, legions: loadLegion });
    const alerts = new Map<string, { version: string; waiting: boolean }>();
    const commanders = groups.map(group => {
      const summary: DashboardCommanderSummary = {
        ...(group.commander ? this.commanderItem(group.commander)
          : { id: null, label: "Legacy / Unassigned", is_current: false }),
        mission_ids: [], wargame_ids: [], standalone_task_ids: group.standaloneTaskIds,
        missions: 0, wargames: 0, standalone_tasks: group.standaloneTaskIds.length,
        active_missions: 0, active_wargames: 0, active_standalone_tasks: 0,
        waiting_for_human_count: 0, stalls_count: 0,
      };
      for (const id of group.legionIds) {
        const legion = loadLegion(id, home);
        if (!legion || legion.commander?.id !== group.commander?.id) continue;
        if (legion.kind === "wargame") {
          summary.wargame_ids.push(id);
          if (legion.status === "active") summary.active_wargames++;
        } else {
          summary.mission_ids.push(id);
          if (legion.status === "active") summary.active_missions++;
        }
        const { counts, stalls } = readBoardStats(legion, home, loadMembers(id, home));
        summary.waiting_for_human_count += counts.waitingForHuman ?? 0;
        summary.stalls_count += stalls.length;
      }
      summary.missions = summary.mission_ids.length;
      summary.wargames = summary.wargame_ids.length;
      const attention = new Set(group.attentionTaskIds);
      for (const id of group.standaloneTaskIds) {
        const takeover = getHumanTakeover(id, home);
        if (!attention.has(id)) {
          if (takeover?.status === "waiting_for_human") summary.waiting_for_human_count++;
          continue;
        }
        // A terminal prompt can come from free-form output or a log tail. Never cache live tasks.
        const file = this.safeLogFile(id, home);
        const log = file && fs.lstatSync(file, { throwIfNoEntry: false });
        const version = JSON.stringify([home, stamps[`tasks/${id}`], takeover?.status,
          log && [log.dev, log.ino, log.ctimeMs, log.size]]);
        const cached = this.terminalAlerts.get(id);
        if (cached?.version === version) {
          if (cached.waiting) summary.waiting_for_human_count++;
          alerts.set(id, cached);
          continue;
        }
        const record = loadTask(id, home);
        if (!record || record.legionId || record.commander?.id !== group.commander?.id) continue;
        const task = this.maybeReconcileTask(record);
        if (task.status === "running") summary.active_standalone_tasks++;
        const waiting = !!describeTaskIntervention(task, home);
        if (waiting) summary.waiting_for_human_count++;
        if (record.status !== "running") alerts.set(id, { version, waiting });
      }
      return summary;
    });
    this.terminalAlerts = alerts;
    return {
      generated_at: new Date().toISOString(), server_mode: this.mode,
      current_commander_id: this.getCommander?.().id, commanders,
    };
  }

  listLegions(limit = 50): DashboardLegionsResponse {
    const home = this.resolveHome();
    const bounded = Math.max(1, Math.min(limit, 100));
    const records = listStoredLegions(bounded, home);
    const items: DashboardLegionListItem[] = records.map((rec) => {
      const overview = readLegionSummary(rec, home);
      return {
        legion_id: rec.legionId,
        ...(rec.commander && { commander: this.commanderItem(rec.commander) }),
        kind: rec.kind,
        title: rec.title,
        ...(rec.goal ? { goal: rec.goal } : {}),
        cwd: rec.cwd,
        cwd_name: basenameOrSelf(rec.cwd),
        status: rec.status,
        ...(rec.outcome ? { outcome: rec.outcome } : {}),
        created_at: rec.createdAt,
        updated_at: rec.updatedAt,
        ...(rec.finishedAt ? { finished_at: rec.finishedAt } : {}),
        channels_count: rec.channels.length,
        counts: overview.counts,
        progress_pct: overview.progressPct,
        stalls_count: overview.stalls.length,
        waiting_for_human_count: overview.counts.waitingForHuman,
        active_members: overview.members
          .filter((m) => m.status === "working" && m.role !== "coordinator")
          .map((m) => m.name),
      };
    });
    return {
      generated_at: new Date().toISOString(),
      server_mode: this.mode,
      editor_scheme: this.getEditorScheme(),
      can_mutate_legions: this.mutateLegions,
      current_commander_id: this.getCommander?.().id,
      legions: items,
    };
  }

  getLegionOverview(legionId: string): LegionOverview {
    const safeId = assertSafeLegionId(legionId);
    if (this.legionEngine) {
      try {
        return this.legionEngine.buildOverview(safeId, { editorScheme: this.getEditorScheme() });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("not found")) {
          throw new Error(`Legion not found: ${safeId}`);
        }
        throw err;
      }
    }
    return this.buildReadOnlyOverview(safeId, this.resolveHome());
  }

  getLegionBoard(
    legionId: string,
    filters?: {
      channel?: string;
      sinceSeq?: number;
      author?: string;
      query?: string;
      tag?: LegionTag;
      limit?: number;
    }
  ): DashboardLegionBoardResponse {
    const safeId = assertSafeLegionId(legionId);
    const home = this.resolveHome();
    const legion = loadLegion(safeId, home);
    if (!legion) {
      throw new Error(`Legion not found: ${safeId}`);
    }
    const allMessages = readBoardMessages(safeId, undefined, home);
    const latestSeq = allMessages.length > 0 ? allMessages[allMessages.length - 1]!.seq : 0;
    const q = filters?.query?.trim().toLowerCase() || undefined;
    const filtered = allMessages.filter((m) => {
      if (filters?.sinceSeq !== undefined && m.seq <= filters.sinceSeq) return false;
      if (filters?.channel && m.channel !== filters.channel) return false;
      if (filters?.author && m.author !== filters.author) return false;
      if (filters?.tag && !m.tags.includes(filters.tag)) return false;
      if (q) {
        const hay = `${m.author} ${m.channel} ${m.text} ${m.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const limit = Math.max(1, Math.min(filters?.limit ?? 200, 500));
    return {
      legion_id: safeId,
      latest_seq: latestSeq,
      channels: legion.channels,
      messages: filtered.slice(-limit),
    };
  }

  getLegionRaw(legionId: string, file: LegionRawFileKind): DashboardLegionRawResponse {
    const safeId = assertSafeLegionId(legionId);
    const home = this.resolveHome();
    const paths = assertSafeLegionDir(safeId, home);
    const targetMap: Record<LegionRawFileKind, string> = {
      meta: paths.metaPath,
      members: paths.membersPath,
      board: paths.boardPath,
      plan: paths.planPath,
      view: paths.viewPath,
      dag: paths.dagPath,
      wargame: paths.wargamePath,
      verdict: paths.verdictPath,
    };
    if (!Object.hasOwn(targetMap, file)) {
      throw new Error(`Invalid legion raw file kind: ${String(file)}`);
    }
    const filePath = targetMap[file];
    const stat = statSafeRegularFile(filePath);
    if (!stat) {
      return {
        legion_id: safeId,
        file,
        exists: false,
        bytes: 0,
        truncated: false,
        content: "",
      };
    }
    const read = readBoundedTextFile(filePath, MAX_LEGION_RAW_BYTES);
    return {
      legion_id: safeId,
      file,
      exists: true,
      bytes: read?.totalBytes ?? stat.size,
      truncated: read?.truncated ?? false,
      content: read?.text ?? "",
    };
  }

  async runLegionAction(req: LegionActionRequest): Promise<Record<string, unknown>> {
    if (!this.mutateLegions || !this.legionEngine) {
      throw new Error(
        "Legion mutations are disabled in read-only mode. Run `marshai ui --interactive` or use the native MarshAI MCP App."
      );
    }
    switch (req.action) {
      case "create": {
        const res = this.legionEngine.createLegion({
          title: req.title,
          goal: req.goal,
          cwd: req.cwd,
        });
        return { ok: true, action: req.action, ...res };
      }
      case "add_worker": {
        const res = await this.legionEngine.addWorker({
          legionId: assertSafeLegionId(req.legion_id),
          name: req.name,
          role: req.role,
          brief: req.brief,
          executor: req.executor,
          model: req.model,
          effort: req.effort,
          sandbox: req.sandbox,
          workspace: req.workspace,
          fork: req.fork,
          n: req.n,
          tasks: req.tasks,
          channels: req.channels,
          waitMs: 0,
        });
        return { ok: true, action: req.action, ...res };
      }
      case "post": {
        const res = await this.legionEngine.postMessage({
          legionId: assertSafeLegionId(req.legion_id),
          author: req.author?.trim() || "coordinator",
          text: req.text,
          channel: req.channel,
          wake: req.wake,
        });
        return { ok: true, action: req.action, ...res };
      }
      case "switch_model": {
        const res = await this.legionEngine.switchModel({
          legionId: assertSafeLegionId(req.legion_id),
          name: req.name,
          executor: req.executor,
          model: req.model,
          effort: req.effort,
          wake: req.wake,
        });
        return { ok: true, action: req.action, ...res };
      }
      case "kill_member": {
        if (!req.confirm) {
          throw new Error("Killing a legion member requires explicit confirmation (confirm: true).");
        }
        const res = await this.legionEngine.killMember({
          legionId: assertSafeLegionId(req.legion_id),
          name: req.name,
          force: req.force,
        });
        return { ok: true, action: req.action, ...res };
      }
      case "finish": {
        if (req.outcome !== undefined && !LegionOutcomeSchema.safeParse(req.outcome).success) {
          throw new Error(
            `Invalid finish outcome "${String(req.outcome)}". Expected completed, partial, or cancelled.`
          );
        }
        const legion = this.legionEngine.finishLegion(
          assertSafeLegionId(req.legion_id),
          req.summary,
          req.outcome
        );
        return { ok: true, action: req.action, legion };
      }
      case "update_plan": {
        const res = this.legionEngine.updatePlan({
          legionId: assertSafeLegionId(req.legion_id),
          goal: req.goal,
          steps: req.steps,
        });
        return { ok: true, action: req.action, ...res };
      }
    }

    const parsed = DashboardControl.safeParse(req);
    if (!parsed.success) throw new Error(`Invalid legion action: ${parsed.error.issues[0].message}`);
    const control = parsed.data;
    const legionId = assertSafeLegionId(control.legion_id);
    const response = { ok: true, action: control.action };
    switch (control.action) {
      case "take_over": {
        const res = await this.legionEngine.takeOverMember({
          legionId, name: control.name, tier: control.tier, reason: control.reason,
        });
        return { ...response, ...formatMemberAction(res) };
      }
      case "resume_takeover": {
        const res = await this.legionEngine.resumeMemberTakeover({
          legionId, name: control.name, instruction: control.instruction, continueRun: control.continue_run,
          waitMs: control.wait_ms, timeoutMs: control.timeout_ms,
        });
        return { ...response, ...formatMemberAction(res) };
      }
      case "steer": {
        const res = await this.legionEngine.steerMember({
          legionId, name: control.name, instruction: control.instruction,
          waitMs: control.wait_ms, timeoutMs: control.timeout_ms,
        });
        return { ...response, ...formatMemberAction(res) };
      }
      case "wargame_judge":
      case "wargame_revise": {
        if (this.legionEngine.getSessionContext().role !== "commander") {
          throw new Error("Only the Commander can manage Wargames.");
        }
        if (control.action === "wargame_judge") {
          const res = await this.legionEngine.judgeWargame({
            legionId, judges: control.judges, judgeExecutor: control.judge_executor,
            instructions: control.instructions, waitMs: control.wait_ms ?? 0, timeoutMs: control.timeout_ms,
          });
          return "verdict_id" in res ? { ...response, verdict: res } : { ...response, ...res };
        }
        const { candidate, feedback } = control;
        const expected = this.legionEngine.getWargameStatus(legionId).wargame.candidates.find(c => c.name === candidate);
        if (!expected) throw new Error(`Invalid Wargame candidate "${candidate}".`);
        if (expected.sandbox === "danger-full-access") {
          throw new Error("Revision with danger-full-access requires explicit confirmation via marshai_wargame.");
        }
        const res = await this.legionEngine.reviseWargameCandidate({ legionId, candidate, feedback, expected });
        return { ...response, ...res };
      }
    }
  }

  getBootstrapPayload(args?: {
    task_id?: string;
    legion_id?: string;
    cwd?: string;
    status?: TaskStatus | "all";
    view?: DashboardMainView;
  }): DashboardBootstrapPayload {
    const initialStatus = args?.status ?? "all";
    const initialCwd = args?.cwd?.trim() || null;
    const initialTaskId = args?.task_id ? assertSafeTaskId(args.task_id) : null;
    const initialLegionId = args?.legion_id ? assertSafeLegionId(args.legion_id) : null;
    const snapshot = this.listTasks({
      status: initialStatus,
      cwd: initialCwd ?? undefined,
      limit: 60,
    });
    let legionsSummary = { total: 0, active: 0, working_members: 0 };
    try {
      const sw = this.listLegions(50);
      legionsSummary = {
        total: sw.legions.length,
        active: sw.legions.filter((s) => s.status === "active").length,
        working_members: sw.legions.reduce((acc, s) => acc + s.counts.working, 0),
      };
    } catch {
      // Keep bootstrap resilient even if legions dir cannot be inspected.
    }
    return {
      initial_view: initialDashboardView({
        view: args?.view,
        taskId: initialTaskId,
        legionId: initialLegionId,
        activeLegions: legionsSummary.active,
        taskCount: snapshot.tasks.length,
      }),
      initial_task_id: initialTaskId,
      initial_legion_id: initialLegionId,
      initial_cwd: initialCwd,
      initial_status: initialStatus,
      server_mode: this.mode,
      editor_scheme: this.getEditorScheme(),
      can_mutate_legions: this.mutateLegions,
      current_commander_id: this.getCommander?.().id,
      legions_summary: legionsSummary,
      snapshot,
    };
  }
}
