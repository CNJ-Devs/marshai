import { isProcessAlive } from "../ui/safe-fs.js";
import { parseBoardMessage, resolveMentionRecipients } from "./mentions.js";
import { readTaskActivity } from "./store.js";
import type {
  LegionBoardMessage,
  LegionChannelRecord,
  LegionMember,
  LegionStallFinding,
} from "./types.js";

export interface LegionStallThresholds {
  workingSilentThresholdMs?: number;
  unansweredMentionThresholdMs?: number;
  coordinatorIdleThresholdMs?: number;
  stuckWaitThresholdMs?: number;
}

const DEFAULT_WORKING_SILENT_MS = 10 * 60_000;
const DEFAULT_UNANSWERED_MENTION_MS = 5 * 60_000;
const DEFAULT_COORDINATOR_IDLE_MS = 5 * 60_000;
const DEFAULT_STUCK_WAIT_MS = 15 * 60_000;

function parseTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.floor(ms)}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `${minutes}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
}

function silentWorkerAction(task: ReturnType<typeof readTaskActivity> | undefined): string {
  // A live PID can still be blocked. Use it for triage, never as a heartbeat.
  const alive = isProcessAlive(task?.pid);
  if (alive === false) return "The recorded process is gone. Check the log, then retry or reassign the task.";
  if (alive) return "The process appears to be running. Check the log for a blocked command or input prompt.";
  return task?.log?.size
    ? "Check the last log entry and ask the worker for an update."
    : "Check whether the task started and ask the worker for an update.";
}

/**
 * Deterministic 4-class legion stall detector:
 * 1. `silent_working`: neither the worker nor its current execution has reported progress
 * 2. `unanswered_mention`: waiting/stopped member has unanswered @mention past threshold
 * 3. `no_coordinator_activity`: worker posted [done]/[checkpoint]/[stall] with no coordinator follow-up
 * 4. `stuck_wait`: idle legion with waiting member(s) and zero working members past threshold
 */
export function detectLegionStall(params: {
  members: readonly LegionMember[];
  messages: readonly LegionBoardMessage[];
  channels?: readonly LegionChannelRecord[];
  marshaiHome?: string;
  nowMs?: number;
  thresholds?: LegionStallThresholds;
}): LegionStallFinding[] {
  const nowMs = params.nowMs ?? Date.now();
  const workingSilentMs =
    params.thresholds?.workingSilentThresholdMs ?? DEFAULT_WORKING_SILENT_MS;
  const unansweredMentionMs =
    params.thresholds?.unansweredMentionThresholdMs ?? DEFAULT_UNANSWERED_MENTION_MS;
  const coordinatorIdleMs =
    params.thresholds?.coordinatorIdleThresholdMs ?? DEFAULT_COORDINATOR_IDLE_MS;
  const stuckWaitMs =
    params.thresholds?.stuckWaitThresholdMs ?? DEFAULT_STUCK_WAIT_MS;

  const members = params.members;
  const messages = params.messages;
  const channels = params.channels ?? [];
  const memberByName = new Map(members.map((m) => [m.name, m]));
  const findings: LegionStallFinding[] = [];

  const lastPostSeqByAuthor = new Map<string, number>();
  const lastPostTimeByAuthor = new Map<string, number>();
  for (const msg of messages) {
    lastPostSeqByAuthor.set(msg.author, msg.seq);
    lastPostTimeByAuthor.set(msg.author, parseTimeMs(msg.timestamp));
  }

  // 1. silent_working
  for (const member of members) {
    if (member.status !== "working") continue;
    const threshold = member.silentThresholdMs ?? workingSilentMs;
    const silentSinceMs = nowMs - threshold;
    const lastMemberActivity = Math.max(
      parseTimeMs(member.lastSeenAt),
      parseTimeMs(member.updatedAt),
      lastPostTimeByAuthor.get(member.name) ?? 0
    );
    if (lastMemberActivity > silentSinceMs) continue;
    const task = member.currentTaskId
      ? readTaskActivity(member.currentTaskId, silentSinceMs, params.marshaiHome)
      : undefined;
    const lastActivity = Math.max(
      lastMemberActivity,
      task?.log?.mtimeMs ?? 0,
      parseTimeMs(task?.updatedAt)
    );
    const ageMs = Math.max(0, Math.floor(nowMs - lastActivity));
    if (lastActivity > 0 && ageMs >= threshold) {
      findings.push({
        kind: "silent_working",
        member: member.name,
        ageMs,
        message: `No task or board activity from "${member.name}" for ${formatDuration(ageMs)}.`,
        recommendedAction: silentWorkerAction(task),
      });
    }
  }

  // 2. unanswered_mention (only latest unanswered mention per recipient; ignore monitor/stall alerts to prevent feedback loops)
  const latestUnansweredByRecipient = new Map<string, LegionBoardMessage>();
  for (const msg of messages) {
    if (msg.author === "monitor" || msg.kind === "stall") continue;
    const parsed = parseBoardMessage(msg.text);
    const recipients = resolveMentionRecipients(parsed, members, channels, msg.author);
    for (const target of recipients) {
      const targetLastSeq = lastPostSeqByAuthor.get(target) ?? 0;
      if (targetLastSeq < msg.seq) {
        latestUnansweredByRecipient.set(target, msg);
      }
    }
  }
  for (const [target, msg] of latestUnansweredByRecipient.entries()) {
    const member = memberByName.get(target);
    if (!member || (member.status !== "waiting" && member.status !== "stopped")) continue;
    const ageMs = Math.max(0, nowMs - parseTimeMs(msg.timestamp));
    if (ageMs >= unansweredMentionMs) {
      findings.push({
        kind: "unanswered_mention",
        member: target,
        seq: msg.seq,
        ageMs,
        message: `"${target}" has not replied to "${msg.author}" in #${msg.seq} for ${formatDuration(ageMs)}.`,
        recommendedAction: `Mention @${target} again to wake the worker or reassign the request.`,
      });
    }
  }

  // 3. no_coordinator_activity
  const coordinator = memberByName.get("coordinator");
  if (coordinator && coordinator.status !== "killed") {
    const coordLastSeq = lastPostSeqByAuthor.get("coordinator") ?? 0;
    const latestWorkerSignal = [...messages]
      .reverse()
      .find(
        (m) =>
          m.author !== "coordinator" &&
          m.author !== "monitor" &&
          m.kind !== "stall" &&
          m.seq > coordLastSeq &&
          (m.tags.includes("done") ||
            m.tags.includes("checkpoint") ||
            m.tags.includes("stall"))
      );
    if (latestWorkerSignal) {
      const ageMs = Math.max(0, nowMs - parseTimeMs(latestWorkerSignal.timestamp));
      if (ageMs >= coordinatorIdleMs) {
        findings.push({
          kind: "no_coordinator_activity",
          member: "coordinator",
          seq: latestWorkerSignal.seq,
          ageMs,
          message: `Coordinator has not responded to "${latestWorkerSignal.author}" in #${latestWorkerSignal.seq} for ${formatDuration(ageMs)}.`,
          recommendedAction: "Review the update, then assign the next step or finish the legion.",
        });
      }
    }
  }

  // 4. stuck_wait
  const anyWorking = members.some((m) => m.status === "working");
  if (!anyWorking) {
    const waitingMembers = members.filter(
      (m) => m.status === "waiting" && m.role !== "coordinator"
    );
    for (const member of waitingMembers) {
      const lastActivity = Math.max(
        parseTimeMs(member.lastSeenAt),
        parseTimeMs(member.updatedAt),
        lastPostTimeByAuthor.get(member.name) ?? 0
      );
      const ageMs = Math.max(0, nowMs - lastActivity);
      if (lastActivity > 0 && ageMs >= stuckWaitMs) {
        findings.push({
          kind: "stuck_wait",
          member: member.name,
          ageMs,
          message: `No one is working. "${member.name}" has been waiting for ${formatDuration(ageMs)}.`,
          recommendedAction: "Send the worker a new assignment or finish the legion.",
        });
      }
    }
  }

  return findings;
}
