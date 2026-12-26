import type { AdapterKind, EffortLevel, SandboxMode } from "../types.js";

export type SwarmMemberRole = "coordinator" | "worker" | "monitor" | "narrator";

export type SwarmMemberStatus = "working" | "waiting" | "stopped" | "killed";

export type SwarmWorkspaceMode = "inherit" | "share" | "branch";

export type SwarmTag = "done" | "checkpoint" | "stall" | "quota";

export interface SwarmScreenshotRef {
  path: string;
  caption?: string;
}

export interface SwarmChannelRecord {
  name: string;
  description?: string;
  createdAt: string;
  archived?: boolean;
  members: string[];
}

export interface SwarmMember {
  name: string;
  role: SwarmMemberRole;
  status: SwarmMemberStatus;
  executor?: string;
  adapter?: AdapterKind;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  cwd: string;
  workspaceMode: SwarmWorkspaceMode;
  worktreePath?: string | null;
  forkedFrom?: string;
  currentTaskId?: string;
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

export type SwarmMessageKind =
  | "brief"
  | "message"
  | "system"
  | "completion"
  | "stall"
  | "plan"
  | "model_switch";

export interface SwarmBoardMessage {
  seq: number;
  swarmId: string;
  author: string;
  channel: string;
  text: string;
  mentions: string[];
  channelMentions: string[];
  citations: number[];
  tags: SwarmTag[];
  screenshots: SwarmScreenshotRef[];
  taskId?: string;
  timestamp: string;
  kind?: SwarmMessageKind;
}

export type SwarmPlanStepStatus =
  | "pending"
  | "in_progress"
  | "done"
  | "blocked"
  | "skipped";

export interface SwarmPlanStep {
  title: string;
  status: SwarmPlanStepStatus;
  owner?: string;
}

export interface SwarmPlan {
  goal: string;
  updatedAt: string;
  steps: SwarmPlanStep[];
}

export interface SwarmViewGroup {
  id: string;
  label: string;
  members: string[];
  status: "pending" | "active" | "done" | "blocked";
}

export interface SwarmView {
  title?: string;
  goal?: string;
  summary?: string;
  groups: SwarmViewGroup[];
  updatedAt: string;
}

export interface SwarmRecord {
  swarmId: string;
  title: string;
  goal?: string;
  cwd: string;
  status: "active" | "finished";
  maxAutoWakeHops: number;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  channels: SwarmChannelRecord[];
}

export type SwarmStallKind =
  | "silent_working"
  | "unanswered_mention"
  | "no_coordinator_activity"
  | "stuck_wait";

export interface SwarmStallFinding {
  kind: SwarmStallKind;
  member?: string;
  seq?: number;
  ageMs: number;
  message: string;
  recommendedAction: string;
}

export interface SwarmOverviewCounts {
  total: number;
  working: number;
  waiting: number;
  stopped: number;
  killed: number;
  messages: number;
  doneCount: number;
}

export interface SwarmOverview {
  swarm: SwarmRecord;
  plan: SwarmPlan | null;
  view: SwarmView | null;
  members: SwarmMember[];
  counts: SwarmOverviewCounts;
  progressPct: number;
  recentScreenshots: SwarmScreenshotRef[];
  stalls: SwarmStallFinding[];
  latestMessages: SwarmBoardMessage[];
}
