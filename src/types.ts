import type { ChildProcess, SpawnOptions } from "node:child_process";

export type AdapterKind = "codex" | "claude" | "antigravity";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface ExecutorProfileConfig {
  adapter: AdapterKind;
  enabled: boolean;
  command: string;
  model?: string;
  effort?: EffortLevel;
  role?: string;
  tags?: string[];
  sandbox?: SandboxMode;
  useOutputSchema?: boolean;
  skipGitRepoCheck?: boolean;
  extraArgs?: string[];
  env?: Record<string, string>;
  description?: string;
}

export interface RoutingRule {
  id: string;
  when: string;
  executor: string;
  model?: string;
  effort?: EffortLevel;
  worktree?: boolean;
  notes?: string;
}

export interface RoutingPolicyConfig {
  allowSelfDelegation: boolean;
  strategy?: string;
  rules: RoutingRule[];
}

export interface MarshaiConfig {
  version: 1;
  defaultExecutor: string;
  defaultWaitMs: number;
  defaultTimeoutMs: number;
  executors: Record<string, ExecutorProfileConfig>;
  policy?: RoutingPolicyConfig;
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

export type TaskKind = "run" | "resume" | "review";

export type TaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface SessionOwner {
  command: string;
  env: Record<string, string>;
}

export interface GateWeakeningReport {
  detected: boolean;
  human_approval_required: boolean;
  violations: string[];
}

export interface ReviewGateDecision {
  required: boolean;
  human_approval_required: boolean;
  disabled?: boolean;
  policy_source?: string;
  base_commit?: string;
  head_commit?: string;
  has_uncommitted_changes?: boolean;
  reasons: string[];
  recommended_action?: string;
}

export interface TaskRecord {
  taskId: string;
  kind: TaskKind;
  executor: string;
  adapter: AdapterKind;
  model?: string;
  effort?: EffortLevel;
  cwd: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  sessionId?: string;
  sessionOwner?: SessionOwner;
  parentTaskId?: string;
  worktree?: boolean;
  worktreePath?: string | null;
  worktreePathVerified?: boolean;
  logPath: string;
  outputPath: string;
  result?: StructuredTaskResult;
  rawLastMessage?: string;
  error?: string;
  tokensUsed?: number;
  reviewGate?: ReviewGateDecision;
  gateWeakening?: GateWeakeningReport;
}

export interface TaskPaths {
  taskDir: string;
  metaPath: string;
  logPath: string;
  outputPath: string;
  schemaPath?: string;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
}

export interface RunRequest {
  cwd: string;
  prompt: string;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  worktree?: boolean;
  ephemeral?: boolean;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
}

export interface ResumeRequest {
  cwd: string;
  sessionId: string;
  prompt: string;
  model?: string;
  effort?: EffortLevel;
  worktree?: boolean;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
}

export interface ReviewRequest {
  cwd: string;
  base?: string;
  commit?: string;
  uncommitted?: boolean;
  title?: string;
  instructions?: string;
  model?: string;
  effort?: EffortLevel;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
}

export type AdapterHealthStatus = "ready" | "needs_auth" | "unavailable";

export interface AdapterHealth {
  status: AdapterHealthStatus;
  available: boolean;
  version?: string;
  message?: string;
}

export interface ParsedStdoutEvent {
  sessionId?: string;
  tokensUsed?: number;
  worktreePath?: string;
}

export interface ParsedFinalOutput {
  sessionId?: string;
  tokensUsed?: number;
  worktreePath?: string;
  result?: StructuredTaskResult;
  rawLastMessage?: string;
  error?: string;
}

export interface ExecutorAdapter {
  kind: AdapterKind;
  supported: boolean;
  healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth>;
  buildRunSpec(
    req: RunRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec;
  buildResumeSpec(
    req: ResumeRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec;
  buildReviewSpec(
    req: ReviewRequest,
    profile: ExecutorProfileConfig,
    paths: TaskPaths
  ): SpawnSpec;
  parseStdoutLine?(line: string): ParsedStdoutEvent;
  parseStderrLine?(line: string): ParsedStdoutEvent;
  parseFinalOutput?(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
  }): ParsedFinalOutput;
  /**
   * Resolves the execution worktree for a session:
   * - `string`: isolated worktree path distinct from caller checkout
   * - `null`: session metadata confirms execution ran in caller checkout
   * - `undefined`: no session metadata available
   */
  resolveWorktreePath?(input: {
    cwd: string;
    sessionId?: string;
    profile: ExecutorProfileConfig;
  }): string | null | undefined;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;
