import type { DashboardLegionListItem, DashboardMainView, DashboardTaskItem } from "../../src/ui/service";

export type AdapterKind =
  | "codex"
  | "claude"
  | "antigravity"
  | "opencode"
  | "cursor"
  | "custom"
  | "acp";
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type EffortLevel =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";
export type TaskKind = "run" | "resume" | "review";
export type TaskStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out";
export type LivenessState = "active" | "working" | "quiet" | "orphaned" | "terminal";
export type TimelineEventKind =
  | "lifecycle"
  | "commentary"
  | "command"
  | "tool"
  | "file_change"
  | "error"
  | "raw";
export type TimelineEventStatus = "running" | "completed" | "failed" | "info" | "warning";

export interface GitSnapshot {
  base_commit?: string;
  head_commit?: string;
  has_uncommitted_changes?: boolean;
}

export interface CommandRunResult {
  command: string;
  passed: boolean;
  notes: string;
}

export interface StructuredTaskResult {
  status: "completed" | "partial" | "blocked" | "failed";
  summary: string;
  changed_files: string[];
  commands_run: CommandRunResult[];
  blockers: string[];
  next_steps: string[];
}

export type { DashboardTaskItem };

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
  result?: StructuredTaskResult;
  raw_output?: string;
  raw_output_truncated: boolean;
  raw_output_bytes: number;
  is_markdown_output: boolean;
  lineage: {
    parent: DashboardLineageNode | null;
    children: DashboardLineageNode[];
  };
}

export interface TimelineFileChange {
  path: string;
  kind: string;
}

export interface TimelineUsage {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  total_tokens?: number;
}

export interface TimelineEvent {
  id: string;
  kind: TimelineEventKind;
  status: TimelineEventStatus;
  title: string;
  detail?: string;
  detail_truncated?: boolean;
  phase?: string;
  command?: string;
  exit_code?: number | null;
  files?: TimelineFileChange[];
  usage?: TimelineUsage;
  severity?: "info" | "warning" | "error";
  line_number: number;
}

export interface RawLogLine {
  line_number: number;
  text: string;
  truncated?: boolean;
}

export interface TaskLogResponse {
  task_id: string;
  status: TaskStatus;
  is_active: boolean;
  exists: boolean;
  file_size: number;
  mtime_ms: number | null;
  start_byte: number;
  end_byte: number;
  next_cursor_byte: number;
  has_more_before: boolean;
  incremental: boolean;
  mode: "timeline" | "raw" | "both";
  events: TimelineEvent[];
  events_truncated: boolean;
  in_flight_count: number;
  latest_usage?: TimelineUsage;
  raw_lines: RawLogLine[];
  raw_truncated: boolean;
}

export interface TaskGitDiffReport {
  task_id: string;
  available: boolean;
  repo_path: string | null;
  worktree: boolean;
  worktree_verified?: boolean;
  base_commit?: string;
  head_commit?: string;
  has_uncommitted_changes?: boolean;
  status_files: Array<{ status: string; path: string }>;
  diff_stats: Array<{ path: string; added: number | null; deleted: number | null }>;
  diff_text: string;
  total_diff_bytes: number;
  truncated: boolean;
  error?: string;
}

export interface DurationStats {
  count: number;
  min_ms: number | null;
  max_ms: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  avg_ms: number | null;
  total_ms: number;
}

export interface ExecutorStatsRow {
  executor: string;
  adapter: AdapterKind;
  total_tasks: number;
  terminal_tasks: number;
  by_status: Record<TaskStatus, number>;
  success_rate: number | null;
  duration_ms: DurationStats;
  tokens: { reported_tasks: number; total: number; avg: number | null };
  reviews: { total: number; completed: number; with_blockers: number; total_blockers: number };
  worktrees: { total_used: number; verified: number };
}

export interface TaskStatsReport {
  schema: "marshai-stats/v1";
  ok: true;
  tasks_root: string;
  filters: {
    since?: string;
    since_ms?: number;
    executor?: string;
    kind?: TaskKind;
    cwd?: string;
  };
  summary: {
    total_tasks: number;
    corrupt_tasks: number;
    by_status: Record<TaskStatus, number>;
    by_kind: Record<TaskKind, number>;
    terminal_tasks: number;
    success_rate: number | null;
    duration_ms: DurationStats;
    tokens: { reported_tasks: number; total: number; avg: number | null };
    reviews: { total: number; completed: number; with_blockers: number; total_blockers: number };
    worktrees: { total_used: number; verified: number };
  };
  by_executor: ExecutorStatsRow[];
}

export interface AdapterHealth {
  status: "ready" | "needs_auth" | "unavailable";
  available: boolean;
  version?: string;
  message?: string;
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
  server: {
    version: string;
    entrypoint: string;
    package_root: string;
    stale: boolean;
    warning?: string;
  };
  policy: {
    allowSelfDelegation: boolean;
    strategy?: string;
    rules: Array<{
      id: string;
      when: string;
      executor: string;
      model?: string;
      effort?: EffortLevel;
      worktree?: boolean;
      notes?: string;
    }>;
  } | null;
  strategy: {
    name: string;
    definition_path: string | null;
    workspace_path: string | null;
    installed: boolean;
  };
  health_checked_at: string | null;
  executors: DashboardExecutorEntry[];
}

export type QuotaProbeStatus = "ok" | "needs_auth" | "unavailable" | "unsupported" | "error";
export type QuotaProbeKind = "quota" | "plan_only" | "usage_stats" | "unsupported";

export interface QuotaWindow {
  id: string;
  label: string;
  group?: string;
  window?: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetsAt?: string;
}

export interface QuotaCredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance?: string;
}

export interface QuotaUsageTokens {
  input: number;
  output: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total: number;
}

export interface QuotaUsageModel {
  id: string;
  provider?: string;
  variant?: string;
  steps?: number;
  costUsd?: number;
  tokens?: QuotaUsageTokens;
}

export interface QuotaUsageStats {
  periodDays?: number;
  from?: string;
  to?: string;
  sessions?: number;
  prompts?: number;
  steps?: number;
  activeDays?: number;
  costUsd?: number;
  tokens?: QuotaUsageTokens;
  models?: readonly QuotaUsageModel[];
}

export interface QuotaProbeResult {
  adapter: string;
  status: QuotaProbeStatus;
  kind: QuotaProbeKind;
  checkedAt: string;
  plan?: string;
  exhausted?: boolean;
  windows: readonly QuotaWindow[];
  credits?: QuotaCredits;
  usageStats?: QuotaUsageStats;
  note?: string;
  error?: string;
}

export interface ExecutorQuotaEntry {
  key: string;
  adapter: AdapterKind;
  display_name: string;
  command: string;
  isolated: boolean;
  executors: string[];
  result: QuotaProbeResult;
}

export interface QuotaSummary {
  total: number;
  ok: number;
  exhausted: number;
  warning: number;
  needs_auth: number;
  unavailable: number;
  worst_used_percent: number | null;
}

export interface DashboardQuotasResponse {
  generated_at: string;
  checked_at: string;
  cached: boolean;
  ttl_ms: number;
  summary: QuotaSummary;
  entries: ExecutorQuotaEntry[];
}

export type { DashboardMainView };

export type { HumanInterventionTier } from "../../src/takeover-store";
export type {
  LegionBoardMessage,
  LegionChannelRecord,
  LegionHumanIntervention,
  LegionMember,
  LegionMemberRole,
  LegionMemberStatus,
  LegionOutcome,
  LegionOverview,
  LegionOverviewCounts,
  LegionPlan,
  LegionPlanStep,
  LegionRecord,
  LegionScreenshotRef,
  LegionStallFinding,
  LegionTag,
  LegionView,
  LegionViewGroup,
  LegionWorkspaceMode,
  WargameJudgeRunRecord,
  WargameMatrix,
  WargameMatrixRow,
  WargameVerdict,
  WargameVerdictSummary,
} from "../../src/legion/types";
export type { DashboardLegionListItem };
export type {
  DashboardCommander,
  DashboardCommanderSummary,
  DashboardCommandersResponse,
  DashboardLegionBoardResponse,
  DashboardLegionRawResponse,
  LegionActionRequest,
  LegionRawFileKind,
} from "../../src/ui/service";

export interface DashboardLegionsResponse {
  current_commander_id?: string;
  generated_at: string;
  server_mode: "mcp" | "http";
  editor_scheme?: EditorScheme;
  can_mutate_legions: boolean;
  legions: DashboardLegionListItem[];
}

export type EditorScheme =
  | "antigravity-pane"
  | "cursor"
  | "vscode"
  | "vscode-insiders"
  | "zed"
  | "copy";

export interface DashboardBootstrapPayload {
  current_commander_id?: string;
  initial_view: DashboardMainView;
  initial_task_id: string | null;
  initial_legion_id?: string | null;
  initial_cwd: string | null;
  initial_status: TaskStatus | "all";
  server_mode: "mcp" | "http";
  editor_scheme?: EditorScheme;
  can_mutate_legions?: boolean;
  legions_summary?: {
    total: number;
    active: number;
    working_members: number;
  };
  snapshot: DashboardTasksResponse;
}

export type DisplayMode = "inline" | "fullscreen" | "pip";

export interface HostCapabilitiesSummary {
  mode: "mcp" | "http" | "openai";
  editorScheme: EditorScheme;
  canOpenFileInPane: boolean;
  canUpdateModelContext: boolean;
  canSendMessage: boolean;
  canOpenExternalLink: boolean;
  canCancelTasks: boolean;
  canMutateLegions: boolean;
  canToggleFullscreen: boolean;
}
