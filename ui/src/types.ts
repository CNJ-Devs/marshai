export type AdapterKind =
  | "codex"
  | "claude"
  | "antigravity"
  | "opencode"
  | "cursor"
  | "custom";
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

export type DashboardMainView = "legions" | "tasks" | "stats";

export type LegionMemberRole = "coordinator" | "worker" | "monitor" | "narrator";
export type LegionMemberStatus = "working" | "waiting" | "stopped" | "killed";
export type LegionWorkspaceMode = "inherit" | "share" | "branch";
export type LegionTag = "done" | "checkpoint" | "stall" | "quota";
export type LegionRawFileKind = "meta" | "members" | "board" | "plan" | "view";

export interface LegionScreenshotRef {
  path: string;
  caption?: string;
}

export interface LegionChannelRecord {
  name: string;
  description?: string;
  createdAt: string;
  archived?: boolean;
  members: string[];
}

export interface LegionMember {
  name: string;
  role: LegionMemberRole;
  status: LegionMemberStatus;
  executor?: string;
  adapter?: AdapterKind;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  cwd: string;
  workspaceMode: LegionWorkspaceMode;
  worktreePath?: string | null;
  forkedFrom?: string;
  currentTaskId?: string;
  silentThresholdMs?: number;
  statusNote?: string;
  lastTaskId?: string;
  sessionId?: string;
  taskIds: string[];
  lastPostedSeq?: number;
  lastSeenAt?: string;
  createdAt: string;
  updatedAt: string;
  autoWakeHops?: number;
  brief?: string;
  slice?: string;
}

export interface LegionBoardMessage {
  seq: number;
  legionId: string;
  author: string;
  channel: string;
  text: string;
  mentions: string[];
  channelMentions: string[];
  citations: number[];
  tags: LegionTag[];
  screenshots: LegionScreenshotRef[];
  taskId?: string;
  timestamp: string;
  kind?: "brief" | "message" | "system" | "completion" | "stall" | "plan" | "model_switch";
}

export interface LegionPlanStep {
  title: string;
  status: "pending" | "in_progress" | "done" | "blocked" | "skipped";
  owner?: string;
}

export interface LegionPlan {
  goal: string;
  updatedAt: string;
  steps: LegionPlanStep[];
}

export interface LegionViewGroup {
  id: string;
  label: string;
  members: string[];
  status: "pending" | "active" | "done" | "blocked";
}

export interface LegionView {
  title?: string;
  goal?: string;
  summary?: string;
  groups: LegionViewGroup[];
  updatedAt: string;
}

export interface LegionRecord {
  legionId: string;
  kind?: "mission" | "wargame";
  title: string;
  goal?: string;
  cwd: string;
  status: "active" | "finished";
  maxAutoWakeHops: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  channels: LegionChannelRecord[];
}

export interface LegionStallFinding {
  kind: "silent_working" | "unanswered_mention" | "no_coordinator_activity" | "stuck_wait";
  member?: string;
  seq?: number;
  ageMs: number;
  message: string;
  recommendedAction: string;
}

export interface LegionOverviewCounts {
  total: number;
  working: number;
  waiting: number;
  stopped: number;
  killed: number;
  messages: number;
  doneCount: number;
}

export interface LegionOverview {
  legion: LegionRecord;
  plan: LegionPlan | null;
  view: LegionView | null;
  members: LegionMember[];
  counts: LegionOverviewCounts;
  progressPct: number;
  recentScreenshots: LegionScreenshotRef[];
  stalls: LegionStallFinding[];
  latestMessages: LegionBoardMessage[];
}

export interface DashboardLegionListItem {
  legion_id: string;
  kind?: LegionRecord["kind"];
  title: string;
  goal?: string;
  cwd: string;
  cwd_name: string;
  status: "active" | "finished";
  created_at: string;
  updated_at: string;
  finished_at?: string;
  channels_count: number;
  counts: LegionOverviewCounts;
  progress_pct: number;
  stalls_count: number;
  active_members: string[];
}

export interface DashboardLegionsResponse {
  generated_at: string;
  server_mode: "mcp" | "http";
  editor_scheme?: EditorScheme;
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

export type LegionActionRequest =
  | { action: "create"; title: string; goal?: string; cwd: string }
  | {
      action: "add_worker";
      legion_id: string;
      name: string;
      role?: LegionMemberRole;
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
  | { action: "finish"; legion_id: string; summary?: string }
  | {
      action: "update_plan";
      legion_id: string;
      goal?: string;
      steps?: LegionPlanStep[];
    };

export type EditorScheme =
  | "antigravity-pane"
  | "cursor"
  | "vscode"
  | "vscode-insiders"
  | "zed"
  | "copy";

export interface DashboardBootstrapPayload {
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
