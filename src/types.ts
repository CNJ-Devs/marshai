import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { AttachMcpServerSpec } from "exogent/contracts";
import type { SessionBinding } from "exogent/session";
import type { CommanderAttribution } from "./commanders.js";
import type { HostFeatureFlags } from "./hosts/types.js";

export type AdapterKind =
  | "codex"
  | "claude"
  | "antigravity"
  | "opencode"
  | "cursor"
  | "custom"
  | "acp";

export type CustomOutputFormat = "text" | "json-envelope" | "jsonl";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type EffortLevel =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export interface ExecutorProfileConfig {
  adapter: AdapterKind;
  executionMode?: "oneshot" | "session";
  trustProfile?: "host-workspace" | "isolated-app";
  profileDir?: string;
  envAllowlist?: string[];
  mcpServers?: AttachMcpServerSpec[];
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
  /** Complete argv for an ACP command configured by the operator to enforce read-only access. */
  acpReadOnlyArgs?: string[];
  runArgs?: string[];
  resumeArgs?: string[];
  reviewArgs?: string[];
  healthcheckArgs?: string[];
  stdinPrompt?: boolean;
  outputFormat?: CustomOutputFormat;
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
  strategy?: string;
  executors: Record<string, ExecutorProfileConfig>;
  policy?: RoutingPolicyConfig;
  hostFeatures?: HostFeatureFlags;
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
  accountScope?: string;
  executionMode?: "session";
  binding?: SessionBinding;
  command: string;
  env: Record<string, string>;
}

export interface GitSnapshot {
  base_commit?: string;
  head_commit?: string;
  has_uncommitted_changes?: boolean;
}

export interface TaskRecord {
  commander?: CommanderAttribution;
  legionId?: string;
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
  worktreeSetup?: { status: "untrusted" | "completed"; warning?: string };
  gitSnapshot?: GitSnapshot;
  logPath: string;
  outputPath: string;
  result?: StructuredTaskResult;
  rawLastMessage?: string;
  error?: string;
  tokensUsed?: number;
  sandbox?: SandboxMode;
  useOutputSchema?: boolean;
  promptPreview?: string;
  pid?: number;
  pidStartedAt?: string;
  ownerPid?: number;
  ownerPidStartedAt?: string;
  /** The owner is a per-task supervisor and the executor leads its own process group. */
  detached?: boolean;
  recoverable?: boolean;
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
  sandbox?: SandboxMode;
  worktree?: boolean;
  skipGitRepoCheck?: boolean;
  useOutputSchema?: boolean;
}

export interface SteerRequest {
  taskId: string;
  instruction: string;
  cwd: string;
  sessionId?: string;
  pid?: number;
}

export interface SteerNativeResult {
  steered: boolean;
  message?: string;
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
  quotaSummary?: string;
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
  steerNative?(req: SteerRequest, profile: ExecutorProfileConfig): Promise<SteerNativeResult>;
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
    logPath?: string;
    stdoutTruncated?: boolean;
    stdoutTail?: string;
    outputFormat?: CustomOutputFormat;
    profile?: ExecutorProfileConfig;
  }): ParsedFinalOutput;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;
