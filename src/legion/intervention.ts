import { loadTask } from "../store.js";
import { saveHumanTakeover } from "../takeover-store.js";
import {
  classifyHumanIntervention, getHumanTakeover, startHumanTakeover,
  type HumanInterventionTier, type HumanTakeoverRecord,
} from "../takeover.js";
import type { TaskRecord } from "../types.js";
import { formatCompactTaskOutcome } from "../wait.js";
import { acquireSteerLock, inspectWorktreeLease } from "../worktree-lease.js";
import { managedWorktreeForCwd } from "../worktree-paths.js";
import type { LegionHumanIntervention, LegionMember } from "./types.js";

/** Keep raw task output and lease ownership tokens out of MCP and Dashboard responses. */
export function formatMemberAction<T extends {
  takeover?: HumanTakeoverRecord; task?: TaskRecord; previous_task?: TaskRecord;
}>(result: T) {
  const { task, previous_task, takeover, ...rest } = result;
  const { leaseToken: _token, ...details } = takeover ?? {};
  return {
    ...rest,
    ...(takeover && { takeover: details }),
    ...(task && { task: formatCompactTaskOutcome(task, 0, false) }),
    ...(previous_task && { previous_task: formatCompactTaskOutcome(previous_task, 0, false) }),
  };
}

export function activeMemberTakeovers(member: LegionMember, home: string): HumanTakeoverRecord[] {
  const ids = new Set([member.currentTaskId, member.lastTaskId, ...member.taskIds.slice().reverse()]);
  const records: HumanTakeoverRecord[] = [];
  for (const id of ids) {
    const record = id && getHumanTakeover(id, home);
    if (record && record.status === "waiting_for_human") records.push(record);
  }
  return records;
}

export function settleMemberPrompts(member: LegionMember, home: string, now: string): boolean {
  if (member.status !== "waiting_for_human") return false;
  for (const record of activeMemberTakeovers(member, home)) {
    if (record.tier === "deep_takeover") continue;
    // A CLI takeover can upgrade a prompt without holding the Legion lock.
    const claim = acquireSteerLock(record.taskId, home);
    try {
      const current = getHumanTakeover(record.taskId, home);
      if (current?.status === "waiting_for_human" && current.tier !== "deep_takeover") {
        saveHumanTakeover({
          ...current, status: "resumed", updatedAt: now,
          remediation: { message: "Legion finished. No reply required." },
        }, home);
      }
    } finally {
      claim.release();
    }
  }
  if (activeMemberTakeovers(member, home).length) return false;
  member.status = "waiting";
  member.updatedAt = now;
  return true;
}

export function checkoutLease(cwd: string, home: string, worktreePath?: string | null) {
  const target = worktreePath ?? managedWorktreeForCwd(cwd, home);
  if (!target) return;
  const lease = inspectWorktreeLease(target, home);
  return lease.active ? lease : undefined;
}

export function blockedByHuman(
  member: LegionMember, home: string, action: "dispatch" | "wake" | "switch" = "dispatch"
): boolean {
  if (member.status === "waiting_for_human" || activeMemberTakeovers(member, home).length) return true;
  const taskId = member.currentTaskId ?? member.lastTaskId;
  const task = !member.worktreePath && taskId ? loadTask(taskId, home) : undefined;
  const lease = checkoutLease(member.cwd, home, member.worktreePath ?? task?.worktreePath);
  // A transient lease allows a configuration change to queue. The wake still waits
  // for every lease, and a persistent human takeover forbids even a queued switch.
  if (action === "wake") return !!lease;
  return lease?.role === "human" && (action !== "switch" || !!lease.persistent);
}

export async function persistPromptTakeover(taskId: string, tier: HumanInterventionTier, home: string) {
  if (tier === "deep_takeover" || getHumanTakeover(taskId, home)) return;
  // A launcher's terminal observation can precede (or outlive) the final metadata write.
  // Automatic classification must never interrupt a process on the strength of that observation.
  const stored = loadTask(taskId, home);
  if (!stored || stored.status === "running") return;
  try {
    await startHumanTakeover({ taskId, tier, marshaiHome: home, automatic: true });
  } catch (err) {
    if (!getHumanTakeover(taskId, home)) throw err;
  }
}

export function describeTaskIntervention(
  task: TaskRecord, home: string, editorScheme?: string
): Omit<LegionHumanIntervention, "member"> | undefined {
  const intervention = classifyHumanIntervention(task, { marshaiHome: home, editorScheme });
  if (!intervention.waitingForHuman) return;
  const record = getHumanTakeover(task.taskId, home);
  if (record?.status === "resumed") return;
  const { tier, reasonCode, remediation, editorUrl, status } = intervention;
  return {
    taskId: task.taskId, status, tier, reasonCode, remediation, editorUrl,
    reason: record?.reason, activeTakeover: !!record,
    cwd: record?.cwd ?? task.worktreePath ?? task.cwd,
    worktreePath: record?.worktreePath ?? task.worktreePath ?? undefined,
    updatedAt: record?.updatedAt ?? task.updatedAt,
  };
}

export function memberInterventions(
  members: LegionMember[], home: string, editorScheme?: string, finished = false
): LegionHumanIntervention[] {
  const interventions: LegionHumanIntervention[] = [];
  for (const member of members) {
    if (member.role === "coordinator" || member.status === "killed") continue;
    if (finished && member.status !== "waiting_for_human") continue;
    const active = activeMemberTakeovers(member, home);
    if (finished) {
      for (const record of active) {
        if (record.tier !== "deep_takeover") continue;
        const { taskId, tier, reasonCode, reason, remediation, cwd, worktreePath, updatedAt } = record;
        const task = loadTask(taskId, home);
        const editorUrl = task ? describeTaskIntervention(task, home, editorScheme)?.editorUrl : undefined;
        interventions.push({
          member: member.name, taskId, tier, reasonCode, reason, remediation, cwd, worktreePath, updatedAt,
          status: "waiting_for_human", activeTakeover: true, editorUrl,
        });
      }
      continue;
    }
    const id = member.currentTaskId ?? member.lastTaskId ?? member.taskIds.at(-1);
    const taskIds = active.length ? active.map(record => record.taskId) : id ? [id] : [];
    for (const taskId of taskIds) {
      const task = loadTask(taskId, home);
      const detail = task && describeTaskIntervention(task, home, editorScheme);
      if (detail) interventions.push({ member: member.name, ...detail });
    }
  }
  return interventions;
}
