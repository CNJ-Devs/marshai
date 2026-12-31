import type { CommanderAttribution } from "../commanders.js";
import type { HumanInterventionTier, HumanTakeoverRecord } from "../takeover-store.js";
import type { AdapterKind, EffortLevel, SandboxMode, StructuredTaskResult, TaskStatus } from "../types.js";

export type LegionMemberRole = "coordinator" | "worker" | "monitor" | "narrator" | "candidate";

export type LegionMemberStatus = "working" | "waiting" | "waiting_for_human" | "stopped" | "killed";

export type LegionWorkspaceMode = "inherit" | "share" | "branch";

export type LegionDagNodeStatus =
  | "pending"
  | "dispatching"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "paused_upstream";

export type LegionDagUpstreamFailurePolicy = "block" | "continue";

export interface LegionDagAssignment {
  brief: string;
  executor?: string;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  cwd?: string;
  workspace?: LegionWorkspaceMode;
  timeoutMs?: number;
}

export interface LegionDagNodeInput extends LegionDagAssignment {
  id: string;
  memberName?: string;
  dependsOn?: string[];
  onUpstreamFailure?: LegionDagUpstreamFailurePolicy;
}

export interface LegionDispatchOwner {
  claimId: string;
  pid: number;
  pidStartedAt?: string;
  threadId?: number;
}

export interface LegionDagNode extends LegionDagNodeInput {
  memberName: string;
  dependsOn: string[];
  onUpstreamFailure: LegionDagUpstreamFailurePolicy;
  status: LegionDagNodeStatus;
  attempt: number;
  taskId?: string;
  dispatchedAt?: string;
  dispatchOwner?: LegionDispatchOwner;
  worktreeBaseCommit?: string;
  upstreamContext?: string;
  completedAt?: string;
  lastResultStatus?: StructuredTaskResult["status"];
  summary?: string;
  failureReason?: string;
  blockedBy?: string[];
  notifiedFailureKey?: string;
}

export interface LegionDagRecord {
  legionId: string;
  nodes: LegionDagNode[];
  updatedAt: string;
}

export interface WargameProfile {
  executor?: string;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
}

export interface WargameConfig {
  maxConcurrency: number;
  judge: boolean;
  judges?: WargameProfile[];
  timeoutMs?: number;
}

export interface WargameCandidateRecord extends WargameProfile {
  name: string;
  executor: string;
  sandbox: SandboxMode;
  worktreeBranch: string;
  status: "queued" | "dispatching" | TaskStatus | "promoted" | "dismissed";
  // A resume gets a new task ID, but the checkout belongs to the initial run.
  worktreeTaskId?: string;
  taskId?: string;
  dispatchOwner?: LegionDispatchOwner;
  promotionOwner?: LegionDispatchOwner;
  revision?: { parentTaskId: string; feedback: string; requestedAt: string };
  launchFailed?: boolean;
}

export interface WargameRecord {
  legionId: string;
  baseCommit: string;
  config: WargameConfig;
  candidates: WargameCandidateRecord[];
  updatedAt: string;
}

export interface WargameMatrixRow {
  candidate: string;
  task_id: string | null;
  status: WargameCandidateRecord["status"];
  launch_failed?: boolean;
  result: { status: StructuredTaskResult["status"] } | null;
  duration_ms: number | null;
  tokens_used: number | null;
  quota_hit: boolean;
  commands_run: { total: number; passed: number; failed: number };
  changed_files_count: number;
  files_changed: number | null;
  insertions: number | null;
  deletions: number | null;
  dirty_files: number | null;
  summary: string | null;
}

export interface WargameMatrix {
  legion_id: string;
  base_commit: string;
  rows: WargameMatrixRow[];
  verdict?: WargameVerdictSummary;
}

export interface WargameBlindOrder {
  label: string;
  candidate: string;
  snapshotHead: string;
  snapshotTree: string;
}

export interface WargameJudgeRunRecord {
  judge_executor: string;
  adapter: AdapterKind;
  model: string | null;
  same_family_judge: boolean;
  verification_executed: boolean;
  verification_note: string;
  blind_order: WargameBlindOrder[];
  winner: string | null;
  ranking: { candidate: string; score: number; strengths: string[]; risks: string[] }[];
  rationale: string;
  task_id: string;
}

export interface WargameVerdictSummary {
  verdict_id: string;
  legion_id: string;
  created_at: string;
  base_commit: string;
  snapshot_digest: string;
  panel_size: number;
  same_family_judge: boolean;
  verification_executed: boolean;
  winner: string | null;
  consensus: "unanimous" | "majority" | "split" | "single";
  stale_snapshot?: boolean;
}

export interface WargameVerdict extends WargameVerdictSummary {
  rankings: { candidate: string; score: number; votes: number }[];
  judges: WargameJudgeRunRecord[];
}

export type LegionTag = "done" | "checkpoint" | "stall" | "quota";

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
  worktreeBranch?: string;
  primaryChannel?: string;
  pendingHandoff?: string;
  forkedFrom?: string;
  dagNodeId?: string;
  handoffOwner?: LegionDispatchOwner;
  /** Identifies an add or wake even before the runner publishes its task ID. */
  reservationId?: string;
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

export type LegionMessageKind =
  | "brief"
  | "message"
  | "system"
  | "completion"
  | "stall"
  | "plan"
  | "takeover"
  | "model_switch";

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
  dagEventKey?: string;
  timestamp: string;
  kind?: LegionMessageKind;
}

export type LegionPlanStepStatus =
  | "pending"
  | "in_progress"
  | "done"
  | "blocked"
  | "skipped";

export interface LegionPlanStep {
  title: string;
  status: LegionPlanStepStatus;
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

export type LegionOutcome = "completed" | "partial" | "cancelled";

export interface LegionRecord {
  commander?: CommanderAttribution;
  legionId: string;
  kind?: "mission" | "wargame";
  title: string;
  goal?: string;
  cwd: string;
  status: "active" | "finished";
  outcome?: LegionOutcome;
  maxAutoWakeHops: number;
  autoMonitor?: boolean;
  monitorIntervalMs?: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  channels: LegionChannelRecord[];
}

export type LegionStallKind =
  | "silent_working"
  | "unanswered_mention"
  | "no_coordinator_activity"
  | "stuck_wait";

export interface LegionStallFinding {
  kind: LegionStallKind;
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
  waitingForHuman?: number;
  stopped: number;
  killed: number;
  messages: number;
  doneCount: number;
}

export interface LegionHumanIntervention {
  member: string;
  taskId: string;
  status: "waiting_for_human";
  tier: HumanInterventionTier;
  reasonCode: HumanTakeoverRecord["reasonCode"];
  reason?: string;
  remediation: { message: string; command?: string };
  editorUrl?: string;
  activeTakeover: boolean;
  cwd: string;
  worktreePath?: string;
  updatedAt: string;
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
  humanInterventions?: LegionHumanIntervention[];
  wargame?: {
    base_commit: string;
    max_concurrency: number;
    judge: boolean;
    matrix: WargameMatrix;
    verdict: WargameVerdict | null;
  };
}
