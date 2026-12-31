import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { accountScope, isolationKind } from "../isolation.js";
import {
  discoverModelsForProfiles,
  getAdapter,
  type DiscoveredModelsEntry,
  type ListModelsFn,
} from "../adapters/index.js";
import type { CommanderAttribution } from "../commanders.js";
import { getConfigPath, getMarshaiHome, loadConfig, resolveExecutorProfile } from "../config.js";
import type { WargameDispatchContext } from "../detached.js";
import { captureCurrentProcessIdentity, captureProcessStartTime, inspectRecordedProcess } from "../liveness.js";
import {
  assertDelegationAllowed,
  MARSHAI_LEGION_ID_ENV,
  MARSHAI_MEMBER_NAME_ENV,
  type LegionRunContext,
  type MarshaiSessionContext,
  type TaskRunner,
} from "../runner.js";
import { createTaskId, listTasks, loadTask } from "../store.js";
import {
  classifyHumanIntervention, getHumanTakeover, resumeHumanTakeover, startHumanTakeover,
  type HumanInterventionTier, type HumanTakeoverRecord,
} from "../takeover.js";
import { scheduleInterval } from "../timers.js";
import type { AdapterHealth, EffortLevel, ExecutorProfileConfig, SandboxMode, TaskRecord } from "../types.js";
import { assertSafeTaskId } from "../ui/safe-fs.js";
import {
  assertSafeWorktreesRoot, cleanManagedWorktrees, removeManagedWorktreeSafe, resolveRepoRoot,
  stripGitLocationEnv, worktreeGit,
} from "../worktree.js";
import { activeWorktreeLease, WorktreeLeaseConflictError } from "../worktree-lease.js";
import { previewWorktreeMerge, promoteWorktree, type PromoteWorktreeOptions } from "../worktree-promote.js";
import {
  DagAssignmentSchema,
  dagTaskOutcome,
  dagUpstreamContext,
  evaluateUpstream,
  newDagNode,
  validateDag,
} from "./dag.js";
import {
  buildBlindJudgePrompt, freezeCandidateSnapshots, parseJudgeVerdict, selectBlindJudges,
  shuffleBlindEntries, synthesizeVerdict, type JudgeOptions,
} from "./judge.js";
import {
  assertNoMainChannelMention,
  parseBoardMessage,
  resolveMentionRecipients,
  validateChannelName,
  validateMemberName,
} from "./mentions.js";
import {
  activeMemberTakeovers, blockedByHuman, checkoutLease, completionIntervention,
  ownsMemberTask, persistPromptTakeover, withSettledMemberPrompts,
} from "./intervention.js";
import { readBoardStats, readLegionOverview } from "./overview.js";
import type { LegionStallThresholds } from "./monitor.js";
import {
  appendBoardMessage,
  assertSafeLegionDir,
  createLegionId,
  LegionOutcomeSchema,
  listLegions as listStoredLegions,
  loadDag,
  loadJudgeGenerations,
  loadMembers,
  loadPlan,
  loadLegion,
  loadView,
  loadWargame,
  loadWargameVerdict,
  matchesBoardMessage,
  readBoardMessages,
  saveDag,
  saveJudgeGenerations,
  saveMembers,
  savePlan,
  saveLegion,
  saveView,
  saveWargame,
  saveWargameVerdict,
  withLegionFileLock,
  withLegionFileLockSync,
} from "./store.js";
import { quotaHit } from "./quota.js";
import {
  assertCandidateMentions, buildMatrix, candidateWorktree, isActiveCandidate, newCandidates,
  readyCandidates, reconcileVerdictStaleness, verdictSummary, visibleWargameMessages,
  WargameConfigSchema, WargameProfileSchema,
} from "./wargame.js";
import type {
  LegionBoardMessage,
  LegionChannelRecord,
  LegionDispatchOwner,
  LegionDagAssignment,
  LegionDagNode,
  LegionDagNodeInput,
  LegionDagRecord,
  LegionMember,
  LegionMemberRole,
  LegionOutcome,
  LegionOverview,
  LegionPlan,
  LegionPlanStep,
  LegionRecord,
  LegionStallFinding,
  LegionTag,
  LegionView,
  LegionWorkspaceMode,
  WargameCandidateRecord,
  WargameConfig,
  WargameMatrix,
  WargameProfile,
  WargameRecord,
  WargameVerdict,
} from "./types.js";

export interface LegionBoardEvent {
  legion: LegionRecord;
  message: LegionBoardMessage;
  recipients: string[];
}

export interface LegionEngineOptions {
  getCommander?: () => CommanderAttribution;
  marshaiHome?: string;
  configPath?: string;
  runner: TaskRunner;
  listModelsFn?: ListModelsFn;
  defaultMaxAutoWakeHops?: number;
  onBoardEvent?: (event: LegionBoardEvent) => void;
}

interface CreateLegionParams {
  title: string;
  goal?: string;
  cwd: string;
  maxAutoWakeHops?: number;
  autoMonitor?: boolean;
  monitorIntervalMs?: number;
}

interface WargameLaunch {
  candidate: WargameCandidateRecord;
  claimId: string;
}

interface CandidateTarget {
  legionId: string;
  candidate: string;
  expected?: WargameCandidateRecord;
}

// The runner persists the first prompt line with the task before it starts the executor.
function revisionMarker(claimId: string): string {
  return `[MarshAI Wargame: revision=${claimId},`;
}

interface DagDispatch {
  legion: LegionRecord;
  member: LegionMember;
  node: LegionDagNode;
  taskId: string;
  claimId: string;
  reservedInBatch: boolean;
  previousMember?: LegionMember;
}

// The checkout became unavailable after reservation, before any executor started.
class DeferredDagDispatch extends Error {}

// The Mission finished after reservation, before any executor started.
class FinishedDagDispatch extends Error {
  constructor(
    readonly reservedInBatch: boolean,
    readonly previousMember?: LegionMember
  ) {
    super("Mission finished before DAG dispatch.");
  }
}

type DispatchObservation =
  | { claimId: string; outcome: TaskRecord | Error }
  | { claimId?: undefined; outcome: TaskRecord };

// A launcher can outlive a failed attempt to publish its result. In the owning
// process, track actual in-flight calls across engine instances as well as PID.
const activeLaunches = new Set<string>();

function hasLiveLauncher(node: { dispatchOwner?: LegionDispatchOwner }): boolean {
  const owner = node.dispatchOwner;
  if (!owner) return false;
  if (owner.pid === process.pid && owner.threadId === threadId) return activeLaunches.has(owner.claimId);
  return inspectRecordedProcess(owner).status !== "dead";
}

function handoffInProgress(member: LegionMember | undefined): boolean {
  return !!member?.handoffOwner && hasLiveLauncher({ dispatchOwner: member.handoffOwner });
}

function promotionInProgress(item: WargameCandidateRecord | undefined): boolean {
  return !!item?.promotionOwner && hasLiveLauncher({ dispatchOwner: item.promotionOwner });
}

function observeWorkerLaunch(members: LegionMember[], name: string, reservationId: string, taskId: string) {
  const index = members.findIndex(m => m.name === name);
  const member = members[index];
  if (!member || member.status === "killed") return;
  // A detached task can finish and be woken again before its launcher returns.
  // History confirms success, but only the current reservation can link a new task.
  if (member.taskIds.includes(taskId)) return { member, linked: true as const, index };
  if (member.reservationId === reservationId) return { member, linked: false as const, index };
}

export interface AddWorkerParams {
  legionId: string;
  name: string;
  role?: LegionMemberRole;
  brief: string;
  silentThresholdMs?: number;
  statusNote?: string;
  executor?: string;
  model?: string;
  effort?: EffortLevel;
  sandbox?: SandboxMode;
  cwd?: string;
  workspace?: LegionWorkspaceMode;
  fork?: string;
  n?: number;
  tasks?: string[];
  channels?: string[];
  waitMs?: number;
  timeoutMs?: number;
}

// Both deferred Mission handoffs and queued Wargame launches must retain the selected account grants.
type ScopedAssignment = { expectedProfileScope?: string };

type WorkerLaunchOutcome =
  | { name: string; status: "launched" | "killed"; taskId: string }
  | { name: string; status: "failed"; error: string };

export interface PostMessageParams {
  legionId: string;
  author: string;
  text: string;
  channel?: string;
  wake?: boolean;
  kind?: LegionBoardMessage["kind"];
  taskId?: string;
}

export interface ManageChannelParams {
  legionId: string;
  action: "create" | "list" | "subscribe" | "unsubscribe" | "archive";
  name?: string;
  description?: string;
  member?: string;
}

type WorktreeDirtiness =
  | { state: "missing" }
  | { state: "clean" }
  | { state: "dirty" }
  | { state: "unknown"; reason: string };

function formatGitSpawnFailure(
  label: string,
  res: { error?: Error; status: number | null; signal: NodeJS.Signals | null; stderr: string }
): string {
  const err = res.error as NodeJS.ErrnoException | undefined;
  if (err?.code === "ETIMEDOUT") return `${label} timed out`;
  if (err?.code === "ENOBUFS") return `${label} output exceeded buffer limit`;
  const stderr = res.stderr.trim();
  if (stderr) return stderr;
  if (err?.message) return err.message;
  if (res.signal) return `${label} terminated by signal ${res.signal}`;
  return `${label} exited with status ${res.status ?? "unknown"}`;
}

function inspectWorktreeDirtiness(worktreePath: string | null | undefined): WorktreeDirtiness {
  if (!worktreePath) return { state: "missing" };
  try {
    const stat = fs.lstatSync(worktreePath, { throwIfNoEntry: false });
    if (!stat) return { state: "missing" };
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { state: "unknown", reason: "managed worktree path is a symlink or non-directory" };
    }
    const dotGit = fs.lstatSync(path.join(worktreePath, ".git"), { throwIfNoEntry: false });
    if (!dotGit || dotGit.isSymbolicLink() || (!dotGit.isFile() && !dotGit.isDirectory())) {
      return { state: "unknown", reason: "managed worktree is missing valid .git metadata" };
    }
    const canonicalWorktree = fs.realpathSync.native(worktreePath);
    const gitEnv: NodeJS.ProcessEnv = {
      ...stripGitLocationEnv(process.env),
      GIT_CEILING_DIRECTORIES: path.dirname(canonicalWorktree),
    };
    const topRes = spawnSync("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], {
      cwd: canonicalWorktree,
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
    if (topRes.error || topRes.status !== 0 || topRes.signal) {
      return { state: "unknown", reason: formatGitSpawnFailure("git rev-parse", topRes) };
    }
    const topLevel = topRes.stdout.replace(/\r?\n$/, "");
    if (!topLevel || fs.realpathSync.native(topLevel) !== canonicalWorktree) {
      return {
        state: "unknown",
        reason: "managed worktree does not resolve to its own Git top-level",
      };
    }
    const statusRes = spawnSync(
      "git",
      ["--no-optional-locks", "status", "--porcelain=v1", "-uall", "--ignore-submodules=none"],
      {
        cwd: canonicalWorktree,
        env: gitEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5000,
      }
    );
    if (statusRes.error || statusRes.status !== 0 || statusRes.signal) {
      return { state: "unknown", reason: formatGitSpawnFailure("git status", statusRes) };
    }
    const stderr = statusRes.stderr.trim();
    if (stderr.length > 0) {
      return { state: "unknown", reason: `git status emitted warnings: ${stderr}` };
    }
    return statusRes.stdout.length > 0 ? { state: "dirty" } : { state: "clean" };
  } catch (err) {
    return {
      state: "unknown",
      reason: (err instanceof Error ? err.message : String(err)) || "git status failed",
    };
  }
}

export interface BoardWaitProgressEvent {
  legionId: string;
  progress: number;
  elapsedMs: number;
  message: string;
}

export interface WaitLegionBoardOptions {
  legionId: string;
  viewer?: string;
  sinceSeq?: number;
  channel?: string;
  mentionsOnly?: boolean;
  mentionTarget?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  progressIntervalMs?: number;
  marshaiHome?: string;
  signal?: AbortSignal;
  onProgress?: (event: BoardWaitProgressEvent) => void;
}

export interface WaitLegionBoardResult {
  messages: LegionBoardMessage[];
  latestSeq: number;
  timedOut: boolean;
}

function boardViewer(legion: LegionRecord, viewer?: string): string | undefined {
  if (legion.kind !== "wargame") return undefined;
  return viewer ?? (process.env[MARSHAI_LEGION_ID_ENV] === legion.legionId
    ? process.env[MARSHAI_MEMBER_NAME_ENV] : undefined);
}

function readVisibleBoard(legionId: string, home: string, viewer?: string) {
  const messages = visibleWargameMessages(readBoardMessages(legionId, undefined, home), viewer);
  // A second read could advance the cursor past a post that was never evaluated.
  return { messages, latestSeq: messages.at(-1)?.seq ?? 0 };
}

/**
 * Event-driven board wait (`fs.watch` on the legion directory + low-frequency safety fallback)
 * with optional progress heartbeats. Usable both from MCP `marshai_board(action="wait")`
 * and the zero-token `marshai legion wait` CLI.
 */
export async function waitForLegionBoard(
  params: WaitLegionBoardOptions
): Promise<WaitLegionBoardResult> {
  const home = params.marshaiHome ?? getMarshaiHome();
  const legion = loadLegion(params.legionId, home);
  if (!legion) {
    throw new Error(`Legion "${params.legionId}" not found.`);
  }
  const paths = assertSafeLegionDir(params.legionId, home);
  const viewer = boardViewer(legion, params.viewer);
  const snapshot = () => readVisibleBoard(params.legionId, home, viewer);
  const initial = snapshot();
  const baseline = params.sinceSeq ?? initial.latestSeq;
  const timeoutMs =
    params.timeoutMs === undefined
      ? 60_000
      : params.timeoutMs === 0
        ? 0
        : Math.max(0, Math.min(params.timeoutMs, 24 * 3_600_000));
  const fallbackPollMs = Math.max(50, Math.min(params.pollIntervalMs ?? 1500, 10_000));
  const progressMs = Math.max(50, params.progressIntervalMs ?? 15_000);
  const startedAt = Date.now();
  const deadline = timeoutMs === 0 ? Number.POSITIVE_INFINITY : startedAt + timeoutMs;

  const normalizedTarget = params.mentionTarget?.trim().replace(/^@/, "").toLowerCase();
  const filter = { sinceSeq: baseline, channel: params.channel };
  const check = (board: ReturnType<typeof snapshot>): WaitLegionBoardResult => {
    let messages = board.messages.filter(message => matchesBoardMessage(message, filter));
    if (normalizedTarget && messages.length) {
      const latestLegion = loadLegion(params.legionId, home) ?? legion;
      const members = loadMembers(params.legionId, home);
      messages = messages.filter(message =>
        resolveMentionRecipients(message, members, latestLegion.channels, message.author).includes(normalizedTarget)
      );
    } else if (params.mentionsOnly) {
      messages = messages.filter(
        (m) => m.mentions.length > 0 || m.channelMentions.length > 0
      );
    }
    return {
      messages,
      latestSeq: messages.at(-1)?.seq ?? board.latestSeq,
      timedOut: messages.length === 0,
    };
  };

  let checked = check(initial);
  if (!checked.timedOut || params.signal?.aborted || Date.now() >= deadline) return checked;

  return new Promise<WaitLegionBoardResult>((resolve, reject) => {
    let settled = false;
    let watcher: fs.FSWatcher | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    let deadlineTimer: NodeJS.Timeout | null = null;
    let progressTimer: NodeJS.Timeout | null = null;
    let progressCount = 0;

    const onAbort = () => finish(checked);

    const cleanup = () => {
      if (params.signal) {
        params.signal.removeEventListener("abort", onAbort);
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore watcher close errors.
        }
        watcher = null;
      }
      if (pollTimer) clearInterval(pollTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (progressTimer) clearInterval(progressTimer);
      pollTimer = null;
      deadlineTimer = null;
      progressTimer = null;
    };

    const finish = (result: WaitLegionBoardResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const evaluate = () => {
      if (settled) return;
      try {
        checked = check(snapshot());
        if (!checked.timedOut || Date.now() >= deadline) finish(checked);
      } catch (err) {
        fail(err);
      }
    };

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
        return;
      }
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      watcher = fs.watch(paths.legionDir, (_event, filename) => {
        if (!filename || filename === "board.jsonl") {
          evaluate();
        }
      });
      watcher.on("error", () => {
        // Fallback timer still drives wakeups cleanly.
      });
    } catch {
      // Directory watcher unavailable on this platform; fallback timer handles wakeups.
    }

    pollTimer = setInterval(evaluate, fallbackPollMs);

    if (Number.isFinite(deadline)) {
      const remaining = Math.max(0, deadline - Date.now());
      deadlineTimer = setTimeout(evaluate, remaining);
    }

    if (params.onProgress) {
      const emitProgress = () => {
        if (settled) return;
        progressCount += 1;
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        const elapsedSec = Math.round(elapsedMs / 1000);
        params.onProgress?.({
          legionId: params.legionId,
          progress: progressCount,
          elapsedMs,
          message: `Waiting for board updates on legion ${params.legionId} (since #${baseline}, ${elapsedSec}s elapsed)`,
        });
      };
      emitProgress();
      progressTimer = setInterval(emitProgress, progressMs);
      progressTimer.unref();
    }
  });
}

const MAX_INLINE_OUTCOME_CHARS = 1500;

function taskOutcomeStatus(task: TaskRecord) {
  return task.status === "completed" && task.result ? task.result.status : task.status;
}

function formatOutcomeText(tag: LegionTag, text: string): string {
  // Board readers also recognize tags quoted inside a worker's report.
  return `[${tag}] ${tag === "done" ? text : text.replace(/\[done\]/gi, "(done)")}`;
}

function formatTaskOutcomeSnippet(task: TaskRecord): string {
  const status = taskOutcomeStatus(task);
  const tag = taskOutcomeTag(task);

  const structuredSummary = task.result?.summary?.trim();
  const errorText = task.error?.trim();
  const rawFull = task.rawLastMessage?.trim();

  let body: string;
  let truncated = false;
  if (structuredSummary) {
    body = structuredSummary;
  } else if (errorText) {
    body = errorText;
  } else if (rawFull) {
    if (rawFull.length > MAX_INLINE_OUTCOME_CHARS) {
      body = `${rawFull.slice(0, MAX_INLINE_OUTCOME_CHARS)}…`;
      truncated = true;
    } else {
      body = rawFull;
    }
  } else {
    body = `Task finished with status=${status}.`;
  }

  const lines = [formatOutcomeText(tag, `Task \`${task.taskId}\` (${status}): ${body}`)];
  if ((truncated || (!structuredSummary && rawFull && rawFull.length > 600)) && task.outputPath) {
    lines.push(`Full output: ${task.outputPath}`);
  }
  return lines.join("\n");
}

function taskOutcomeTag(task: TaskRecord): LegionTag {
  const status = taskOutcomeStatus(task);
  if (status === "completed") return "done";
  if (status === "timed_out") return "stall";
  if (status === "failed" && quotaHit(task)) return "quota";
  return "checkpoint";
}

function buildBranchNameForMember(memberName: string): string {
  const safe = memberName.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48) || "worker";
  return `marshai/${safe}-${crypto.randomBytes(2).toString("hex")}`;
}

export class LegionEngine {
  private readonly getCommander?: () => CommanderAttribution;
  private readonly marshaiHomeOverride?: string;
  private readonly configPathOverride?: string;
  private readonly runner: TaskRunner;
  private readonly listModelsFn?: ListModelsFn;
  private readonly defaultMaxAutoWakeHops: number;
  private readonly watchers = new Set<Promise<void>>();
  private readonly legionLocks = new Map<string, Promise<void>>();
  private readonly stallMonitors = new Map<string, () => void>();
  private readonly boardEventListeners = new Set<(event: LegionBoardEvent) => void>();

  constructor(options: LegionEngineOptions) {
    this.marshaiHomeOverride = options.marshaiHome;
    this.configPathOverride = options.configPath;
    this.runner = options.runner;
    this.listModelsFn = options.listModelsFn;
    this.getCommander = options.getCommander;
    this.defaultMaxAutoWakeHops = options.defaultMaxAutoWakeHops ?? 4;
    if (options.onBoardEvent) {
      this.boardEventListeners.add(options.onBoardEvent);
    }
  }

  /** Subscribes to best-effort board message events for host notifications/channels. */
  addBoardEventListener(listener: (event: LegionBoardEvent) => void): () => void {
    this.boardEventListeners.add(listener);
    return () => {
      this.boardEventListeners.delete(listener);
    };
  }

  private emitBoardEvent(event: LegionBoardEvent): void {
    if (this.boardEventListeners.size === 0) return;
    const snapshot = structuredClone(event);
    for (const listener of this.boardEventListeners) {
      try {
        listener(snapshot);
      } catch {
        // Board event listeners are best-effort and must never disrupt message posting.
      }
    }
  }

  /** Serializes read-modify-write state mutations per legion (both in-process and cross-process via lockfile). */
  private async withLegionLock<T>(
    legionId: string,
    fn: () => Promise<T> | T
  ): Promise<T> {
    const previous = this.legionLocks.get(legionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.legionLocks.set(legionId, chained);
    await previous;
    try {
      return await withLegionFileLock(legionId, fn, this.getHome());
    } finally {
      release();
      if (this.legionLocks.get(legionId) === chained) {
        this.legionLocks.delete(legionId);
      }
    }
  }

  /** Returns the current session role/depth context from the backing TaskRunner. */
  getSessionContext(): MarshaiSessionContext {
    return this.runner.getSessionContext();
  }

  /** Ensures only Commander-level sessions can spawn or mutate legion topology. */
  assertCommanderAllowed(): void {
    const ctx = this.runner.getSessionContext();
    if (ctx.depth >= ctx.maxDepth) {
      assertDelegationAllowed({
        MARSHAI_ROLE: ctx.role,
        MARSHAI_DEPTH: String(ctx.depth),
        MARSHAI_MAX_DEPTH: String(ctx.maxDepth),
        ...(ctx.taskId ? { MARSHAI_TASK_ID: ctx.taskId } : {}),
      });
    }
  }

  /** Stops all active background stall monitors (useful for clean shutdown/tests). */
  dispose(): void {
    for (const stop of this.stallMonitors.values()) {
      stop();
    }
    this.stallMonitors.clear();
  }

  private getHome(): string {
    return (
      this.marshaiHomeOverride ??
      (this.configPathOverride ? path.dirname(this.configPathOverride) : getMarshaiHome())
    );
  }

  private getConfigPath(): string {
    return (
      this.configPathOverride ??
      (this.marshaiHomeOverride
        ? path.join(this.marshaiHomeOverride, "config.json")
        : getConfigPath())
    );
  }

  private requireLegion(legionId: string): LegionRecord {
    const legion = loadLegion(legionId, this.getHome());
    if (!legion) {
      throw new Error(`Legion "${legionId}" not found.`);
    }
    return legion;
  }

  requireMission(legionId: string): LegionRecord {
    const legion = this.requireLegion(legionId);
    if (legion.kind === "wargame") throw new Error("Use marshai_wargame to manage a Wargame.");
    return legion;
  }

  private touchLegion(legion: LegionRecord): LegionRecord {
    const next: LegionRecord = {
      ...legion,
      updatedAt: new Date().toISOString(),
    };
    saveLegion(next, this.getHome());
    return next;
  }

  createLegion(params: CreateLegionParams) {
    return this.initializeLegion(params);
  }

  private initializeLegion(
    params: CreateLegionParams, game?: Pick<WargameRecord, "baseCommit" | "config" | "candidates">
  ): { legion: LegionRecord; members: LegionMember[] } {
    const home = this.getHome();
    const resolvedCwd = path.resolve(params.cwd);
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      throw new Error(`Legion cwd is not an existing directory: ${resolvedCwd}`);
    }
    const now = new Date().toISOString();
    const legionId = createLegionId();
    const legion: LegionRecord = {
      legionId,
      ...(this.getCommander && { commander: this.getCommander() }),
      ...(game ? { kind: "wargame" as const } : {}),
      title: params.title.trim() || "Untitled Legion",
      ...(params.goal?.trim() ? { goal: params.goal.trim() } : {}),
      cwd: resolvedCwd,
      status: "active",
      maxAutoWakeHops: Math.max(0, params.maxAutoWakeHops ?? this.defaultMaxAutoWakeHops),
      ...(params.autoMonitor ? { autoMonitor: true } : {}),
      ...(params.monitorIntervalMs !== undefined
        ? { monitorIntervalMs: Math.max(1000, params.monitorIntervalMs) }
        : {}),
      createdAt: now,
      updatedAt: now,
      channels: [
        {
          name: "main",
          description: "Default legion coordination board",
          createdAt: now,
          members: ["coordinator"],
        },
      ],
    };
    const coordinator: LegionMember = {
      name: "coordinator",
      role: "coordinator",
      status: "waiting",
      cwd: resolvedCwd,
      workspaceMode: "inherit",
      taskIds: [],
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      autoWakeHops: 0,
    };
    const members = [coordinator];
    if (game) {
      saveWargame(legionId, { ...game, legionId, updatedAt: now }, home);
      for (const candidate of game.candidates) {
        const { name, worktreeBranch, executor, model, effort, sandbox } = candidate;
        legion.channels[0].members.push(name);
        members.push({
          name, role: "candidate", status: "stopped", executor, model, effort, sandbox,
          cwd: resolvedCwd, workspaceMode: "branch", worktreeBranch, primaryChannel: "main",
          taskIds: [], createdAt: now, updatedAt: now,
        });
      }
    }
    saveMembers(legionId, members, home);
    if (legion.goal) {
      savePlan(
        legionId,
        { goal: legion.goal, updatedAt: now, steps: [] },
        home
      );
    }
    saveLegion(legion, home);
    if (params.autoMonitor) {
      this.startStallMonitor(legionId, {
        intervalMs: params.monitorIntervalMs,
      });
    }
    return { legion, members };
  }

  listLegions(limit = 50, kind?: LegionRecord["kind"]): LegionRecord[] {
    return listStoredLegions(limit, this.getHome(), kind);
  }

  getStatus(legionId: string, thresholds?: LegionStallThresholds): {
    legion: LegionRecord;
    members: LegionMember[];
    plan: LegionPlan | null;
    view: LegionView | null;
    counts: LegionOverview["counts"];
    stalls: LegionStallFinding[];
  } {
    const home = this.getHome();
    const legion = this.requireLegion(legionId);
    const plan = loadPlan(legionId, home);
    const view = loadView(legionId, home);
    const { members, counts, stalls } = readBoardStats(legion, home, loadMembers(legionId, home), thresholds);
    return { legion, members, plan, view, counts, stalls };
  }

  setTitle(legionId: string, title: string, goal?: string): LegionRecord {
    const home = this.getHome();
    return withLegionFileLockSync(
      legionId,
      () => {
        const legion = this.requireLegion(legionId);
        if (legion.kind === "wargame" && goal !== undefined && goal.trim() !== legion.goal) {
          throw new Error("The shared Wargame goal is fixed at creation.");
        }
        const now = new Date().toISOString();
        const nextGoal = goal !== undefined ? goal.trim() || undefined : legion.goal;
        const next: LegionRecord = {
          ...legion,
          title: title.trim() || legion.title,
          ...(goal !== undefined ? { goal: nextGoal } : {}),
          updatedAt: now,
        };
        saveLegion(next, home);
        if (goal !== undefined) {
          const existingPlan = loadPlan(legionId, home);
          const syncedGoal = nextGoal ?? next.title;
          if (existingPlan && existingPlan.goal !== syncedGoal) {
            savePlan(legionId, { ...existingPlan, goal: syncedGoal, updatedAt: now }, home);
          }
        }
        return next;
      },
      home
    );
  }

  async listModels(options?: {
    checkHealth?: boolean;
    includeModels?: boolean;
    listModelsFn?: ListModelsFn;
  }): Promise<{
    default_executor: string;
    default_timeout_ms: number;
    executors: Array<{
      name: string;
      adapter: string;
      enabled: boolean;
      command: string;
      model?: string;
      effort?: EffortLevel;
      sandbox?: SandboxMode;
      role?: string;
      tags?: string[];
      description?: string;
      health?: AdapterHealth;
      models_key?: string;
    }>;
    discovered_models?: Record<string, DiscoveredModelsEntry>;
  }> {
    const cfg = loadConfig(this.getConfigPath(), this.getHome());
    const [entries, modelDiscovery] = await Promise.all([
      Promise.all(
        Object.entries(cfg.executors).map(async ([name, profile]) => {
          const health = options?.checkHealth
            ? await getAdapter(profile.adapter).healthcheck(profile)
            : undefined;
          return {
            name,
            adapter: profile.adapter,
            enabled: profile.enabled,
            command: profile.command,
            model: profile.model,
            effort: profile.effort,
            sandbox: profile.sandbox,
            role: profile.role,
            tags: profile.tags,
            description: profile.description,
            ...(health ? { health } : {}),
          };
        })
      ),
      options?.includeModels
        ? discoverModelsForProfiles(cfg.executors, {
            listModelsFn: options.listModelsFn ?? this.listModelsFn,
          })
        : Promise.resolve(undefined),
    ]);
    const executors = modelDiscovery
      ? entries.map((entry) => ({
          ...entry,
          ...(modelDiscovery.byExecutor[entry.name]
            ? { models_key: modelDiscovery.byExecutor[entry.name] }
            : {}),
        }))
      : entries;
    return {
      default_executor: cfg.defaultExecutor,
      default_timeout_ms: cfg.defaultTimeoutMs,
      executors,
      ...(modelDiscovery
        ? { discovered_models: modelDiscovery.discovered }
        : {}),
    };
  }

  /** Builds a rich cross-adapter handoff summary so model/executor switches never lose context. */
  private buildHandoffContext(
    legionId: string,
    member: LegionMember,
    home: string
  ): string {
    const parts: string[] = [
      `[Cross-adapter handoff context for @${member.name}]`,
    ];
    if (member.brief) {
      parts.push(`Original assigned brief:\n${member.brief}`);
    }
    if (member.lastTaskId) {
      try {
        const prior = loadTask(member.lastTaskId, home);
        if (prior) {
          const priorLines: string[] = [
            `Previous attempt (${prior.taskId}, executor=${prior.executor}, status=${prior.status}):`,
          ];
          if (prior.result?.summary) {
            priorLines.push(`- Summary: ${prior.result.summary}`);
          } else if (prior.error) {
            priorLines.push(`- Error: ${prior.error}`);
          } else if (prior.rawLastMessage) {
            priorLines.push(`- Output excerpt: ${prior.rawLastMessage.slice(0, 1000)}`);
          }
          if (prior.result?.changed_files?.length) {
            priorLines.push(`- Changed files: ${prior.result.changed_files.join(", ")}`);
          }
          if (prior.result?.blockers?.length) {
            priorLines.push(`- Blockers: ${prior.result.blockers.join("; ")}`);
          }
          parts.push(priorLines.join("\n"));
        }
      } catch {
        // Ignore corrupt/missing prior task metadata when assembling handoff.
      }
    }
    const recentMsgs = readBoardMessages(legionId, { limit: 10 }, home);
    if (recentMsgs.length > 0) {
      parts.push(
        "Recent board messages:\n" +
          recentMsgs
            .map((m) => `#${m.seq} [${m.channel}] @${m.author}: ${m.text.slice(0, 350)}`)
            .join("\n")
      );
    }
    return parts.join("\n\n");
  }

  private buildForkContext(legionId: string, forkFrom: string): string {
    const home = this.getHome();
    const members = loadMembers(legionId, home);
    const source = members.find((m) => m.name === forkFrom);
    if (!source) {
      throw new Error(`Cannot fork from unknown member "${forkFrom}".`);
    }
    const recentMsgs = readBoardMessages(legionId, { limit: 12 }, home);
    const parts: string[] = [
      `[Forked context from @${source.name}${source.role ? ` (${source.role})` : ""}]`,
    ];
    if (source.lastTaskId) {
      try {
        const parentTask = loadTask(source.lastTaskId, home);
        if (parentTask?.result?.summary) {
          parts.push(`Parent summary: ${parentTask.result.summary}`);
        } else if (parentTask?.rawLastMessage) {
          parts.push(
            `Parent output excerpt: ${parentTask.rawLastMessage.slice(0, 1200)}`
          );
        }
      } catch {
        // Ignore missing/corrupt parent task metadata when building fork seed.
      }
    }
    if (recentMsgs.length > 0) {
      parts.push(
        "Recent board messages:\n" +
          recentMsgs
            .map((m) => `#${m.seq} [${m.channel}] @${m.author}: ${m.text.slice(0, 400)}`)
            .join("\n")
      );
    }
    return parts.join("\n\n");
  }

  private buildWorkerPrompt(params: {
    legion: LegionRecord;
    member: LegionMember;
    brief: string;
    forkContext?: string;
    handoffContext?: string;
  }): string {
    const ch = params.member.primaryChannel ?? "main";
    const lines = [
      `[MarshAI Legion Context: legion_id=${params.legion.legionId}, title="${params.legion.title}", member=@${params.member.name}, role=${params.member.role}, channel=#${ch}, workspace=${params.member.workspaceMode}${params.member.worktreeBranch ? `, branch=${params.member.worktreeBranch}` : ""}]`,
      `You are @${params.member.name} in a coordinated MarshAI legion. You can read or post to the shared board mid-task using \`marshai_board\` (legion_id="${params.legion.legionId}", author="${params.member.name}", channel="${ch}") to ask @coordinator or @peers questions, share checkpoints, or post \`[done]\` directly when finished.`,
    ];
    if (params.forkContext) {
      lines.push(params.forkContext);
    }
    if (params.handoffContext) {
      lines.push(params.handoffContext);
    }
    lines.push("Assigned brief:\n" + params.brief);
    return lines.join("\n\n");
  }

  private resolveMemberPostChannel(legion: LegionRecord, member: LegionMember): string {
    const preferred = member.primaryChannel;
    if (
      preferred &&
      legion.channels.some((c) => c.name === preferred && !c.archived)
    ) {
      return preferred;
    }
    return "main";
  }

  private hasWorkerPostedDoneDuringTask(
    legionId: string,
    memberName: string,
    task: TaskRecord,
    home: string
  ): boolean {
    if (taskOutcomeStatus(task) !== "completed") return false;
    const taskStartMs = Date.parse(task.createdAt) || 0;
    const authored = readBoardMessages(legionId, { author: memberName, limit: 20 }, home);
    return authored.some(
      (m) =>
        m.kind !== "completion" &&
        (!m.taskId || m.taskId === task.taskId) &&
        m.tags.includes("done") &&
        (Date.parse(m.timestamp) || 0) >= taskStartMs
    );
  }

  private notifySupervisorCompletion(legionId: string, taskId: string): void {
    if (!this.boardEventListeners.size) return;
    const home = this.getHome();
    const message = readBoardMessages(legionId, undefined, home).find(
      m => m.taskId === taskId && (m.kind === "completion" || m.kind === "stall" ||
        (m.kind === "takeover" && m.author !== "coordinator"))
    );
    if (!message) return;
    const legion = this.requireLegion(legionId);
    const recipients = resolveMentionRecipients(message, loadMembers(legionId, home), legion.channels, message.author);
    this.emitBoardEvent({ legion, message, recipients });
  }

  private async quotaReplacement(task: TaskRecord | null) {
    if (!task?.sessionOwner?.accountScope || !quotaHit(task)) throw new Error("Expected an isolated task with a quota failure.");
    const { executors } = loadConfig(this.getConfigPath(), this.getHome());
    const from = executors[task.executor];
    if (!from || accountScope(from) !== task.sessionOwner.accountScope) {
      throw new Error("Original isolated executor is missing or changed.");
    }
    for (const [name, profile] of Object.entries(executors)) {
      if (!profile.enabled || name === task.executor || profile.trustProfile !== "isolated-app" ||
          profile.adapter !== task.adapter || isolationKind(profile) !== isolationKind(from) ||
          profile.command !== from.command || profile.sandbox !== from.sandbox ||
          JSON.stringify(profile.mcpServers ?? []) !== JSON.stringify(from.mcpServers ?? [])) continue;
      const health = await getAdapter(profile.adapter, profile.executionMode).healthcheck(profile);
      if (health.status === "ready" && !/\b0%/.test(health.quotaSummary ?? "")) {
        try {
          return { name, scope: accountScope(profile) };
        } catch {
          // Sign-in may have begun between the probe and selection. Try the next account.
          continue;
        }
      }
    }
    throw new Error("No ready isolated account with matching adapter, sandbox and MCP servers.");
  }

  resolveWargameProfiles(
    candidates: (WargameProfile | string)[], sandbox?: SandboxMode,
    resolveSandbox?: (executor: string, sandbox?: SandboxMode) => SandboxMode | undefined
  ) {
    const cfg = loadConfig(this.getConfigPath(), this.getHome());
    return WargameProfileSchema.array().min(1).parse(candidates).map((input: WargameProfile) => {
      const { name: executor, profile } = resolveExecutorProfile(cfg, input.executor);
      const override = input.sandbox ?? sandbox;
      return {
        executor, model: input.model ?? profile.model, effort: input.effort ?? profile.effort,
        sandbox: override ?? resolveSandbox?.(executor) ?? profile.sandbox ?? "workspace-write",
      };
    });
  }

  async createWargame(params: {
    title?: string; goal: string; cwd: string; candidates: (WargameProfile | string)[];
    sandbox?: SandboxMode;
  } & Omit<Partial<WargameConfig>, "judges"> & Pick<JudgeOptions, "judges">) {
    this.assertCommanderAllowed();
    const goal = params.goal.trim();
    if (!goal) throw new Error("A Wargame requires a goal.");
    const cwd = resolveRepoRoot(params.cwd);
    const baseCommit = worktreeGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
    const candidates = newCandidates(this.resolveWargameProfiles(params.candidates, params.sandbox));
    const cfg = loadConfig(this.getConfigPath(), this.getHome());
    for (const item of candidates) {
      const scope = accountScope(cfg.executors[item.executor], "assignment");
      if (scope) (item as ScopedAssignment).expectedProfileScope = scope;
    }
    const config = WargameConfigSchema.parse(params);
    const { legion } = this.initializeLegion({
      title: params.title?.trim() || goal.slice(0, 100), goal, cwd, maxAutoWakeHops: 0,
    }, { baseCommit, config, candidates });
    return this.reconcileWargame(legion.legionId);
  }

  listWargames(limit = 50): LegionRecord[] {
    return this.listLegions(limit, "wargame");
  }

  getWargameStatus(legionId: string) {
    const legion = this.requireLegion(legionId);
    const home = this.getHome();
    const wargame = legion.kind === "wargame" && loadWargame(legionId, home);
    if (!wargame) throw new Error(`Wargame "${legionId}" not found.`);
    const verdict = verdictSummary(
      reconcileVerdictStaleness(legion, wargame, loadWargameVerdict(legionId, home), home)
    );
    return { legion, wargame, members: loadMembers(legionId, home), ...(verdict && { verdict }) };
  }

  buildWargameMatrix(legionId: string): WargameMatrix {
    const { legion, wargame, verdict } = this.getWargameStatus(legionId);
    return buildMatrix(legion, wargame, this.getHome(), verdict);
  }

  async judgeWargame(params: JudgeOptions & {
    legionId: string; instructions?: string; waitMs?: number; timeoutMs?: number; maxDiffBytes?: number;
    randomInt?: (max: number) => number;
  }): Promise<WargameVerdict | { skipped: true; reason: string } |
      { status: "running"; legion_id: string; task_ids: string[] }> {
    this.assertCommanderAllowed();
    const { legionId } = params;
    const home = this.getHome();
    const prepared = await this.withLegionLock(legionId, () => {
      const { legion, wargame, verdict } = this.getWargameStatus(legionId);
      if (!wargame.config.judge && !params.judgeExecutor && !params.judges?.length) return;
      // A rejected judge or malformed ballot must leave earlier in-flight judges eligible to publish.
      const generations = loadJudgeGenerations(legionId, home);
      const generation = ++generations.issued;
      saveJudgeGenerations(legionId, generations, home);
      return { legion, wargame, generation, previousVerdictId: verdict?.verdict_id };
    });
    if (!prepared) {
      return { skipped: true, reason: "Blind judging is disabled for this Wargame." };
    }
    const { legion, wargame, generation, previousVerdictId } = prepared;
    const frozen = freezeCandidateSnapshots(legion, wargame, home, params);
    const names = new Set(frozen.snapshots.map(item => item.candidate));
    const candidates = wargame.candidates.filter(item => names.has(item.name)).map(item => {
      const task = loadTask(item.taskId!, home);
      return { executor: item.executor, adapter: task?.adapter, model: task?.model ?? item.model };
    });
    const cfg = loadConfig(this.getConfigPath(), this.getHome());
    const isolated = wargame.candidates.some(item => (item as ScopedAssignment).expectedProfileScope);
    if (isolated) {
      cfg.executors = Object.fromEntries(Object.entries(cfg.executors).filter(([, p]) => p.trustProfile === "isolated-app"));
    }
    const judges = await selectBlindJudges(cfg, candidates, {
      ...params, configuredJudges: wargame.config.judges,
      health: params.health ?? (async (_, profile) => (await getAdapter(profile.adapter).healthcheck(profile)).status),
    });
    const passes = await Promise.all(judges.map(async judge => {
      const { entries, orderMap } = shuffleBlindEntries(frozen.snapshots, params.randomInt);
      const task = await this.runner.run({
        legionId, commander: this.getCommander?.() ?? legion.commander,
        cwd: legion.cwd, executor: judge.executor, model: judge.model, effort: judge.effort,
        expectedProfileScope: accountScope(cfg.executors[judge.executor], "assignment"),
        sandbox: "read-only", worktree: false, waitMs: params.waitMs, timeoutMs: params.timeoutMs ?? wargame.config.timeoutMs,
        prompt: buildBlindJudgePrompt(frozen.goal, entries, frozen.instructions),
      });
      return { judge, task, orderMap };
    }));
    const finish = async () => {
      const runs = await Promise.all(passes.map(async ({ judge, orderMap, task }) => {
        while (task.status === "running") {
          task = (await this.runner.waitForTask(task.taskId, 86_400_000)).task;
        }
        return parseJudgeVerdict(task, orderMap, judge);
      }));
      const verdict = synthesizeVerdict(wargame, frozen.digest, runs);
      return this.withLegionLock(legionId, () => {
        const current = this.getWargameStatus(legionId);
        const generations = loadJudgeGenerations(legionId, home);
        const currentId = current.verdict?.verdict_id;
        // A revision or re-judge can yield the same digest, even across separate hosts.
        const replacedOutsideGeneration = currentId !== previousVerdictId && currentId !== generations.verdictId;
        if (generation <= generations.closedThrough || generation > generations.issued || replacedOutsideGeneration) {
          return { ...verdict, stale_snapshot: true };
        }
        try {
          const refreshed = freezeCandidateSnapshots(current.legion, current.wargame, home, params);
          if (!frozen.complete || !refreshed.complete || frozen.digest !== refreshed.digest) verdict.stale_snapshot = true;
        } catch {
          // A dismissed, replaced or no longer verifiable checkout invalidates the comparison.
          verdict.stale_snapshot = true;
        }
        if (!verdict.stale_snapshot || !current.verdict) {
          // Close older generations first so an interrupted publication cannot let one overwrite this verdict.
          saveJudgeGenerations(legionId, {
            ...generations, closedThrough: generation, verdictId: verdict.verdict_id,
          }, home);
          saveWargameVerdict(legionId, verdict, home);
        }
        return verdict;
      });
    };
    if (params.waitMs === undefined || passes.every(pass => pass.task.status !== "running")) return finish();
    const watcher = finish().then(() => {}, () => {
      console.error(`[marshai-legion] Blind judging failed for ${legionId}. No new verdict was saved.`);
    });
    this.watchers.add(watcher);
    void watcher.finally(() => this.watchers.delete(watcher));
    return { status: "running", legion_id: legionId, task_ids: passes.map(pass => pass.task.taskId) };
  }

  private saveWargameState(legion: LegionRecord, wargame: WargameRecord, members: LegionMember[]) {
    const home = this.getHome();
    wargame.updatedAt = new Date().toISOString();
    if (wargame.candidates.every(item => item.status === "dismissed" || item.status === "promoted")) {
      if (legion.status !== "finished") {
        legion.status = "finished";
        legion.outcome = wargame.candidates.some(item => item.status === "promoted") ? "completed" : "cancelled";
        legion.finishedAt = wargame.updatedAt;
      }
    }
    // Promotion and dismissal have already changed Git. Publish that outcome
    // before attempting cleanup that can contend with a CLI handoff.
    saveMembers(legion.legionId, members, home);
    saveWargame(legion.legionId, wargame, home);
    this.touchLegion(legion);
    if (legion.status === "finished") {
      try {
        withSettledMemberPrompts(legion.legionId, members, home, wargame.updatedAt, changed => {
          if (changed) saveMembers(legion.legionId, members, home);
        }, "best-effort");
      } catch {
        console.error(`[marshai-legion] Wargame ${legion.legionId} finished with incomplete prompt cleanup.`);
      }
    }
  }

  private observeCandidate(item: WargameCandidateRecord, observation?: DispatchObservation) {
    if (observation?.claimId && item.dispatchOwner?.claimId !== observation.claimId) observation = undefined;
    const outcome = observation?.outcome;
    if (item.revision) {
      const { parentTaskId } = item.revision;
      const claim = item.dispatchOwner?.claimId;
      const matches = (task: TaskRecord) => claim && (task.kind === "resume" || task.kind === "run") && task.parentTaskId === parentTaskId &&
        task.promptPreview?.startsWith(revisionMarker(claim)) && task.worktreePath &&
        path.basename(task.worktreePath) === item.worktreeTaskId;
      if (outcome && !(outcome instanceof Error) && outcome.parentTaskId === parentTaskId &&
          (observation?.claimId || matches(outcome))) {
        return this.readDispatchTask({ taskId: outcome.taskId, dispatchOwner: item.dispatchOwner }, observation);
      }
      if (!(outcome instanceof Error) && hasLiveLauncher(item)) return undefined;
      // A lost reply may hide a started task. Other resumes can share both the parent and checkout.
      const resumed = listTasks(Number.MAX_SAFE_INTEGER, this.getHome()).find(matches);
      return resumed ? this.runner.reconcileTaskRecord(resumed) : new Error("Interrupted Wargame revision.");
    }
    if (outcome && !(outcome instanceof Error) && outcome.taskId !== item.taskId) observation = undefined;
    return this.readDispatchTask(item, observation);
  }

  private prepareWargameBatch(legionId: string, observations: Map<string, DispatchObservation>) {
    const home = this.getHome();
    const state = this.getWargameStatus(legionId);
    const { legion, wargame, members } = state;
    const now = new Date().toISOString();
    const events: LegionBoardEvent[] = [];
    const launches: WargameLaunch[] = [];
    let changed = false;
    const memberFor = (name: string) => {
      const member = members.find(entry => entry.name === name && entry.role === "candidate");
      if (!member) throw new Error(`Missing Wargame member "${name}".`);
      return member;
    };
    for (const item of wargame.candidates) {
      if (!isActiveCandidate(item)) continue;
      let observed = this.observeCandidate(item, observations.get(item.name));
      if (!observed) {
        if (hasLiveLauncher(item)) continue;
        if (item.status === "dispatching") {
          item.status = "queued";
          delete item.dispatchOwner;
          changed = true;
          continue;
        }
        // Another host can observe provisional metadata before a failed spawn rolls it back.
        // Never replay a run that was already visible or free its slot while a writer survives.
        if (this.runner.isActive(item.taskId!)) continue;
        const dir = path.join(assertSafeWorktreesRoot(home).root, item.worktreeTaskId!);
        if (fs.lstatSync(dir, { throwIfNoEntry: false }) && activeWorktreeLease(dir, home)) continue;
        observed = new Error("Candidate task disappeared after startup.");
      }
      if (!(observed instanceof Error) && observed.status === "running" && item.status === "running") continue;
      const member = memberFor(item.name);
      const task = observed instanceof Error ? undefined : observed;
      changed = true;
      item.status = task?.status ?? "failed";
      item.launchFailed = !task || undefined;
      delete item.revision;
      if (item.status !== "running") delete item.dispatchOwner;
      if (task) {
        item.taskId = task.taskId;
        member.lastTaskId = task.taskId;
        if (!member.taskIds.includes(task.taskId)) member.taskIds.push(task.taskId);
        member.sessionId = task.sessionId;
        member.adapter = task.adapter;
        if (task.worktreePath && item.worktreeTaskId &&
            task.worktreePath === path.join(fs.realpathSync.native(home), "worktrees", item.worktreeTaskId)) {
          member.worktreePath = task.worktreePath;
        }
      }
      member.currentTaskId = item.status === "running" ? item.taskId : undefined;
      member.status = item.status === "running" ? "working" : member.sessionId ? "waiting" : "stopped";
      member.lastSeenAt = member.updatedAt = now;
      if (!task || task.status === "running" || this.hasWorkerPostedDoneDuringTask(legionId, member.name, task, home)) continue;
      if (readBoardMessages(legionId, { author: member.name }, home).some(m =>
        m.taskId === task.taskId && (m.kind === "completion" || m.kind === "stall")
      )) continue;
      const tag = taskOutcomeTag(task);
      const summary = task.result?.summary?.trim().slice(0, MAX_INLINE_OUTCOME_CHARS);
      const message = appendBoardMessage(legionId, {
        author: member.name, channel: "main", kind: tag === "stall" ? "stall" : "completion",
        text: formatOutcomeText(tag, `${taskOutcomeStatus(task)} ${summary ?? ""}`.trim()),
        mentions: [], channelMentions: [], citations: [], tags: [tag], screenshots: [],
        taskId: task.taskId, timestamp: now,
      }, home);
      events.push({ legion, message, recipients: [] });
    }

    if (legion.status === "active") {
      for (const item of readyCandidates(wargame)) {
        const member = memberFor(item.name);
        const { pid, startedAt } = captureCurrentProcessIdentity();
        const claimId = crypto.randomUUID();
        item.status = "dispatching";
        item.dispatchOwner = { claimId, pid, pidStartedAt: startedAt, threadId };
        if (!item.revision) {
          item.taskId ??= createTaskId();
          item.worktreeTaskId = item.taskId;
          member.currentTaskId = item.taskId;
          if (!member.taskIds.includes(item.taskId)) member.taskIds.push(item.taskId);
        }
        member.status = "working";
        member.lastSeenAt = member.updatedAt = now;
        launches.push({ candidate: item, claimId });
      }
    }
    if (changed || launches.length) this.saveWargameState(legion, wargame, members);
    for (const launch of launches) activeLaunches.add(launch.claimId);
    return { state, launches, events };
  }

  private async dispatchCandidate(
    { candidate, claimId }: WargameLaunch, legion: LegionRecord, game: WargameRecord
  ): Promise<TaskRecord | Error> {
    const { legionId } = legion;
    const { name, executor, model, effort, sandbox, worktreeBranch, revision } = candidate;
    const context: WargameDispatchContext = {
      wargameContext: {
        legionId, memberName: name,
        onSupervisorReady: pid => this.withLegionLock(legionId, () => {
          const { wargame } = this.getWargameStatus(legionId);
          const item = wargame.candidates.find(entry => entry.name === name);
          if (item?.status !== "dispatching" || item.dispatchOwner?.claimId !== claimId) {
            throw new Error("Lost Wargame dispatch claim.");
          }
          item.dispatchOwner = { claimId, pid, pidStartedAt: captureProcessStartTime(pid) };
          saveWargame(legionId, wargame, this.getHome());
        }),
      },
    };
    const common = {
      legionId, commander: this.getCommander?.() ?? legion.commander,
      ...context, executor, model, effort, waitMs: 0, timeoutMs: game.config.timeoutMs,
      expectedProfileScope: (candidate as ScopedAssignment).expectedProfileScope,
      extraEnv: { [MARSHAI_LEGION_ID_ENV]: legionId, [MARSHAI_MEMBER_NAME_ENV]: name },
      prompt: [
        `${revision ? revisionMarker(claimId) : "[MarshAI Wargame:"} legion_id=${legionId}, member=@${name}, branch=${worktreeBranch}]`,
        "Work independently in this checkout. Only committed changes can be promoted. Use marshai_board for questions or updates to @coordinator only.",
        legion.goal,
        ...(revision ? ["Revision feedback:\n" + revision.feedback] : []),
      ].join("\n\n"),
    };
    try {
      let task: TaskRecord;
      if (revision) {
        const parent = loadTask(revision.parentTaskId, this.getHome());
        const cwd = candidateWorktree(candidate, parent, legion, this.getHome());
        if (!parent || parent.sandbox !== sandbox) throw new Error("Candidate session or sandbox changed.");
        if (parent.executor !== executor) {
          task = await this.runner.run({ ...common, cwd, sandbox, handoffFromTaskId: parent.taskId });
        } else {
          if (!parent.sessionId) throw new Error("Candidate has no session.");
          task = await this.runner.resume({
            ...common, taskId: parent.taskId, sessionId: parent.sessionId, worktree: true,
          });
        }
        if (task.parentTaskId !== parent.taskId) throw new Error("Unexpected Wargame resume parent.");
      } else {
        task = await this.runner.run({
          ...common, taskId: candidate.taskId, cwd: legion.cwd, sandbox,
          worktree: true, worktreeBranch, baseRef: game.baseCommit,
        });
        if (task.taskId !== candidate.taskId) throw new Error("Unexpected Wargame task ID.");
      }
      if (task.status === "running" && !task.detached) this.attachCompletionWatcher(legionId, name, task.taskId);
      return task;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  async reconcileWargame(legionId: string, completion?: { memberName: string; task: TaskRecord }) {
    let observations = new Map<string, DispatchObservation>();
    if (completion) observations.set(completion.memberName, { outcome: completion.task });
    let active: WargameLaunch[] = [];
    try {
      for (;;) {
        const { state, launches, events } = await this.withLegionLock(legionId, () =>
          this.prepareWargameBatch(legionId, observations)
        );
        for (const launch of active) activeLaunches.delete(launch.claimId);
        active = launches;
        for (const event of events) this.emitBoardEvent(event);
        if (!active.length) return state;
        // Never hold the Legion lock across worktree setup or supervisor startup.
        observations = new Map(await Promise.all(active.map(async launch => [
          launch.candidate.name, {
            claimId: launch.claimId, outcome: await this.dispatchCandidate(launch, state.legion, state.wargame),
          },
        ] as const)));
      }
    } finally {
      for (const launch of active) activeLaunches.delete(launch.claimId);
    }
  }

  private candidateTarget({ legionId, candidate, expected }: CandidateTarget) {
    const state = this.getWargameStatus(legionId);
    const item = state.wargame.candidates.find(entry => entry.name === candidate);
    const member = state.members.find(entry => entry.name === candidate && entry.role === "candidate");
    if (!item || !member) throw new Error(`Unknown Wargame candidate "${candidate}".`);
    if (expected && (item.taskId !== expected.taskId || item.worktreeTaskId !== expected.worktreeTaskId ||
        item.sandbox !== expected.sandbox || item.revision?.requestedAt !== expected.revision?.requestedAt)) {
      throw new Error("Candidate changed while awaiting approval.");
    }
    const task = item.taskId ? loadTask(item.taskId, this.getHome()) : null;
    return { ...state, item, member, task };
  }

  private markPublishedVerdictStale(legionId: string, candidate: string, home: string): void {
    const verdict = loadWargameVerdict(legionId, home);
    if (!verdict || verdict.stale_snapshot) return;
    const referenced =
      verdict.winner === candidate ||
      verdict.judges.some(judge => judge.blind_order.some(entry => entry.candidate === candidate));
    if (referenced) {
      saveWargameVerdict(legionId, { ...verdict, stale_snapshot: true }, home);
    }
  }

  private settledCandidate(target: CandidateTarget) {
    const state = this.candidateTarget(target);
    const { item, task, legion } = state;
    if (promotionInProgress(item)) {
      throw new Error(`Promotion is already in progress for Wargame candidate "${item.name}".`);
    }
    if (legion.status !== "active" || !["completed", "failed", "cancelled", "timed_out"].includes(item.status) ||
        !task || task.status === "running") {
      throw new Error("Select a finished, undismissed Wargame candidate.");
    }
    const worktreePath = candidateWorktree(item, task, legion, this.getHome());
    const holder = activeWorktreeLease(worktreePath, this.getHome());
    if (holder) throw new WorktreeLeaseConflictError(holder);
    return { ...state, task, worktreePath };
  }

  async reviseWargameCandidate(params: CandidateTarget & { feedback: string; executor?: string; failover?: boolean }) {
    this.assertCommanderAllowed();
    const feedback = params.feedback.trim();
    if (!feedback) throw new Error("Revision feedback is required.");
    if (params.failover && params.executor) throw new Error("Choose an executor or failover.");
    const prior = params.failover ? this.settledCandidate(params).task : undefined;
    const replacement = prior && await this.quotaReplacement(prior);
    const executor = replacement?.name ?? params.executor;
    await this.withLegionLock(params.legionId, () => {
      const { legion, wargame, members, item, member, task } = this.settledCandidate(params);
      if (prior && prior.taskId !== task.taskId) throw new Error("Candidate changed during failover.");
      if (executor && executor !== task.executor) {
        const cfg = loadConfig(this.getConfigPath(), this.getHome());
        const { profile } = resolveExecutorProfile(cfg, executor);
        if (!task.sessionOwner?.accountScope || profile.trustProfile !== "isolated-app" ||
            !cfg.executors[task.executor] || (replacement && replacement.scope !== accountScope(profile)) ||
            task.adapter !== profile.adapter || isolationKind(profile) !== isolationKind(cfg.executors[task.executor])) {
          throw new Error("Wargame handoff requires isolated profiles of the same family.");
        }
        const assignment = { executor, model: profile.model, effort: profile.effort };
        Object.assign(item, assignment, { expectedProfileScope: accountScope(profile, "assignment") });
        Object.assign(member, assignment, { sessionId: undefined });
      } else {
        if (!task.sessionId) throw new Error("Candidate has no recorded session to resume.");
        item.executor = member.executor = task.executor;
      }
      item.revision = { parentTaskId: task.taskId, feedback, requestedAt: new Date().toISOString() };
      item.status = "queued";
      delete item.launchFailed;
      delete item.promotionOwner;
      const home = this.getHome();
      const generations = loadJudgeGenerations(params.legionId, home);
      if (generations.closedThrough < generations.issued) {
        saveJudgeGenerations(params.legionId, { ...generations, closedThrough: generations.issued }, home);
      }
      this.saveWargameState(legion, wargame, members);
      this.markPublishedVerdictStale(params.legionId, params.candidate, home);
    });
    return this.reconcileWargame(params.legionId);
  }

  async dismissWargameCandidate(params: CandidateTarget & { force?: boolean; afterPromoteCandidate?: string }) {
    this.assertCommanderAllowed();
    const { legionId, candidate, force, afterPromoteCandidate } = params;
    const home = this.getHome();
    const before = this.candidateTarget(params);
    if (promotionInProgress(before.item)) {
      throw new Error(`Cannot dismiss Wargame candidate "${candidate}" while promotion is in progress.`);
    }
    if (before.item.status === "dispatching") throw new Error("Wait for candidate startup before dismissal.");
    if (before.item.status === "running") {
      const dir = candidateWorktree(before.item, before.task, before.legion, home);
      const holder = activeWorktreeLease(dir, home);
      if (holder && holder !== "agent") throw new WorktreeLeaseConflictError(holder);
      if (!force && worktreeGit(dir, ["--no-optional-locks", "status", "--porcelain", "-uall", "--ignore-submodules=none"])) {
        throw new Error("Refusing to dismiss a dirty worktree without force=true.");
      }
      const { task } = await this.runner.cancel(before.item.taskId!);
      if (task.status === "running") throw new Error("Wait for cancellation before removing the worktree.");
      await this.completeWorkerTask(legionId, candidate, task);
    }
    return this.withLegionLock(legionId, () => {
      const { legion, wargame, members, member, item, task } = this.candidateTarget(params);
      if (promotionInProgress(item)) {
        throw new Error(`Cannot dismiss Wargame candidate "${candidate}" while promotion is in progress.`);
      }
      if (isActiveCandidate(item) || item.taskId !== before.item.taskId || item.status === "promoted" ||
          item.status === "dismissed" || item.revision?.requestedAt !== before.item.revision?.requestedAt) {
        throw new Error("Candidate changed or is no longer eligible for dismissal.");
      }
      let worktreeCleaned = false;
      if (item.worktreeTaskId) {
        const target = path.join(assertSafeWorktreesRoot(home).root, item.worktreeTaskId);
        if (fs.lstatSync(target, { throwIfNoEntry: false })) {
          candidateWorktree(item, task, legion, home, {
            path: path.join(fs.realpathSync.native(home), "worktrees", item.worktreeTaskId),
            baseCommit: wargame.baseCommit,
          });
          const report = cleanManagedWorktrees({
            marshaiHome: home, taskIds: [item.worktreeTaskId], force,
            expectedHeadCommit: task ? undefined : wargame.baseCommit,
          });
          if (!report.ok || report.removed_count !== 1) {
            const reason = report.results[0]?.reasons?.join(", ") || "cleanup failed";
            throw new Error(`Refusing to dismiss "${candidate}" (${reason}).`);
          }
          worktreeCleaned = true;
        }
      }
      item.status = "dismissed";
      delete item.revision;
      delete item.promotionOwner;
      member.status = "killed";
      member.updatedAt = new Date().toISOString();
      member.worktreePath = null;
      delete member.currentTaskId;
      const generations = loadJudgeGenerations(legionId, home);
      if (generations.closedThrough < generations.issued) {
        saveJudgeGenerations(legionId, { ...generations, closedThrough: generations.issued }, home);
      }
      this.saveWargameState(legion, wargame, members);
      const currentVerdict = loadWargameVerdict(legionId, home);
      const cleaningLoserAfterWinnerPromote = Boolean(
        afterPromoteCandidate &&
        afterPromoteCandidate !== candidate &&
        currentVerdict?.winner === afterPromoteCandidate
      );
      if (!cleaningLoserAfterWinnerPromote) {
        this.markPublishedVerdictStale(legionId, candidate, home);
      }
      return { candidate, status: item.status, worktreeCleaned };
    });
  }

  async promoteWargameCandidate(params: CandidateTarget & {
    dismissOthers?: boolean;
  } & Pick<PromoteWorktreeOptions, "mode" | "strategy" | "targetBranch" | "remote" | "openPr" | "confirmFn">) {
    this.assertCommanderAllowed();
    const { legionId, candidate, mode, strategy, targetBranch, remote, openPr, dismissOthers } = params;
    const home = this.getHome();
    const claimId = crypto.randomUUID();
    const { legion, item, worktreePath } = await this.withLegionLock(legionId, () => {
      const state = this.settledCandidate(params);
      const { pid, startedAt } = captureCurrentProcessIdentity();
      state.item.promotionOwner = { claimId, pid, pidStartedAt: startedAt, threadId };
      saveWargame(legionId, state.wargame, home);
      activeLaunches.add(claimId);
      return { legion: state.legion, item: { ...state.item }, worktreePath: state.worktreePath };
    });

    let published = false;
    let preview!: ReturnType<typeof previewWorktreeMerge>;
    let result!: Awaited<ReturnType<typeof promoteWorktree>>;
    let others: WargameCandidateRecord[] = [];
    try {
      const location = { repoDir: legion.cwd, worktreePath, marshaiHome: home, targetBranch };
      preview = previewWorktreeMerge(location);
      result = await promoteWorktree({
        ...location, mode, strategy, remote, openPr, expectedPreviewHash: preview.preview_hash,
        confirmFn: async request => {
          const decision = await params.confirmFn?.({
            ...request, action: `marshai_wargame(promote, mode=${mode})`,
            message: `Promote ${candidate} (${preview.worktree_head}) via ${mode} to ${preview.target_branch}?`,
            detail: `${request.detail}, branch ${item.worktreeBranch}, open PR ${!!openPr}, dismiss others ${!!dismissOthers}`,
          });
          if (!decision?.allowed || decision.source === "skipped") return { allowed: false };
          // Bind approval to this attempt as well as the Git preview.
          const current = this.candidateTarget({ ...params, expected: item });
          if (current.item.status !== item.status ||
              current.item.promotionOwner?.claimId !== claimId ||
              candidateWorktree(current.item, current.task, current.legion, home) !== worktreePath) {
            throw new Error("Candidate changed while awaiting approval.");
          }
          return decision;
        },
      });
      others = await this.withLegionLock(legionId, () => {
        const state = this.candidateTarget(params);
        if (state.item.promotionOwner?.claimId !== claimId) {
          throw new Error(`Lost promotion reservation for Wargame candidate "${candidate}".`);
        }
        delete state.item.promotionOwner;
        state.item.status = "promoted";
        this.saveWargameState(state.legion, state.wargame, state.members);
        published = true;
        return state.wargame.candidates.filter(entry => entry.name !== candidate && entry.status !== "dismissed")
          .sort((a, b) => Number(isActiveCandidate(a)) - Number(isActiveCandidate(b)));
      });
    } finally {
      try {
        if (!published) {
          await this.withLegionLock(legionId, () => {
            const state = this.getWargameStatus(legionId);
            const current = state.wargame.candidates.find(entry => entry.name === candidate);
            if (current?.promotionOwner?.claimId === claimId) {
              delete current.promotionOwner;
              saveWargame(legionId, state.wargame, home);
            }
          }).catch(() => undefined);
        }
      } finally {
        activeLaunches.delete(claimId);
      }
    }
    const dismissed: string[] = [];
    const retained: { candidate: string; reason: string }[] = [];
    if (dismissOthers) {
      // A successful promotion must remain visible even if a dirty or leased checkout needs attention.
      for (const other of others) {
        try {
          await this.dismissWargameCandidate({ legionId, candidate: other.name, afterPromoteCandidate: candidate });
          dismissed.push(other.name);
        } catch (error) {
          retained.push({ candidate: other.name, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    return { ...result, candidate, preview_hash: preview.preview_hash, dismissed, retained };
  }

  getDagStatus(legionId: string): LegionDagRecord {
    const legion = this.requireLegion(legionId);
    return loadDag(legionId, this.getHome()) ?? { legionId, nodes: [], updatedAt: legion.updatedAt };
  }

  resolveDagAssignments(
    nodes: LegionDagNodeInput[],
    resolveSandbox?: (executor: string, sandbox?: SandboxMode) => SandboxMode | undefined
  ) {
    const cfg = loadConfig(this.getConfigPath(), this.getHome());
    return nodes.map(node => {
      const executor = node.executor ?? cfg.defaultExecutor;
      const sandbox = node.sandbox ?? resolveSandbox?.(executor) ?? cfg.executors[executor]?.sandbox ?? "workspace-write";
      return { ...node, executor, sandbox };
    });
  }

  async addDagNodes(params: { legionId: string; nodes: LegionDagNodeInput[] }): Promise<LegionDagRecord> {
    this.assertCommanderAllowed();
    const { legionId, nodes } = params;
    if (!nodes.length) throw new Error("Add at least one DAG node.");
    const home = this.getHome();
    await this.withLegionLock(legionId, () => {
      const legion = this.requireMission(legionId);
      if (legion.status !== "active") throw new Error("Cannot add nodes to a finished legion.");
      const dag = this.getDagStatus(legionId);
      const additions = this.resolveDagAssignments(nodes).map(newDagNode);
      dag.nodes.push(...additions);
      validateDag(dag.nodes);
      const taken = new Set(loadMembers(legionId, home).map(member => member.name));
      for (const node of additions) {
        if (taken.has(node.memberName)) throw new Error(`Legion member "${node.memberName}" already exists.`);
        node.cwd = node.cwd ? path.resolve(node.cwd) : legion.cwd;
      }
      dag.updatedAt = new Date().toISOString();
      saveDag(legionId, dag, home);
      this.touchLegion(legion);
    });
    return this.reconcileDag(legionId);
  }

  async retryDagNode(params: {
    legionId: string;
    nodeId: string;
  } & Partial<LegionDagAssignment>): Promise<LegionDagRecord> {
    this.assertCommanderAllowed();
    const { legionId, nodeId, ...overrides } = params;
    const home = this.getHome();
    await this.withLegionLock(legionId, async () => {
      const legion = this.requireMission(legionId);
      if (legion.status !== "active") throw new Error("Cannot retry nodes in a finished legion.");
      const dag = this.getDagStatus(legionId);
      validateDag(dag.nodes);
      const index = dag.nodes.findIndex(node => node.id === nodeId);
      const node = dag.nodes[index];
      if (!node) throw new Error(`DAG node "${nodeId}" not found.`);
      if (node.status !== "failed" && node.status !== "blocked") {
        throw new Error("Only failed or blocked DAG nodes can be retried.");
      }
      const members = loadMembers(legionId, home);
      const member = members.find(entry => entry.name === node.memberName);
      if (member?.status === "working" || handoffInProgress(member)) throw new Error(`Member "${node.memberName}" is busy.`);
      const changes = DagAssignmentSchema.partial().strict().parse(
        Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
      );
      const switching = changes.executor !== undefined && changes.executor !== node.executor;
      const [assignment] = this.resolveDagAssignments([{
        ...DagAssignmentSchema.parse(node),
        ...(switching ? { model: undefined, effort: undefined, sandbox: undefined } : {}),
        ...changes,
        id: node.id,
        memberName: node.memberName,
        dependsOn: node.dependsOn,
        onUpstreamFailure: node.onUpstreamFailure,
      }]);
      const next = newDagNode(assignment);
      if (changes.cwd) next.cwd = path.resolve(changes.cwd);
      next.attempt = node.attempt;
      await this.resolveDagRetry(node, member, home, next.cwd ?? legion.cwd);
      if (member?.status === "waiting_for_human") {
        member.status = "stopped";
        member.updatedAt = new Date().toISOString();
        saveMembers(legionId, members, home);
      }
      dag.nodes[index] = next;
      dag.updatedAt = new Date().toISOString();
      saveDag(legionId, dag, home);
    });
    return this.reconcileDag(legionId);
  }

  private async resolveDagRetry(
    node: LegionDagNode, member: LegionMember | undefined, home: string, cwd: string
  ): Promise<void> {
    const task = node.taskId ? loadTask(node.taskId, home) : null;
    const records = member ? activeMemberTakeovers(member, home) : [];
    const prior = node.taskId ? getHumanTakeover(node.taskId, home) : null;
    const prompt = !prior && task ? classifyHumanIntervention(task, { marshaiHome: home }) : undefined;
    if ((member?.status === "waiting_for_human" || prior?.status === "waiting_for_human" || prompt?.waitingForHuman) &&
        this.getSessionContext().role !== "commander") {
      throw new Error("Only the Commander can resolve an inline prompt by retrying a DAG node.");
    }
    const refuse = new Error("Resume the human takeover before retrying this DAG node.");
    if (checkoutLease(cwd, home)?.role === "human" ||
        (member && checkoutLease(member.cwd, home, member.worktreePath)?.role === "human") ||
        (task && checkoutLease(task.cwd, home, task.worktreePath)?.role === "human") ||
        records.some(record => record.taskId !== node.taskId || record.tier !== "inline_reply")) {
      throw refuse;
    }
    // A Commander retry answers only this node's inline prompt. Never release a lease
    // or an auth/trust intervention, even if it replaced the prompt during validation.
    if (prior?.status === "waiting_for_human") {
      if (prior.tier !== "inline_reply") throw refuse;
      await resumeHumanTakeover({
        taskId: prior.taskId, marshaiHome: home, expectedTier: "inline_reply", syncLegion: false,
      });
    } else if (!prior && (member?.status === "waiting_for_human" || prompt?.waitingForHuman)) {
      if (!prompt?.waitingForHuman || prompt.tier !== "inline_reply") throw refuse;
    }
  }

  private dagDispatchBlocked(node: LegionDagNode, member: LegionMember | undefined, legion: LegionRecord): boolean {
    const home = this.getHome();
    if (member && (handoffInProgress(member) || blockedByHuman(member, home, "dispatch", legion))) return true;
    if (node.taskId && getHumanTakeover(node.taskId, home)?.status === "waiting_for_human") return true;
    // Restart recovery may have a reserved checkout but no task or member metadata yet.
    if (node.taskId && node.workspace && node.workspace !== "inherit") {
      const target = path.join(assertSafeWorktreesRoot(home).root, node.taskId);
      if (fs.existsSync(target) && checkoutLease(legion.cwd, home, target)?.role === "human") return true;
    }
    return checkoutLease(node.cwd ?? legion.cwd, home)?.role === "human";
  }

  private linkDagMember(
    legion: LegionRecord, members: Map<string, LegionMember>, node: LegionDagNode,
    brief: string, now: string, profile?: ExecutorProfileConfig, task?: TaskRecord
  ): LegionMember {
    const previous = members.get(node.memberName);
    const taskId = node.taskId!;
    const history = previous?.taskIds ?? [];
    const sameAttempt = history.includes(taskId) || previous?.currentTaskId === taskId;
    if (previous && !sameAttempt && (previous.dagNodeId !== node.id || previous.status === "working")) {
      throw new Error(`DAG member "${node.memberName}" is already in use.`);
    }
    const active = node.status === "dispatching" || node.status === "running";
    const member: LegionMember = {
      ...previous,
      name: node.memberName,
      dagNodeId: node.id,
      role: "worker",
      status: active ? "working" : task?.sessionId && node.status === "completed" ? "waiting" : "stopped",
      executor: task?.executor ?? node.executor,
      adapter: task?.adapter ?? profile?.adapter,
      model: task?.model ?? node.model ?? profile?.model,
      effort: task?.effort ?? node.effort ?? profile?.effort,
      sandbox: task?.sandbox ?? node.sandbox,
      cwd: node.cwd ?? legion.cwd,
      workspaceMode: node.workspace ?? "inherit",
      worktreeBranch: node.workspace === "branch"
        ? (sameAttempt && previous?.worktreeBranch) || buildBranchNameForMember(node.memberName)
        : undefined,
      primaryChannel: "main",
      brief: sameAttempt && previous?.brief ? previous.brief : brief,
      taskIds: history.includes(taskId) ? history : [...history, taskId],
      currentTaskId: active ? taskId : undefined,
      lastTaskId: taskId,
      sessionId: task?.sessionId,
      worktreePath: task?.worktreePath,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      lastSeenAt: now,
      autoWakeHops: 0,
    };
    if (previous?.status === "killed" && sameAttempt) {
      member.status = "killed";
      member.currentTaskId = undefined;
    }
    members.set(member.name, member);
    const main = legion.channels.find(channel => channel.name === "main")!;
    if (!main.members.includes(member.name)) main.members.push(member.name);
    return member;
  }

  private readDispatchTask(
    node: { taskId?: string; dispatchOwner?: LegionDispatchOwner }, observation?: DispatchObservation
  ): TaskRecord | Error | undefined {
    const stored = loadTask(node.taskId!, this.getHome());
    // A takeover keeps the task ID. A delayed result from the abandoned launch
    // must not settle its replacement while the latter is still starting.
    const observed = observation?.claimId && observation.claimId !== node.dispatchOwner?.claimId
      ? undefined : observation?.outcome;
    if (!stored) return observed;
    if (stored.status !== "running") return stored;
    // A final save can fail after the executor exits. The owner still knows its outcome.
    if (observed && !(observed instanceof Error) && observed.status !== "running") return observed;
    return this.runner.reconcileTaskRecord(stored);
  }

  private prepareDagBatch(legionId: string, observations: Map<string, DispatchObservation>) {
    const home = this.getHome();
    const legion = this.requireMission(legionId);
    const dag = loadDag(legionId, home) ?? { legionId, nodes: [], updatedAt: legion.updatedAt };
    const order = validateDag(dag.nodes);
    const byId = new Map(order.map(node => [node.id, node]));
    const members = new Map(loadMembers(legionId, home).map(member => [member.name, member]));
    const ready: LegionDagNode[] = [];
    const freshNodes = new Set<string>();
    const launches: DagDispatch[] = [];
    const events: LegionBoardEvent[] = [];
    const prompts = new Map<string, HumanInterventionTier>();
    const now = new Date().toISOString();
    let changed = false;
    let membersChanged = false;
    let posted: Set<string | undefined> | undefined;
    let profiles: Record<string, ExecutorProfileConfig> | undefined;
    const link = (node: LegionDagNode, task?: TaskRecord) => {
      profiles ??= loadConfig(this.getConfigPath(), this.getHome()).executors;
      const brief = node.upstreamContext ? `${node.brief}\n\n${node.upstreamContext}` : node.brief;
      return this.linkDagMember(legion, members, node, brief, now, profiles[node.executor ?? ""], task);
    };
    const post = (dagEventKey: string, draft: Pick<LegionBoardMessage,
      "author" | "text" | "kind" | "mentions" | "tags" | "taskId">) => {
      // An append can survive a crash before the DAG snapshot that acknowledges it.
      posted ??= new Set(readBoardMessages(legionId, undefined, home).map(message => message.dagEventKey));
      if (posted.has(dagEventKey)) return;
      const message = appendBoardMessage(legionId, {
        ...draft, dagEventKey, timestamp: now, channel: "main",
        channelMentions: [], citations: [], screenshots: [],
      }, home);
      events.push({ legion, message, recipients: draft.mentions });
    };

    for (const node of order) {
      const member = members.get(node.memberName);
      if (handoffInProgress(member)) continue;
      if (node.status === "dispatching" || node.status === "running") {
        const taskId = node.taskId!;
        let observed = this.readDispatchTask(node, observations.get(taskId));
        if (!observed) {
          // Only a dispatch with no metadata and no live launcher can be replayed.
          if (node.status === "running" || legion.status !== "active") continue;
          if (hasLiveLauncher(node)) continue;
          if (member?.status !== "killed") {
            if (this.dagDispatchBlocked(node, member, legion)) continue;
            ready.push(node);
            continue;
          }
          observed = new Error("Worker killed before dispatch.");
        }
        if (node.status === "dispatching" && observed instanceof FinishedDagDispatch) {
          delete node.dispatchOwner;
          changed = true;
          if (!loadTask(taskId, home)) {
            node.status = "pending";
            delete node.taskId;
            delete node.dispatchedAt;
            delete node.worktreeBaseCommit;
            delete node.upstreamContext;
            if (observed.reservedInBatch) {
              node.attempt = Math.max(0, node.attempt - 1);
            }
            if (member && member.status !== "killed") {
              if (observed.previousMember) {
                const restored = structuredClone(observed.previousMember);
                restored.taskIds = restored.taskIds.filter(id => id !== taskId);
                if (restored.currentTaskId === taskId) delete restored.currentTaskId;
                if (restored.lastTaskId === taskId) restored.lastTaskId = restored.taskIds.at(-1);
                const hasHeldTakeover = activeMemberTakeovers(restored, home, legion).length > 0;
                if ((restored.status === "working" && !restored.currentTaskId) ||
                    (restored.status === "waiting_for_human" && !hasHeldTakeover)) {
                  restored.status = hasHeldTakeover
                    ? "waiting_for_human"
                    : restored.sessionId ? "waiting" : "stopped";
                }
                restored.updatedAt = now;
                members.set(member.name, restored);
              } else {
                const remainingIds = member.taskIds.filter(id => id !== taskId);
                if (!remainingIds.length) {
                  members.delete(member.name);
                  for (const ch of legion.channels) {
                    ch.members = ch.members.filter(name => name !== member.name);
                  }
                } else if (member.currentTaskId === taskId) {
                  const prevId = remainingIds.at(-1);
                  const prevTask = prevId ? loadTask(prevId, home) : null;
                  member.taskIds = remainingIds;
                  delete member.currentTaskId;
                  member.lastTaskId = prevId;
                  member.sessionId = prevTask?.sessionId;
                  member.worktreePath = prevTask?.worktreePath;
                  member.status = activeMemberTakeovers(member, home, legion).length
                    ? "waiting_for_human"
                    : prevTask?.sessionId ? "waiting" : "stopped";
                  member.updatedAt = now;
                }
              }
              membersChanged = true;
            }
          }
          continue;
        }
        if (node.status === "dispatching" && (observed instanceof DeferredDagDispatch ||
            (observed instanceof WorktreeLeaseConflictError && observed.role === "human"))) {
          // Keep the reserved ID replayable. The blocked launch never ran and must
          // not generate a failure, pause dependents or undo a concurrent takeover.
          delete node.dispatchOwner;
          changed = true;
          if (member?.currentTaskId === taskId && member.status === "working") {
            member.status = "stopped";
            delete member.currentTaskId;
            member.updatedAt = now;
            membersChanged = true;
          }
          continue;
        }
        const task = observed instanceof Error ? undefined : observed;
        if (task?.status === "running" && (member?.status === "waiting_for_human" ||
            (node.status === "running" && member?.currentTaskId === taskId))) continue;
        const outcome = observed instanceof Error ? {
          status: "failed" as const, completedAt: now, dispatchOwner: undefined, failureReason: observed.message,
        } : dagTaskOutcome(observed);
        Object.assign(node, outcome);
        changed = membersChanged = true;
        const linked = link(node, task);
        if (outcome.status === "running" || linked.status === "killed") continue;
        const intervention = task && completionIntervention(task, home, legion.status);
        if (intervention) {
          linked.status = "waiting_for_human";
          if (legion.status === "active") prompts.set(taskId, intervention.tier);
          if (outcome.status === "completed") {
            node.status = "blocked";
            node.failureReason = intervention.remediation.message;
          }
        }
        const success = outcome.status === "completed" && !intervention;
        if (task && success && this.hasWorkerPostedDoneDuringTask(legionId, linked.name, task, home)) {
          continue;
        }
        const tag = success ? "done" : "checkpoint";
        const notify = !!intervention;
        post(`completion:${taskId}`, {
          author: linked.name, kind: "completion", mentions: notify ? ["coordinator"] : [], tags: [tag], taskId,
          text: `[${tag}] ${notify ? "@coordinator " : ""}DAG node ${node.id} (${node.status}) — ${node.failureReason ?? node.summary ?? taskId}`,
        });
        continue;
      }

      if (legion.status !== "active") continue;
      if (member?.status === "waiting_for_human" && node.taskId && !getHumanTakeover(node.taskId, home)) {
        const task = loadTask(node.taskId, home);
        const prompt = task && classifyHumanIntervention(task, { marshaiHome: home });
        if (prompt?.waitingForHuman) prompts.set(node.taskId, prompt.tier);
      }
      if (node.status !== "pending" && node.status !== "paused_upstream") continue;
      const upstream = node.dependsOn.map(id => byId.get(id)!);
      const decision = evaluateUpstream(node, upstream);
      if (decision.failureKey) {
        if (node.notifiedFailureKey !== decision.failureKey) {
          node.status = "paused_upstream";
          node.blockedBy = decision.blockedBy;
          node.notifiedFailureKey = decision.failureKey;
          changed = true;
          post(`stall:${node.id}:${decision.failureKey}`, {
            author: "monitor", kind: "stall", mentions: ["coordinator"], tags: ["stall"],
            text: `[stall] @coordinator DAG node ${node.id} paused by ${decision.blockedBy.join(", ")}.`,
          });
        }
        continue;
      }
      if (node.status === "paused_upstream") {
        node.status = "pending";
        delete node.blockedBy;
        delete node.notifiedFailureKey;
        changed = true;
      }
      if (!decision.ready || this.dagDispatchBlocked(node, member, legion)) continue;
      node.status = "dispatching";
      node.taskId = createTaskId();
      node.attempt++;
      node.dispatchedAt = now;
      node.upstreamContext = dagUpstreamContext(node, upstream);
      freshNodes.add(node.id);
      ready.push(node);
      changed = true;
    }

    // Publish the IDs first. A crash while reserving members leaves replayable,
    // unclaimed dispatches instead of busy members with no corresponding attempt.
    if (changed) {
      dag.updatedAt = now;
      if (membersChanged) saveMembers(legionId, [...members.values()], home);
      saveDag(legionId, dag, home);
    }
    if (ready.length) {
      const { pid, startedAt } = captureCurrentProcessIdentity();
      for (const node of ready) {
        const previousMember = members.get(node.memberName);
        const previousSnapshot = previousMember ? structuredClone(previousMember) : undefined;
        const member = link(node);
        const claimId = crypto.randomUUID();
        node.dispatchOwner = { claimId, pid, pidStartedAt: startedAt, threadId };
        launches.push({
          legion, member, node, taskId: node.taskId!, claimId,
          reservedInBatch: freshNodes.has(node.id),
          previousMember: previousSnapshot,
        });
      }
      saveMembers(legionId, [...members.values()], home);
      this.touchLegion(legion);
      saveDag(legionId, dag, home);
      for (const launch of launches) activeLaunches.add(launch.claimId);
    } else if (changed) {
      this.touchLegion(legion);
    }
    return { dag, launches, events, prompts };
  }

  private async dispatchDagNode(
    { legion, member, node, taskId, claimId, reservedInBatch, previousMember }: DagDispatch
  ): Promise<TaskRecord | Error> {
    const { legionId } = legion;
    const home = this.getHome();
    const updateClaim = (update: (current: LegionDagNode) => void) => this.withLegionLock(legionId, () => {
      if (this.requireLegion(legionId).status !== "active") {
        throw new FinishedDagDispatch(reservedInBatch, previousMember);
      }
      const dag = this.getDagStatus(legionId);
      const current = dag.nodes.find(entry => entry.taskId === taskId);
      const reserved = loadMembers(legionId, home).find(entry => entry.name === member.name);
      if (current?.status !== "dispatching" || current.dispatchOwner?.claimId !== claimId ||
          current.dispatchOwner.pid !== process.pid || current.dispatchOwner.threadId !== threadId ||
          reserved?.currentTaskId !== taskId) {
        throw new Error(`Lost DAG dispatch claim for "${taskId}".`);
      }
      update(current);
      saveDag(legionId, dag, home);
    });
    try {
      if (this.requireLegion(legionId).status !== "active") {
        return new FinishedDagDispatch(reservedInBatch, previousMember);
      }
      const worktree = member.workspaceMode !== "inherit";
      let baseRef = node.worktreeBaseCommit;
      if (worktree && !baseRef) {
        // Pin the checkout before Git creates it. HEAD may advance during a restart.
        const target = path.join(assertSafeWorktreesRoot(home).root, taskId);
        if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`Worktree destination already exists: ${target}`);
        baseRef = worktreeGit(member.cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
      }
      // Re-verify active Mission status, claim ownership, and human holds under lock
      // immediately before launching any DAG worker (including inherited workspaces).
      const preflight = await this.withLegionLock(legionId, () => {
        const freshLegion = this.requireMission(legionId);
        if (freshLegion.status !== "active") return { state: "finished" as const };
        const dag = this.getDagStatus(legionId);
        const current = dag.nodes.find(entry => entry.taskId === taskId);
        const reserved = loadMembers(legionId, home).find(entry => entry.name === member.name);
        if (current?.status !== "dispatching" || current.dispatchOwner?.claimId !== claimId ||
            current.dispatchOwner.pid !== process.pid || current.dispatchOwner.threadId !== threadId ||
            reserved?.currentTaskId !== taskId) {
          return { state: "lost" as const };
        }
        if (this.dagDispatchBlocked(current, reserved, freshLegion)) return { state: "deferred" as const };
        if (baseRef && !current.worktreeBaseCommit) {
          current.worktreeBaseCommit = baseRef;
          saveDag(legionId, dag, home);
        }
        return { state: "ready" as const, legion: freshLegion };
      });
      if (preflight.state === "finished") return new FinishedDagDispatch(reservedInBatch, previousMember);
      if (preflight.state === "deferred") return new DeferredDagDispatch();
      if (preflight.state === "lost") throw new Error(`Lost DAG dispatch claim for "${taskId}".`);
      const activeLegion = preflight.legion;
      const task = await this.runner.run({
        taskId, cwd: member.cwd, executor: member.executor,
        model: node.model, effort: node.effort, sandbox: node.sandbox ?? "workspace-write",
        worktree, worktreeBranch: member.worktreeBranch, baseRef,
        prompt: this.buildWorkerPrompt({ legion: activeLegion, member, brief: member.brief! }),
        waitMs: 0, timeoutMs: node.timeoutMs,
        legionContext: {
          commander: this.getCommander?.() ?? activeLegion.commander,
          legionId, memberName: member.name, primaryChannel: "main",
          recoverWorktree: !!node.worktreeBaseCommit,
          onSupervisorReady: pid => updateClaim(current => {
            current.dispatchOwner = { claimId, pid, pidStartedAt: captureProcessStartTime(pid) };
          }),
          onSupervisorExit: id => this.notifySupervisorCompletion(legionId, id),
        },
      });
      if (task.taskId !== taskId) throw new Error("Runner returned a different reserved task ID.");
      if (task.status === "running") {
        if (!task.detached) this.attachCompletionWatcher(legionId, member.name, taskId);
        const current = loadMembers(legionId, this.getHome()).find(entry => entry.name === member.name);
        if (current?.status === "killed" && current.lastTaskId === taskId) {
          return (await this.runner.cancel(taskId)).task;
        }
      }
      return task;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  async reconcileDag(legionId: string, completion?: TaskRecord): Promise<LegionDagRecord> {
    let observations = new Map<string, DispatchObservation>();
    if (completion) observations.set(completion.taskId, { outcome: completion });
    let active: DagDispatch[] = [];
    try {
      for (;;) {
        const batch = await this.withLegionLock(legionId, async () => {
          const prepared = this.prepareDagBatch(legionId, observations);
          for (const launch of active) activeLaunches.delete(launch.claimId);
          active = prepared.launches;
          // Only publish a prompt after both snapshots have committed. Replay can repair
          // a missing takeover from the terminal node without appending another board event.
          for (const [id, tier] of prepared.prompts) {
            await persistPromptTakeover(id, tier, this.getHome());
          }
          return prepared;
        });
        for (const event of batch.events) this.emitBoardEvent(event);
        if (!active.length) return batch.dag;
        // Worktree setup and detached startup can outlive the legion lock timeout.
        observations = new Map(await Promise.all(active.map(async launch =>
          [launch.taskId, { claimId: launch.claimId, outcome: await this.dispatchDagNode(launch) }] as const
        )));
      }
    } finally {
      for (const launch of active) activeLaunches.delete(launch.claimId);
    }
  }

  async completeWorkerTask(
    legionId: string, memberName: string, task: TaskRecord, reservationId?: string
  ): Promise<void> {
    if (task.status === "running") return;
    const home = this.getHome();
    if (loadLegion(legionId, home)?.kind === "wargame") {
      await this.reconcileWargame(legionId, { memberName, task });
      return;
    }
    const dag = loadDag(legionId, home);
    if (dag?.nodes.some(node => node.memberName === memberName && node.taskId === task.taskId)) {
      await this.reconcileDag(legionId, task);
      return;
    }

    const event = await this.withLegionLock(legionId, async () => {
      const legion = loadLegion(legionId, home);
      if (!legion) return;
      const members = loadMembers(legionId, home);
      const idx = members.findIndex((m) => m.name === memberName);
      if (idx === -1) return;
      const current = members[idx]!;
      if (handoffInProgress(current) || current.status === "killed" ||
          (reservationId !== undefined && current.reservationId !== reservationId)) return;
      // Detached supervisors can finish before run/resume returns. Only the owner
      // of this pending launch may supply its first task ID.
      if (current.status === "working" && !current.currentTaskId) {
        if (current.reservationId !== reservationId || current.taskIds.includes(task.taskId)) return;
      } else if ((current.currentTaskId ?? current.lastTaskId) !== task.taskId) return;
      if (current.status === "waiting_for_human") {
        // A delayed completion can repair a missing record but cannot lift a hold.
        if (legion.status === "active" && current.lastTaskId === task.taskId && !getHumanTakeover(task.taskId, home)) {
          const prompt = classifyHumanIntervention(task, { marshaiHome: home });
          if (prompt.waitingForHuman) await persistPromptTakeover(task.taskId, prompt.tier, home);
        }
        return;
      }
      // An interrupt can deliver its cancellation after the replacement has already settled.
      if (current.currentTaskId !== task.taskId && current.taskIds.includes(task.taskId) &&
          (current.dagNodeId || getHumanTakeover(task.taskId, home)?.status === "resumed")) return;
      const now = new Date().toISOString();
      let promptNotice: string | undefined;
      const prompt = completionIntervention(task, home, legion.status);
      if (prompt) {
        if (legion.status === "active") await persistPromptTakeover(task.taskId, prompt.tier, home);
        if (getHumanTakeover(task.taskId, home)?.status !== "resumed") {
          promptNotice = `@coordinator Task ${task.taskId} is waiting for human input (${prompt.reasonCode}). ${prompt.remediation.message}`;
        }
      }
      const nextStatus: LegionMember["status"] =
        promptNotice ? "waiting_for_human" : task.status === "completed" && task.sessionId ? "waiting" : "stopped";
      const consumedPendingHandoff =
        current.status === "working" &&
        current.pendingHandoff !== undefined &&
        (!current.executor || task.executor === current.executor);
      const updated: LegionMember = {
        ...current,
        status: nextStatus,
        currentTaskId: undefined,
        lastTaskId: task.taskId,
        taskIds: current.taskIds.includes(task.taskId) ? current.taskIds : [...current.taskIds, task.taskId],
        sessionId: task.sessionId ?? current.sessionId,
        worktreePath: task.worktreePath ?? current.worktreePath,
        ...(consumedPendingHandoff ? { pendingHandoff: undefined } : {}),
        updatedAt: now,
        lastSeenAt: now,
      };
      members[idx] = updated;
      saveMembers(legionId, members, home);
      if (this.hasWorkerPostedDoneDuringTask(legionId, memberName, task, home)) return;
      // Publishing under the same lock keeps a replacement from inheriting the
      // previous worker's lastPostedSeq or triggering wakes on its behalf.
      return this.appendMessageLocked(legion, {
        legionId,
        author: memberName,
        text: promptNotice ?? formatTaskOutcomeSnippet(task),
        channel: this.resolveMemberPostChannel(legion, updated),
        kind: promptNotice ? "takeover" : task.status === "timed_out" ? "stall" : "completion",
        taskId: task.taskId,
      }, promptNotice ? undefined : taskOutcomeTag(task));
    });

    if (event) await this.publishBoardEvent(event, event.message.kind !== "takeover", true);
  }

  private attachCompletionWatcher(
    legionId: string,
    memberName: string,
    taskId: string,
    reservationId?: string
  ): void {
    const promise = (async () => {
      try {
        const task = await this.runner.awaitCompletion(taskId);
        if (!task) throw new Error(`Task not found: ${taskId}`);
        await this.completeWorkerTask(legionId, memberName, task, reservationId);
      } catch (err) {
        console.error(
          `[marshai-legion] completion watcher error (${legionId}/${memberName}/${taskId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    })();

    this.watchers.add(promise);
    void promise.finally(() => {
      this.watchers.delete(promise);
    });
  }

  /** Awaits all active in-process background task completion watchers (useful for tests/shutdown). */
  async flushBackgroundWatchers(): Promise<void> {
    while (this.watchers.size > 0) {
      await Promise.all([...this.watchers]);
    }
  }

  async addWorker(params: AddWorkerParams): Promise<{
    legion: LegionRecord;
    added: LegionMember[];
    briefMessages: LegionBoardMessage[];
    tasks: TaskRecord[];
    outcomes?: WorkerLaunchOutcome[];
  }> {
    const home = this.getHome();
    const legion = this.requireMission(params.legionId);
    const baseName = validateMemberName(params.name);
    const role: LegionMemberRole = params.role ?? "worker";
    if (role === "candidate") throw new Error("Candidates require a Wargame.");
    const workspaceMode: LegionWorkspaceMode = params.workspace ?? "inherit";
    const targetCwd = params.cwd ? path.resolve(params.cwd) : legion.cwd;
    const cfg = loadConfig(this.getConfigPath(), this.getHome());

    const forkContext = params.fork
      ? this.buildForkContext(params.legionId, params.fork)
      : undefined;

    const specs: Array<{ name: string; slice?: string; brief: string }> = [];
    if (params.tasks && params.tasks.length > 0) {
      params.tasks.forEach((slice, i) => {
        const name = validateMemberName(`${baseName}-${i + 1}`);
        specs.push({
          name,
          slice,
          brief: `${params.brief}\n\nAssigned slice: ${slice}`,
        });
      });
    } else if (params.n && params.n > 1) {
      for (let i = 1; i <= params.n; i += 1) {
        const name = validateMemberName(`${baseName}-${i}`);
        specs.push({ name, brief: params.brief });
      }
    } else {
      specs.push({ name: baseName, brief: params.brief });
    }

    const executorName = params.executor ?? cfg.defaultExecutor;
    const profile = cfg.executors[executorName];
    const now = new Date().toISOString();
    const added: LegionMember[] = [];
    const briefMessages: LegionBoardMessage[] = [];
    const tasks: TaskRecord[] = [];
    const channels = new Set(["main", ...(params.channels ?? []).map(validateChannelName)]);
    const primaryChannel = [...channels].find(c => c !== "main") ?? "main";

    const preparedSpecs = specs.map((spec) => {
      const reservationId = crypto.randomUUID();
      const worktreeBranch =
        workspaceMode === "branch" ? buildBranchNameForMember(spec.name) : undefined;
      const member: LegionMember = {
        name: spec.name,
        reservationId,
        role,
        status: "working",
        executor: executorName,
        adapter: profile?.adapter,
        model: params.model ?? profile?.model,
        effort: params.effort ?? profile?.effort,
        sandbox: params.sandbox ?? profile?.sandbox,
        cwd: targetCwd,
        workspaceMode,
        ...(worktreeBranch ? { worktreeBranch } : {}),
        primaryChannel,
        forkedFrom: params.fork,
        taskIds: [],
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
        autoWakeHops: 0,
        brief: spec.brief,
        silentThresholdMs: params.silentThresholdMs,
        statusNote: params.statusNote,
        ...(spec.slice ? { slice: spec.slice } : {}),
      };
      return { spec, worktreeBranch, member, reservationId };
    });

    // Atomically validate duplicate names, reserve member slots, update channels, and post briefs under lock before spawning.
    const reservedBriefs = new Map<string, LegionBoardMessage>();
    await this.withLegionLock(params.legionId, () => {
      const freshLegion = this.requireMission(params.legionId);
      if (freshLegion.status !== "active") throw new Error("Cannot add workers to a finished mission.");
      const freshMembers = loadMembers(params.legionId, home);
      const dag = loadDag(params.legionId, home);
      for (const { spec } of preparedSpecs) {
        if (dag?.nodes.some(node => node.memberName === spec.name) ||
            freshMembers.some((m) => m.name === spec.name && m.status !== "killed")) {
          throw new Error(`Legion member "${spec.name}" already exists in "${params.legionId}".`);
        }
      }
      for (const name of channels) {
        let channel = freshLegion.channels.find(c => c.name === name);
        if (!channel) {
          channel = { name, createdAt: now, members: [] };
          freshLegion.channels.push(channel);
        }
        for (const { spec } of preparedSpecs) {
          if (!channel.members.includes(spec.name)) channel.members.push(spec.name);
        }
      }
      for (const { spec, member } of preparedSpecs) {
        const idx = freshMembers.findIndex((m) => m.name === spec.name);
        if (idx >= 0) {
          freshMembers[idx] = member;
        } else {
          freshMembers.push(member);
        }
        const briefMsg = appendBoardMessage(
          params.legionId,
          {
            author: "coordinator",
            channel: primaryChannel,
            text: `@${spec.name} ${spec.brief}`,
            mentions: [spec.name],
            channelMentions: [],
            citations: [],
            tags: [],
            screenshots: [],
            timestamp: now,
            kind: "brief",
          },
          home
        );
        reservedBriefs.set(spec.name, briefMsg);
      }
      saveMembers(params.legionId, freshMembers, home);
      this.touchLegion(freshLegion);
    });

    const results = await Promise.all(
      preparedSpecs.map(async ({ spec, worktreeBranch, member, reservationId }) => {
        const briefMsg = reservedBriefs.get(spec.name)!;
        let task: TaskRecord;
        let taskLinkStarted = false;
        try {
          task = await this.runner.run({
            cwd: targetCwd,
            prompt: this.buildWorkerPrompt({
              legion,
              member,
              brief: spec.brief,
              forkContext,
            }),
            executor: executorName,
            model: params.model,
            effort: params.effort,
            sandbox: params.sandbox,
            worktree: workspaceMode === "share" || workspaceMode === "branch",
            worktreeBranch,
            waitMs: params.waitMs ?? 0,
            onProgress: ({ taskId }) => {
              // A foreground run emits its ID before waiting. Timer ticks aren't worker activity.
              if (taskLinkStarted) return;
              taskLinkStarted = true;
              void this.withLegionLock(params.legionId, () => {
                const members = loadMembers(params.legionId, home);
                const pending = members.find((m) => m.name === spec.name);
                if (
                  pending?.status !== "working" ||
                  pending.reservationId !== reservationId ||
                  pending.currentTaskId
                ) return;
                pending.currentTaskId = taskId;
                saveMembers(params.legionId, members, home);
              }).catch((err) => {
                taskLinkStarted = false;
                console.error(`[marshai-legion] could not link running task ${taskId}:`, err);
              });
            },
            timeoutMs: params.timeoutMs,
            legionContext: {
              commander: this.getCommander?.() ?? legion.commander,
              legionId: legion.legionId,
              memberName: member.name,
              primaryChannel,
              reservationId,
              onSupervisorExit: id => this.notifySupervisorCompletion(legion.legionId, id),
            },
          });
        } catch (err) {
          await this.withLegionLock(params.legionId, () => {
            const freshMembers = loadMembers(params.legionId, home);
            const idx = freshMembers.findIndex(m => m.name === spec.name && m.reservationId === reservationId);
            if (idx < 0 || freshMembers[idx]!.taskIds.length) return;
            const freshLegion = this.requireMission(params.legionId);
            for (const channel of freshLegion.channels) {
              channel.members = channel.members.filter(name => name !== spec.name);
            }
            freshMembers.splice(idx, 1);
            saveMembers(params.legionId, freshMembers, home);
            this.touchLegion(freshLegion);
          });
          if (preparedSpecs.length === 1) throw err;
          const error = err instanceof Error ? err.message : String(err);
          return { failure: { name: spec.name, status: "failed" as const, error } };
        }

        if (task.status !== "running" && classifyHumanIntervention(task, { marshaiHome: home }).waitingForHuman) {
          await this.completeWorkerTask(params.legionId, member.name, task, reservationId);
          const observed = observeWorkerLaunch(loadMembers(params.legionId, home), spec.name, reservationId, task.taskId);
          member = observed?.member ?? { ...member, status: "killed" };
          return { member, briefMsg, task };
        }

        let killedDuringSpawn = false;
        const immediateEvent = await this.withLegionLock(params.legionId, () => {
          const freshMembers = loadMembers(params.legionId, home);
          const observed = observeWorkerLaunch(freshMembers, spec.name, reservationId, task.taskId);
          if (!observed) {
            killedDuringSpawn = true;
            return;
          }
          // A Commander may configure the reserved worker while run() is still pending.
          member = observed.member;
          if (observed.linked || handoffInProgress(member)) return;
          member.currentTaskId = task.status === "running" ? task.taskId : undefined;
          member.lastTaskId = task.taskId;
          member.sessionId = task.sessionId;
          member.worktreePath = task.worktreePath;
          member.taskIds.push(task.taskId);
          if (task.status !== "running") {
            member.status = task.status === "completed" && task.sessionId ? "waiting" : "stopped";
          }
          saveMembers(params.legionId, freshMembers, home);
          if (!task.detached && task.status !== "running" &&
              !this.hasWorkerPostedDoneDuringTask(params.legionId, member.name, task, home)) {
            const immediateLegion = this.requireLegion(params.legionId);
            const immediateMsg = appendBoardMessage(
              params.legionId,
              {
                author: member.name,
                channel: primaryChannel,
                text: formatTaskOutcomeSnippet(task),
                mentions: [],
                channelMentions: [],
                citations: [],
                tags: [taskOutcomeTag(task)],
                screenshots: [],
                taskId: task.taskId,
                timestamp: new Date().toISOString(),
                kind: task.status === "timed_out" ? "stall" : "completion",
              },
              home
            );
            return { legion: immediateLegion, message: immediateMsg, recipients: [] };
          }
        });

        if (killedDuringSpawn) {
          if (task.status === "running" && this.runner.isActive(task.taskId)) {
            await this.runner.cancel(task.taskId).catch(() => undefined);
          }
          return { member: { ...member, status: "killed" as const }, briefMsg, task };
        }

        if (task.status === "running" && !task.detached && member.currentTaskId === task.taskId) {
          this.attachCompletionWatcher(params.legionId, member.name, task.taskId, reservationId);
        } else if (immediateEvent) {
          this.emitBoardEvent(immediateEvent);
        }

        return { member, briefMsg, task };
      })
    );

    const outcomes: WorkerLaunchOutcome[] = [];
    for (const r of results) {
      if (r.failure) {
        outcomes.push(r.failure);
        continue;
      }
      added.push(r.member);
      briefMessages.push(r.briefMsg);
      tasks.push(r.task);
      outcomes.push({
        name: r.member.name, status: r.member.status === "killed" ? "killed" : "launched", taskId: r.task.taskId,
      });
    }

    if (!added.length) {
      const failures = outcomes.filter(outcome => outcome.status === "failed");
      throw new Error(failures.map(({ name, error }) => `${name}: ${error}`).join("\n"));
    }

    const updatedLegion = this.requireLegion(params.legionId);
    if (role === "monitor" && updatedLegion.status === "active" && added.some(m => m.status !== "killed")) {
      this.startStallMonitor(params.legionId, {
        intervalMs: legion.monitorIntervalMs,
      });
    }

    return { legion: updatedLegion, added, briefMessages, tasks, ...(outcomes.length > 1 && { outcomes }) };
  }

  async configureMember(params: {
    legionId: string;
    name: string;
    silentThresholdMs?: number | null;
    statusNote?: string | null;
  }): Promise<{ member: LegionMember }> {
    this.assertCommanderAllowed();
    if (this.getSessionContext().role !== "commander") {
      throw new Error("Only the Commander can configure legion members.");
    }
    const name = validateMemberName(params.name);
    if (params.silentThresholdMs === undefined && params.statusNote === undefined) {
      throw new Error('Specify "silent_threshold_ms" or "status_note".');
    }
    const home = this.getHome();
    return this.withLegionLock(params.legionId, () => {
      const legion = this.requireMission(params.legionId);
      const members = loadMembers(params.legionId, home);
      const member = members.find((m) => m.name === name);
      if (!member) throw new Error(`Legion member "${name}" not found.`);
      if (
        legion.status !== "active" ||
        member.role === "coordinator" ||
        (member.status !== "working" && member.status !== "waiting")
      ) {
        throw new Error("Only working or waiting workers in an active legion can be configured.");
      }
      // Commander edits are not worker activity. Preserve both silence clocks.
      if (params.silentThresholdMs !== undefined) {
        member.silentThresholdMs = params.silentThresholdMs ?? undefined;
      }
      if (params.statusNote !== undefined) member.statusNote = params.statusNote ?? undefined;
      saveMembers(params.legionId, members, home);
      this.touchLegion(legion);
      return { member };
    });
  }

  private async controlMember<T extends {
    task?: TaskRecord; takeover?: HumanTakeoverRecord; warning?: string;
  }>(
    params: { legionId: string; name: string; continueRun?: boolean; targetTaskId?: string },
    action: "take_over" | "resume_takeover" | "steer",
    execute: (taskId: string, context: LegionRunContext, status: LegionRecord["status"]) => Promise<T>
  ): Promise<T & { member: LegionMember; message: LegionBoardMessage }> {
    this.assertCommanderAllowed();
    if (this.getSessionContext().role !== "commander") {
      throw new Error("Only the Commander can take over, resume or steer a mission member.");
    }
    const { legionId } = params;
    const name = validateMemberName(params.name);
    const home = this.getHome();
    const claimId = crypto.randomUUID();
    // Interrupts drain output and continuations can wait for a full run. Reserve only
    // this member so the Legion lock stays available to other workers and supervisors.
    const { taskId, channel, commander, status } = await this.withLegionLock(legionId, () => {
      const legion = this.requireMission(legionId);
      if (legion.status !== "active" && !(action === "resume_takeover" && params.continueRun === false)) {
        if (action === "resume_takeover") {
          throw new Error(
            "Cannot run workers in a finished mission. Pass --no-continue (or continue_run=false) to release the takeover."
          );
        }
        throw new Error("Cannot run workers in a finished mission.");
      }
      const members = loadMembers(legionId, home);
      const member = members.find(entry => entry.name === name);
      if (!member) throw new Error(`Legion member "${name}" not found.`);
      if (member.role === "coordinator" || member.status === "killed") {
        throw new Error("Cannot control the coordinator or a killed member.");
      }
      if (handoffInProgress(member) || (member.status === "working" && !member.currentTaskId)) {
        throw new Error("Member launch or handoff in progress.");
      }
      let taskId = member.currentTaskId ?? member.lastTaskId;
      if (action === "take_over" && params.targetTaskId) {
        if (member.currentTaskId !== params.targetTaskId &&
            member.lastTaskId !== params.targetTaskId &&
            !member.taskIds.includes(params.targetTaskId)) {
          throw new Error(`Task "${params.targetTaskId}" does not belong to member "${name}".`);
        }
        taskId = params.targetTaskId;
      } else if (action === "resume_takeover") {
        const activeList = activeMemberTakeovers(member, home, legion);
        const active = params.targetTaskId
          ? activeList.find(record => record.taskId === params.targetTaskId)
          : activeList[0];
        if (!active) throw new Error(`No active takeover for "${name}".`);
        const other = activeList.some(record => record.taskId !== active.taskId);
        if ((other || (member.currentTaskId && member.currentTaskId !== active.taskId)) && params.continueRun !== false) {
          throw new Error("Resolve outstanding takeovers without starting another run first.");
        }
        taskId = active.taskId;
      } else if (action === "steer") {
        if (blockedByHuman(member, home, "dispatch", legion)) throw new Error("Resume the human takeover before steering.");
        if (member.status !== "working" || !member.currentTaskId) {
          throw new Error("Steering requires a running member with a current task.");
        }
      }
      if (!taskId) throw new Error(`Member "${name}" has no task to control.`);
      const { pid, startedAt } = captureCurrentProcessIdentity();
      member.handoffOwner = { claimId, pid, pidStartedAt: startedAt, threadId };
      saveMembers(legionId, members, home);
      activeLaunches.add(claimId);
      return { taskId, channel: this.resolveMemberPostChannel(legion, member), commander: legion.commander, status: legion.status };
    });

    try {
      const result = await execute(taskId, {
        commander: this.getCommander?.() ?? commander,
        legionId, memberName: name, primaryChannel: channel,
        onSupervisorExit: id => this.notifySupervisorCompletion(legionId, id),
      }, status);
      const { task, member } = await this.withLegionLock(legionId, () => {
        const legion = this.requireMission(legionId);
        const members = loadMembers(legionId, home);
        const member = members.find(entry => entry.name === name);
        if (!member || member.handoffOwner?.claimId !== claimId || member.status === "killed") {
          throw new Error(`Lost handoff claim for "${name}".`);
        }
        delete member.handoffOwner;
        const now = new Date().toISOString();
        // A fast detached supervisor can settle before the Commander gets its launch result.
        let task = result.task;
        if (task?.status === "running") {
          const stored = loadTask(task.taskId, home);
          if (stored && stored.status !== "running") task = stored;
        }
        if (task) {
          member.status = "working";
          member.currentTaskId = task.taskId;
          member.lastTaskId = task.taskId;
          member.sessionId = task.sessionId;
          member.worktreePath = task.worktreePath ?? member.worktreePath;
          if (member.dagNodeId && task.taskId !== taskId) {
            const dag = loadDag(legionId, home);
            const node = dag?.nodes.find(entry => entry.id === member.dagNodeId && entry.taskId === taskId);
            if (dag && node) {
              // A continuation replaces the execution, not the assignment or its checkout.
              Object.assign(node, {
                taskId: task.taskId, status: "running", dispatchOwner: undefined, completedAt: undefined,
                failureReason: undefined, lastResultStatus: undefined, summary: undefined,
              });
              dag.updatedAt = now;
              saveDag(legionId, dag, home);
            }
          }
        } else if (!member.currentTaskId || member.currentTaskId === taskId) {
          // Releasing a historical hold must not rewind the worker's latest session.
          const latestId = member.currentTaskId ?? member.lastTaskId ?? taskId;
          const latest = loadTask(latestId, home);
          member.currentTaskId = undefined;
          member.lastTaskId = latestId;
          member.sessionId = latest?.sessionId ?? member.sessionId;
          member.worktreePath = latest?.worktreePath ?? member.worktreePath;
          member.status = activeMemberTakeovers(member, home, legion).length ? "waiting_for_human"
            : member.sessionId ? "waiting" : "stopped";
        }
        for (const id of [taskId, task?.taskId]) {
          if (id && !member.taskIds.includes(id)) member.taskIds.push(id);
        }
        member.updatedAt = member.lastSeenAt = now;
        saveMembers(legionId, members, home);
        this.touchLegion(legion);
        return { member, task };
      });

      if (task?.status === "running") {
        if (!task.detached && task.taskId !== taskId) this.attachCompletionWatcher(legionId, name, task.taskId);
      } else if (task) {
        await this.completeWorkerTask(legionId, name, task);
      } else if (member.dagNodeId && action === "take_over") {
        await this.reconcileDag(legionId);
      }
      const note = action === "steer" ? `Steered ${name}.`
        : action === "take_over" ? `Human takeover for ${name} (${result.takeover?.tier}).`
        : `Human takeover resolved for ${name}${task ? " and work continued" : " without continuing"}.`;
      const { message } = await this.postMessageInternal({
        legionId, channel, author: "coordinator", text: [note, result.warning].filter(Boolean).join("\n"),
        kind: action === "steer" ? "system" : "takeover", taskId: task?.taskId ?? taskId, wake: false,
      });
      const latest = loadMembers(legionId, home).find(entry => entry.name === name) ?? member;
      return { ...result, ...(task && { task }), member: latest, message };
    } catch (err) {
      const interrupted = await this.withLegionLock(legionId, () => {
        const members = loadMembers(legionId, home);
        const member = members.find(entry => entry.name === name);
        if (member?.handoffOwner?.claimId !== claimId) return;
        delete member.handoffOwner;
        const prior = loadTask(taskId, home);
        // A spawn can fail after the takeover was durably released.
        if (member.status === "waiting_for_human" && getHumanTakeover(taskId, home)?.status === "resumed" &&
            !activeMemberTakeovers(member, home, this.requireMission(legionId)).length) {
          member.status = prior?.sessionId ? "waiting" : "stopped";
        }
        saveMembers(legionId, members, home);
        if (member.currentTaskId === taskId && prior?.status !== "running") return prior;
      });
      if (interrupted) await this.completeWorkerTask(legionId, name, interrupted);
      throw err;
    } finally {
      activeLaunches.delete(claimId);
    }
  }

  private findMissionMemberForTask(taskId: string): { legion: LegionRecord; member: LegionMember } | null {
    const home = this.getHome();
    const safeId = assertSafeTaskId(taskId);
    const task = loadTask(safeId, home);
    if (!task?.legionId) return null;
    let legion: LegionRecord | null;
    try {
      legion = loadLegion(task.legionId, home);
    } catch {
      return null;
    }
    if (!legion || legion.kind === "wargame") return null;
    const member = loadMembers(legion.legionId, home).find(
      entry => entry.role !== "coordinator" && entry.status !== "killed" &&
        (entry.currentTaskId === safeId || entry.lastTaskId === safeId || entry.taskIds.includes(safeId))
    );
    return member ? { legion, member } : null;
  }

  async takeOverTask(params: {
    taskId: string; tier?: HumanInterventionTier; reason?: string; runner?: TaskRunner;
  }): Promise<HumanTakeoverRecord | null> {
    const found = this.findMissionMemberForTask(params.taskId);
    if (!found || found.legion.status !== "active") return null;
    const res = await this.controlMember(
      { legionId: found.legion.legionId, name: found.member.name, targetTaskId: params.taskId },
      "take_over",
      async taskId => ({
        takeover: await startHumanTakeover({
          taskId, tier: params.tier ?? "deep_takeover", reason: params.reason,
          marshaiHome: this.getHome(), runner: params.runner ?? this.runner, syncLegion: false,
        }),
      })
    );
    return res.takeover;
  }

  async resumeTaskTakeover(params: {
    taskId: string; instruction?: string; runner?: TaskRunner; waitMs?: number; timeoutMs?: number;
  }): Promise<Awaited<ReturnType<typeof resumeHumanTakeover>> | null> {
    const found = this.findMissionMemberForTask(params.taskId);
    if (!found) return null;
    const home = this.getHome();
    const continueRun = Boolean(params.runner);
    if (found.legion.status === "finished" && !continueRun &&
        !activeMemberTakeovers(found.member, home, found.legion).some(r => r.taskId === params.taskId)) {
      return null;
    }
    const res = await this.controlMember(
      { legionId: found.legion.legionId, name: found.member.name, continueRun, targetTaskId: params.taskId },
      "resume_takeover",
      (taskId, legionContext, status) => {
        const task = loadTask(taskId, home);
        if (!task || !ownsMemberTask(task, { legionId: found.legion.legionId, status })) {
          throw new Error(`Task "${taskId}" does not belong to Legion "${found.legion.legionId}".`);
        }
        return resumeHumanTakeover({
          expectedTier: status === "finished" ? "deep_takeover" : undefined,
          taskId, instruction: params.instruction, waitMs: params.waitMs, timeoutMs: params.timeoutMs,
          marshaiHome: home, runner: params.runner, legionContext, syncLegion: false,
        });
      }
    );
    return {
      takeover: res.takeover,
      gitStatus: res.gitStatus,
      git_index_lock_detected: res.git_index_lock_detected,
      ...(res.warning !== undefined ? { warning: res.warning } : {}),
      ...(res.task ? { task: res.task } : {}),
    };
  }

  async takeOverMember(params: {
    legionId: string; name: string; tier?: HumanInterventionTier; reason?: string;
  }) {
    return this.controlMember(params, "take_over", async taskId => ({
      takeover: await startHumanTakeover({
        taskId, tier: params.tier ?? "deep_takeover", reason: params.reason,
        marshaiHome: this.getHome(), runner: this.runner, syncLegion: false,
      }),
    }));
  }

  async resumeMemberTakeover(params: {
    legionId: string; name: string; instruction?: string; continueRun?: boolean; waitMs?: number; timeoutMs?: number;
  }) {
    return this.controlMember(params, "resume_takeover", (taskId, legionContext, status) => {
      const home = this.getHome();
      const task = loadTask(taskId, home);
      if (!task || !ownsMemberTask(task, { legionId: params.legionId, status })) {
        throw new Error(`Task "${taskId}" does not belong to Legion "${params.legionId}".`);
      }
      return resumeHumanTakeover({
        expectedTier: status === "finished" ? "deep_takeover" : undefined,
        taskId, instruction: params.instruction, waitMs: params.waitMs ?? 0, timeoutMs: params.timeoutMs,
        marshaiHome: home, runner: params.continueRun === false ? undefined : this.runner, legionContext,
        syncLegion: false,
      });
    });
  }

  async steerMember(params: {
    legionId: string; name: string; instruction: string; waitMs?: number; timeoutMs?: number;
  }) {
    return this.controlMember(params, "steer", (taskId, legionContext) => this.runner.steer({
      taskId, instruction: params.instruction, waitMs: params.waitMs ?? 0, timeoutMs: params.timeoutMs, legionContext,
    }));
  }

  async switchModel(params: {
    legionId: string;
    name: string;
    executor?: string;
    model?: string;
    effort?: EffortLevel;
    wake?: boolean;
    failover?: boolean;
    reason?: string;
  }): Promise<{ member: LegionMember; message: LegionBoardMessage; woken: string[] }> {
    const home = this.getHome();
    let updated!: LegionMember;
    let postChannel = "main";
    let switchedCrossExecutor = false;
    let priorId: string | undefined;
    let replacementScope: string | undefined;
    if (params.failover) {
      this.assertCommanderAllowed();
      if (params.executor) throw new Error("Choose an executor or failover.");
      this.requireMission(params.legionId);
      priorId = loadMembers(params.legionId, home).find(m => m.name === params.name)?.lastTaskId;
      const replacement = await this.quotaReplacement(priorId ? loadTask(priorId, home) : null);
      replacementScope = replacement.scope;
      params = { ...params, executor: replacement.name };
    }

    await this.withLegionLock(params.legionId, () => {
      const legion = this.requireMission(params.legionId);
      const members = loadMembers(params.legionId, home);
      const idx = members.findIndex((m) => m.name === params.name);
      if (idx === -1) {
        throw new Error(`Legion member "${params.name}" not found in "${params.legionId}".`);
      }
      const current = members[idx]!;
      if (current.status === "killed") {
        throw new Error(`Cannot switch model for killed member "${params.name}".`);
      }
      if (blockedByHuman(current, home, "switch", legion)) {
        throw new Error("Resume the human takeover before switching models.");
      }
      if (current.status === "working" || handoffInProgress(current)) {
        throw new Error(
          `Cannot switch model while "${params.name}" is actively working (${current.currentTaskId ?? "active task"}). Wait for it to settle or cancel/kill first.`
        );
      }
      const cfg = loadConfig(this.getConfigPath(), this.getHome());
      if (priorId && current.lastTaskId !== priorId) throw new Error("Member changed during failover.");
      const nextExecutor = params.executor ?? current.executor;
      const nextProfile = nextExecutor ? cfg.executors[nextExecutor] : undefined;
      if (params.executor !== undefined) {
        if (!nextProfile) {
          throw new Error(
            `Unknown executor "${params.executor}". Configured executors: ${Object.keys(cfg.executors).join(", ")}.`
          );
        }
        if (!nextProfile.enabled) {
          throw new Error(`Executor "${params.executor}" is disabled in MarshAI config.`);
        }
      }
      if (replacementScope && (!nextProfile || accountScope(nextProfile) !== replacementScope)) {
        throw new Error("Executor changed during failover.");
      }
      const nextAdapter = nextProfile?.adapter ?? current.adapter;
      switchedCrossExecutor =
        Boolean(nextExecutor && current.executor && nextExecutor !== current.executor) ||
        Boolean(nextAdapter && current.adapter && nextAdapter !== current.adapter);

      const now = new Date().toISOString();
      const handoff = switchedCrossExecutor
        ? this.buildHandoffContext(params.legionId, current, home)
        : current.pendingHandoff;

      updated = {
        ...current,
        executor: nextExecutor,
        adapter: nextAdapter,
        // On cross-executor switch, adopt the target profile's defaults instead of leaking incompatible model/effort from the prior adapter.
        model:
          params.model !== undefined
            ? params.model
            : switchedCrossExecutor
              ? nextProfile?.model
              : current.model,
        effort:
          params.effort !== undefined
            ? params.effort
            : switchedCrossExecutor
              ? nextProfile?.effort
              : current.effort,
        sandbox: switchedCrossExecutor && !params.failover
          ? nextProfile?.sandbox ?? current.sandbox
          : current.sandbox,
        // Preserve session identity on same-executor switch; clear incompatible session & attach handoff on cross-adapter switch.
        sessionId: switchedCrossExecutor ? undefined : current.sessionId,
        lastTaskId: current.lastTaskId,
        pendingHandoff: handoff,
        updatedAt: now,
      };
      if (switchedCrossExecutor && nextProfile) {
        (updated as ScopedAssignment).expectedProfileScope = accountScope(nextProfile, "assignment");
      }
      members[idx] = updated;
      saveMembers(params.legionId, members, home);
      postChannel = this.resolveMemberPostChannel(legion, updated);
      this.touchLegion(legion);
    });

    const desc = [
      updated.executor ? `executor=${updated.executor}` : null,
      updated.model ? `model=${updated.model}` : null,
      updated.effort ? `effort=${updated.effort}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    const reasonSuffix = params.reason?.trim() ? ` Reason: ${params.reason.trim()}` : "";
    const handoffNote = switchedCrossExecutor
      ? " (cross-adapter handoff context prepared)"
      : "";
    const text = `@${updated.name} switched configuration (${desc})${handoffNote}.${reasonSuffix}`;

    const posted = await this.postMessageInternal({
      legionId: params.legionId,
      author: "coordinator",
      channel: postChannel,
      text,
      kind: "model_switch",
      wake: params.wake === true,
    });
    const woken = await posted.wakePromise;
    const latestMember =
      woken.length > 0
        ? loadMembers(params.legionId, home).find((m) => m.name === params.name) ?? updated
        : updated;
    return { member: latestMember, message: posted.message, woken };
  }

  async killMember(params: {
    legionId: string;
    name: string;
    force?: boolean;
  }): Promise<{
    member: LegionMember;
    cancelled: boolean;
    worktreeCleaned: boolean;
    worktreePreservedReason?: string;
    message: LegionBoardMessage;
  }> {
    const home = this.getHome();
    const now = new Date().toISOString();
    let activeTaskId: string | undefined;
    let worktreePath: string | null | undefined;
    let memberCwd = "";
    let updated!: LegionMember;

    // Atomically validate dirty-worktree guard & mark status="killed" BEFORE cancel/cleanup so completion watchers cannot race or post spurious messages.
    await this.withLegionLock(params.legionId, () => {
      const freshLegion = this.requireMission(params.legionId);
      const freshMembers = loadMembers(params.legionId, home);
      const idx = freshMembers.findIndex((m) => m.name === params.name);
      if (idx === -1) {
        throw new Error(`Legion member "${params.name}" not found in "${params.legionId}".`);
      }
      const current = freshMembers[idx]!;
      if (handoffInProgress(current)) throw new Error("Member handoff in progress.");
      if (current.worktreePath && fs.existsSync(current.worktreePath)) {
        const role = activeWorktreeLease(current.worktreePath, home);
        if (role && role !== "agent") throw new WorktreeLeaseConflictError(role);
      }
      if (current.worktreePath && !params.force) {
        const dirtiness = inspectWorktreeDirtiness(current.worktreePath);
        if (dirtiness.state === "dirty") {
          throw new Error(
            `Refusing to kill "${params.name}": managed worktree "${current.worktreePath}" has uncommitted changes. Commit/stash them or pass force=true.`
          );
        }
        if (dirtiness.state === "unknown") {
          throw new Error(
            `Refusing to kill "${params.name}": unable to verify whether managed worktree "${current.worktreePath}" is clean (${dirtiness.reason}). Inspect it or pass force=true.`
          );
        }
      }
      activeTaskId = current.currentTaskId;
      worktreePath = current.worktreePath;
      memberCwd = current.cwd || freshLegion.cwd;
      updated = {
        ...current,
        status: "killed",
        currentTaskId: undefined,
        updatedAt: now,
        lastSeenAt: now,
      };
      freshMembers[idx] = updated;
      saveMembers(params.legionId, freshMembers, home);
      this.touchLegion(freshLegion);
    });

    let cancelled = false;
    let taskStillRunning = false;
    if (activeTaskId) {
      try {
        const res = await this.runner.cancel(activeTaskId);
        cancelled = res.signalSent || res.task.status === "cancelled";
        taskStillRunning = res.task.status === "running";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Fail closed on non-missing errors so a live process's worktree is never deleted under it.
        if (!/Task not found:/i.test(msg)) {
          taskStillRunning = true;
        }
      }
    }

    let worktreeCleaned = false;
    let worktreePreservedReason: string | undefined;
    // Only remove the managed worktree once the active process has actually exited.
    if (
      worktreePath &&
      !taskStillRunning &&
      (!activeTaskId || !this.runner.isActive(activeTaskId))
    ) {
      const verifyCleanForRemoval = (targetPath: string): boolean => {
        if (params.force) return true;
        const dirtiness = inspectWorktreeDirtiness(targetPath);
        if (dirtiness.state === "dirty") {
          worktreePreservedReason = "managed worktree has uncommitted changes";
          return false;
        }
        if (dirtiness.state === "unknown") {
          worktreePreservedReason = `unable to verify worktree cleanliness (${dirtiness.reason})`;
          return false;
        }
        return dirtiness.state === "clean";
      };

      if (verifyCleanForRemoval(worktreePath)) {
        try {
          worktreeCleaned = removeManagedWorktreeSafe(worktreePath, memberCwd, home, {
            beforeRemove: params.force ? undefined : verifyCleanForRemoval,
          });
        } catch (err) {
          console.error(
            `[marshai-legion] failed to clean worktree for @${params.name}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
      if (worktreePreservedReason) {
        console.error(
          `[marshai-legion] preserving managed worktree "${worktreePath}" for @${params.name}: ${worktreePreservedReason}`
        );
      }
    }

    let message!: LegionBoardMessage;
    await this.withLegionLock(params.legionId, () => {
      const freshLegion = this.requireMission(params.legionId);
      if (worktreeCleaned) {
        const freshMembers = loadMembers(params.legionId, home);
        const idx = freshMembers.findIndex(m => m.name === params.name && m.status === "killed" &&
          m.reservationId === updated.reservationId && m.worktreePath === worktreePath);
        updated = {
          ...(freshMembers[idx] ?? updated),
          worktreePath: null,
          updatedAt: new Date().toISOString(),
        };
        if (idx >= 0) {
          freshMembers[idx] = updated;
          saveMembers(params.legionId, freshMembers, home);
        }
      }
      const details = [
        cancelled ? "active task cancelled" : null,
        worktreeCleaned ? "worktree removed" : null,
        worktreePreservedReason ? `worktree preserved: ${worktreePreservedReason}` : null,
      ].filter(Boolean);
      message = appendBoardMessage(
        params.legionId,
        {
          author: "coordinator",
          channel: "main",
          text: `Member @${updated.name} killed${details.length ? ` (${details.join(", ")})` : ""}.`,
          mentions: [updated.name],
          channelMentions: [],
          citations: [],
          tags: [],
          screenshots: [],
          timestamp: now,
          kind: "system",
        },
        home
      );
      this.touchLegion(freshLegion);
    });
    return {
      member: updated,
      cancelled,
      worktreeCleaned,
      ...(worktreePreservedReason ? { worktreePreservedReason } : {}),
      message,
    };
  }

  manageChannel(params: ManageChannelParams): {
    channels: LegionChannelRecord[];
    channel?: LegionChannelRecord;
  } {
    const home = this.getHome();
    if (params.action === "list") {
      const legion = this.requireMission(params.legionId);
      return { channels: legion.channels.map((c) => ({ ...c, members: [...c.members] })) };
    }
    return withLegionFileLockSync(
      params.legionId,
      () => {
        const legion = this.requireMission(params.legionId);
        const channels = legion.channels.map((c) => ({ ...c, members: [...c.members] }));
        const now = new Date().toISOString();
        if (!params.name) {
          throw new Error(`Channel action "${params.action}" requires "name".`);
        }
        const name = validateChannelName(params.name);

        if (params.action === "create") {
          if (channels.some((c) => c.name === name)) {
            throw new Error(`Channel "${name}" already exists.`);
          }
          const created: LegionChannelRecord = {
            name,
            ...(params.description ? { description: params.description } : {}),
            createdAt: now,
            members: params.member ? [params.member] : [],
          };
          channels.push(created);
          saveLegion({ ...legion, channels, updatedAt: now }, home);
          return { channels, channel: created };
        }

        const ch = channels.find((c) => c.name === name);
        if (!ch) {
          throw new Error(`Channel "${name}" not found.`);
        }

        if (params.action === "archive") {
          if (name === "main") {
            throw new Error('Cannot archive default channel "main".');
          }
          ch.archived = true;
        } else if (params.action === "subscribe") {
          if (!params.member) throw new Error('Channel "subscribe" requires "member".');
          if (!ch.members.includes(params.member)) ch.members.push(params.member);
        } else if (params.action === "unsubscribe") {
          if (!params.member) throw new Error('Channel "unsubscribe" requires "member".');
          ch.members = ch.members.filter((m) => m !== params.member);
        }

        saveLegion({ ...legion, channels, updatedAt: now }, home);
        return { channels, channel: ch };
      },
      home
    );
  }

  updatePlan(params: {
    legionId: string;
    goal?: string;
    steps?: LegionPlanStep[];
    view?: Omit<LegionView, "updatedAt">;
  }): { plan: LegionPlan; view: LegionView | null; message: LegionBoardMessage } {
    const home = this.getHome();
    return withLegionFileLockSync(
      params.legionId,
      () => {
        const legion = this.requireMission(params.legionId);
        const now = new Date().toISOString();
        const existingPlan = loadPlan(params.legionId, home);
        const plan: LegionPlan = {
          goal: params.goal ?? existingPlan?.goal ?? legion.goal ?? legion.title,
          steps: params.steps ?? existingPlan?.steps ?? [],
          updatedAt: now,
        };
        savePlan(params.legionId, plan, home);

        let view: LegionView | null = loadView(params.legionId, home);
        if (params.view) {
          view = { ...params.view, updatedAt: now };
          saveView(params.legionId, view, home);
        }

        if (params.goal && params.goal !== legion.goal) {
          saveLegion({ ...legion, goal: params.goal, updatedAt: now }, home);
        } else {
          this.touchLegion(legion);
        }

        const done = plan.steps.filter((s) => s.status === "done").length;
        const message = appendBoardMessage(
          params.legionId,
          {
            author: "coordinator",
            channel: "main",
            text: `Plan updated: ${done}/${plan.steps.length} steps done — ${plan.goal}`,
            mentions: [],
            channelMentions: [],
            citations: [],
            tags: [],
            screenshots: [],
            timestamp: now,
            kind: "plan",
          },
          home
        );
        return { plan, view, message };
      },
      home
    );
  }

  private async postMessageInternal(
    params: PostMessageParams & { hopIncrement?: boolean }
  ): Promise<{
    message: LegionBoardMessage;
    recipients: string[];
    wakePromise: Promise<string[]>;
  }> {
    const event = await this.withLegionLock(params.legionId, () =>
      this.appendMessageLocked(this.requireLegion(params.legionId), params)
    );
    const wakePromise = this.publishBoardEvent(event, params.wake, params.hopIncrement);
    return { message: event.message, recipients: event.recipients, wakePromise };
  }

  private appendMessageLocked(legion: LegionRecord, params: PostMessageParams, outcomeTag?: LegionTag): LegionBoardEvent {
    const home = this.getHome();
    const channel = params.channel ? validateChannelName(params.channel) : "main";
    if (!legion.channels.some((c) => c.name === channel)) {
      throw new Error(`Unknown channel "${channel}" in legion "${params.legionId}".`);
    }
    const parsed = parseBoardMessage(params.text);
    if (legion.kind === "wargame" && params.author !== "coordinator" && params.author !== "system") {
      assertCandidateMentions(params.author, parsed.mentions, parsed.channelMentions);
    }
    assertNoMainChannelMention(parsed.channelMentions);

    const now = new Date().toISOString();
    const message = appendBoardMessage(
      params.legionId,
      {
        author: params.author,
        channel,
        text: params.text,
        mentions: parsed.mentions,
        channelMentions: parsed.channelMentions,
        citations: parsed.citations,
        tags: outcomeTag && outcomeTag !== "done" ? parsed.tags.filter(tag => tag !== "done") : parsed.tags,
        screenshots: parsed.screenshots,
        ...(params.taskId ? { taskId: params.taskId } : {}),
        timestamp: now,
        kind: params.kind ?? "message",
      },
      home
    );

    const members = loadMembers(params.legionId, home);
    const authorIdx = members.findIndex((m) => m.name === params.author);
    if (authorIdx >= 0) {
      members[authorIdx] = {
        ...members[authorIdx]!,
        lastPostedSeq: message.seq,
        lastSeenAt: now,
        updatedAt: now,
      };
      saveMembers(params.legionId, members, home);
    }

    const recipients = resolveMentionRecipients(
      parsed,
      members,
      legion.channels,
      params.author
    );
    this.touchLegion(legion);
    return { legion, message, recipients };
  }

  private publishBoardEvent(event: LegionBoardEvent, wake = true, hopIncrement = false): Promise<string[]> {
    this.emitBoardEvent(event);
    const { legion, message, recipients } = event;
    return legion.kind === "wargame" || !wake || recipients.length === 0
      ? Promise.resolve([])
      : this.wakeRecipients(legion, recipients, message, hopIncrement);
  }

  private async wakeRecipients(
    legion: LegionRecord,
    recipients: string[],
    trigger: LegionBoardMessage,
    hopIncrement: boolean
  ): Promise<string[]> {
    const home = this.getHome();
    const woken: string[] = [];

    for (const targetName of recipients) {
      // Atomically claim status="working" under lock BEFORE spawning to prevent duplicate wakes, concurrent switchModel, or resurrection.
      const claimed = await this.withLegionLock(legion.legionId, () => {
        const freshLegion = this.requireMission(legion.legionId);
        if (freshLegion.status !== "active") return;
        const members = loadMembers(legion.legionId, home);
        const idx = members.findIndex((m) => m.name === targetName);
        if (idx === -1) return;
        const member = members[idx]!;
        if (
          member.role === "coordinator" ||
          member.status === "killed" ||
          member.status === "working"
        ) {
          return;
        }
        if (member.dagNodeId && loadDag(legion.legionId, home)?.nodes.find(
          node => node.id === member.dagNodeId
        )?.status !== "completed") return;
        try {
          if (handoffInProgress(member) || blockedByHuman(member, home, "wake", freshLegion)) return;
        } catch (err) {
          console.error(`[marshai-legion] cannot verify worktree lease for @${targetName}: ${String(err)}`);
          return;
        }
        const nextHops = hopIncrement ? (member.autoWakeHops ?? 0) + 1 : 0;
        if (hopIncrement && nextHops > freshLegion.maxAutoWakeHops) {
          return;
        }
        const claimNow = new Date().toISOString();
        const reservationId = crypto.randomUUID();
        members[idx] = {
          ...member,
          reservationId,
          status: "working",
          autoWakeHops: nextHops,
          updatedAt: claimNow,
          lastSeenAt: claimNow,
        };
        saveMembers(legion.legionId, members, home);
        return { member, nextHops, reservationId };
      });

      if (!claimed) continue;
      const { member, nextHops, reservationId } = claimed;

      const wakePrompt = `[Board message #${trigger.seq} in #${trigger.channel} from @${trigger.author}]\n${trigger.text}`;
      const legionContext = {
        commander: this.getCommander?.() ?? legion.commander,
        legionId: legion.legionId,
        memberName: member.name,
        reservationId,
        primaryChannel: this.resolveMemberPostChannel(legion, member),
        onSupervisorExit: (id: string) => this.notifySupervisorCompletion(legion.legionId, id),
      };
      let task: TaskRecord | null = null;
      let consumedHandoff = false;

      try {
        if (member.sessionId && member.lastTaskId && !member.pendingHandoff) {
          const parentTask = loadTask(member.lastTaskId, home);
          const sameExecutor =
            !parentTask || !member.executor || parentTask.executor === member.executor;
          if (sameExecutor) {
            task = await this.runner.resume({
              prompt: wakePrompt,
              taskId: member.lastTaskId,
              sessionId: member.sessionId,
              cwd: member.worktreePath ?? member.cwd,
              executor: member.executor,
              model: member.model,
              effort: member.effort,
              waitMs: 0,
              legionContext,
            });
          }
        }
        if (!task) {
          const handoffContext =
            member.pendingHandoff ??
            (member.lastTaskId || member.brief
              ? this.buildHandoffContext(legion.legionId, member, home)
              : undefined);
          consumedHandoff = true;
          task = await this.runner.run({
            cwd: member.worktreePath ?? member.cwd,
            expectedProfileScope: (member as ScopedAssignment).expectedProfileScope,
            prompt: this.buildWorkerPrompt({
              legion,
              member,
              brief: wakePrompt,
              handoffContext,
            }),
            executor: member.executor,
            model: member.model,
            effort: member.effort,
            sandbox: member.sandbox,
            waitMs: 0,
            legionContext,
          });
        }
      } catch (err) {
        const blocked = err instanceof WorktreeLeaseConflictError;
        if (!blocked) {
          console.error(
            `[marshai-legion] failed to wake @${targetName}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
        await this.withLegionLock(legion.legionId, () => {
          const freshMembers = loadMembers(legion.legionId, home);
          const freshIdx = freshMembers.findIndex(m => m.name === targetName && m.reservationId === reservationId);
          if (freshIdx >= 0 && freshMembers[freshIdx]!.status === "working") {
            // A takeover can win after the preflight check but before TaskRunner acquires the lease.
            freshMembers[freshIdx] = {
              ...freshMembers[freshIdx]!,
              reservationId: member.reservationId,
              status: blocked ? member.status : "stopped",
              ...(blocked ? { autoWakeHops: member.autoWakeHops } : {}),
              currentTaskId: undefined,
              updatedAt: new Date().toISOString(),
            };
            saveMembers(legion.legionId, freshMembers, home);
          }
        });
        continue;
      }

      const now = new Date().toISOString();
      const needsHuman = task.status !== "running" &&
        classifyHumanIntervention(task, { marshaiHome: home }).waitingForHuman;
      const linked = await this.withLegionLock(legion.legionId, () => {
        const freshMembers = loadMembers(legion.legionId, home);
        const observed = observeWorkerLaunch(freshMembers, targetName, reservationId, task!.taskId);
        if (!observed) return false;
        if (observed.linked) {
          if (
            consumedHandoff &&
            observed.member.pendingHandoff !== undefined &&
            observed.member.pendingHandoff === member.pendingHandoff &&
            observed.member.reservationId === reservationId &&
            (!observed.member.executor || task!.executor === observed.member.executor)
          ) {
            freshMembers[observed.index] = {
              ...observed.member,
              pendingHandoff: undefined,
              updatedAt: now,
            };
            saveMembers(legion.legionId, freshMembers, home);
          }
          return true;
        }
        const current = observed.member;
        freshMembers[observed.index] = {
          ...current,
          status: task!.status === "running" || needsHuman ? "working" : "waiting",
          currentTaskId: task!.status === "running" || needsHuman ? task!.taskId : undefined,
          lastTaskId: task!.taskId,
          sessionId: task!.sessionId ?? current.sessionId,
          ...(consumedHandoff ? { pendingHandoff: undefined } : {}),
          taskIds: [...current.taskIds, task!.taskId],
          autoWakeHops: nextHops,
          updatedAt: now,
          lastSeenAt: now,
        };
        saveMembers(legion.legionId, freshMembers, home);
        return true;
      });
      if (!linked) {
        if (task.status === "running" && this.runner.isActive(task.taskId)) {
          await this.runner.cancel(task.taskId).catch(() => undefined);
        }
        continue;
      }
      woken.push(targetName);
      if (needsHuman) {
        await this.completeWorkerTask(legion.legionId, targetName, task, reservationId);
      } else if (task.status === "running" && !task.detached) {
        this.attachCompletionWatcher(legion.legionId, targetName, task.taskId, reservationId);
      }
    }

    return woken;
  }

  async postMessage(params: PostMessageParams): Promise<{
    message: LegionBoardMessage;
    recipients: string[];
    woken: string[];
  }> {
    const res = await this.postMessageInternal(params);
    const woken = await res.wakePromise;
    return { message: res.message, recipients: res.recipients, woken };
  }

  readBoard(params: {
    legionId: string;
    viewer?: string;
    channel?: string;
    sinceSeq?: number;
    author?: string;
    limit?: number;
  }): { messages: LegionBoardMessage[]; latestSeq: number } {
    const viewer = boardViewer(this.requireLegion(params.legionId), params.viewer);
    const { messages, latestSeq } = readVisibleBoard(params.legionId, this.getHome(), viewer);
    return {
      messages: messages.filter(message => matchesBoardMessage(message, params)).slice(-(params.limit ?? 50)),
      latestSeq,
    };
  }

  async waitBoard(params: {
    legionId: string;
    viewer?: string;
    sinceSeq?: number;
    channel?: string;
    mentionsOnly?: boolean;
    mentionTarget?: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
    progressIntervalMs?: number;
    signal?: AbortSignal;
    onProgress?: (event: BoardWaitProgressEvent) => void;
  }): Promise<WaitLegionBoardResult> {
    this.requireLegion(params.legionId);
    return waitForLegionBoard({
      ...params,
      marshaiHome: this.getHome(),
    });
  }

  /** Starts an active background stall monitor for a legion, deduplicating alerts by kind+member+seq. */
  startStallMonitor(
    legionId: string,
    options?: {
      intervalMs?: number;
      thresholds?: LegionStallThresholds;
    }
  ): void {
    this.stopStallMonitor(legionId);
    const rawInterval = options?.intervalMs ?? 60_000;
    const intervalMs = Number.isFinite(rawInterval) ? Math.max(50, rawInterval) : 60_000;
    const seen = new Set<string>();
    const alertKey = (finding: LegionStallFinding) =>
      `${finding.kind}:${finding.member ?? ""}:${finding.seq ?? ""}`;
    let inFlight = false;
    let stop!: () => void;

    const tick = async () => {
      if (inFlight || this.stallMonitors.get(legionId) !== stop) return;
      inFlight = true;
      try {
        const home = this.getHome();
        const legion = loadLegion(legionId, home);
        if (!legion || legion.status === "finished") {
          this.stopStallMonitor(legionId);
          return;
        }
        const { stalls } = this.checkStall(legionId, options?.thresholds);
        // Working silence has no board sequence. Re-arm only after an episode clears.
        const active = new Set(stalls.map(alertKey));
        for (const key of seen) {
          if (key.startsWith("silent_working:") && !active.has(key)) seen.delete(key);
        }
        for (const finding of stalls) {
          if (this.stallMonitors.get(legionId) !== stop) return;
          const key = alertKey(finding);
          if (seen.has(key)) continue;
          seen.add(key);
          const mention =
            finding.kind === "unanswered_mention" && finding.member
              ? `@${finding.member} `
              : "";
          const posted = await this.postMessageInternal({
            legionId,
            author: "monitor",
            channel: "main",
            text: `[stall] ${mention}${finding.message} ${finding.recommendedAction}`,
            kind: "stall",
            wake: finding.kind === "unanswered_mention",
            hopIncrement: true,
          });
          await posted.wakePromise;
        }
      } catch (err) {
        console.error(
          `[marshai-legion] stall monitor alert error (${legionId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      } finally {
        inFlight = false;
      }
    };

    stop = scheduleInterval(() => {
      void tick();
    }, intervalMs, { ref: false });
    this.stallMonitors.set(legionId, stop);
  }

  stopStallMonitor(legionId: string): void {
    const existing = this.stallMonitors.get(legionId);
    if (existing) {
      existing();
      this.stallMonitors.delete(legionId);
    }
  }

  checkStall(
    legionId: string,
    thresholds?: LegionStallThresholds
  ): { stalls: LegionStallFinding[] } {
    const home = this.getHome();
    const legion = this.requireLegion(legionId);
    const members = loadMembers(legionId, home);
    const { stalls } = readBoardStats(legion, home, members, thresholds);
    return { stalls };
  }

  finishLegion(
    legionId: string,
    summary?: string,
    outcome: LegionOutcome = "completed"
  ): LegionRecord {
    const parsedOutcome = LegionOutcomeSchema.safeParse(outcome);
    if (!parsedOutcome.success) {
      throw new Error(
        `Invalid finish outcome "${String(outcome)}". Expected completed, partial, or cancelled.`
      );
    }
    const resolvedOutcome = parsedOutcome.data;
    const home = this.getHome();
    return withLegionFileLockSync(
      legionId,
      () => {
        const legion = this.requireMission(legionId);
        if (legion.status === "finished") {
          this.stopStallMonitor(legionId);
          return legion;
        }
        const now = new Date().toISOString();
        const members = loadMembers(legionId, home);
        const next: LegionRecord = {
          ...legion,
          status: "finished",
          outcome: resolvedOutcome,
          finishedAt: now,
          updatedAt: now,
        };
        withSettledMemberPrompts(legionId, members, home, now, membersChanged => {
          if (membersChanged) saveMembers(legionId, members, home);
          saveLegion(next, home);
        });
        this.stopStallMonitor(legionId);
        const outcomeQualifier = resolvedOutcome === "completed" ? "" : ` (${resolvedOutcome})`;
        appendBoardMessage(
          legionId,
          {
            author: "coordinator",
            channel: "main",
            text: `[done] Legion finished${outcomeQualifier}${summary ? `: ${summary}` : "."}`,
            mentions: [],
            channelMentions: [],
            citations: [],
            tags: ["done"] as LegionTag[],
            screenshots: [],
            timestamp: now,
            kind: "system",
          },
          home
        );
        return next;
      },
      home
    );
  }

  buildOverview(legionId: string, options?: { editorScheme?: string }): LegionOverview {
    return readLegionOverview(this.requireLegion(legionId), this.getHome(), options?.editorScheme);
  }
}
