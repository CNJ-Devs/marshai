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
import type { LegionHumanIntervention, LegionMember, LegionRecord } from "./types.js";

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

type TakeoverScope = Pick<LegionRecord, "legionId" | "status">;

export function ownsMemberTask(task: TaskRecord, legion: TakeoverScope): boolean {
  // Active missions can predate task attribution. Finished releases need positive ownership.
  return task.legionId === legion.legionId || (legion.status === "active" && task.legionId === undefined);
}

export function activeMemberTakeovers(
  member: LegionMember, home: string, legion?: TakeoverScope
): HumanTakeoverRecord[] {
  const ids = new Set([member.currentTaskId, member.lastTaskId, ...member.taskIds.slice().reverse()]);
  const records: HumanTakeoverRecord[] = [];
  for (const id of ids) {
    const record = id && getHumanTakeover(id, home);
    if (!record || record.status !== "waiting_for_human") continue;
    if (legion?.status === "finished" && record.tier !== "deep_takeover") continue;
    if (legion) {
      const task = loadTask(record.taskId, home);
      if (!task || !ownsMemberTask(task, legion)) continue;
    }
    records.push(record);
  }
  return records;
}

export function withSettledMemberPrompts(
  legionId: string, members: LegionMember[], home: string, now: string, persist: (membersChanged: boolean) => void,
  mode: "strict" | "best-effort" = "strict"
): void {
  const ids = new Set<string>();
  for (const member of members) {
    for (const record of activeMemberTakeovers(member, home)) {
      if (record.tier !== "deep_takeover") ids.add(record.taskId);
    }
  }

  // CLI handoffs can upgrade a prompt outside the Legion lock. Claim and validate
  // the entire batch before resolving any prompt, including those on older tasks.
  const claims: { id: string; claim: ReturnType<typeof acquireSteerLock> }[] = [];
  let completed = false;
  try {
    for (const id of [...ids].sort()) {
      if (mode === "best-effort" && loadTask(id, home)?.legionId !== legionId) continue;
      try {
        claims.push({ id, claim: acquireSteerLock(id, home) });
      } catch (error) {
        if (mode === "strict") throw error;
      }
    }
    const prompts: HumanTakeoverRecord[] = [];
    for (const { id } of claims) {
      const record = getHumanTakeover(id, home);
      if (loadTask(id, home)?.legionId !== legionId) {
        if (mode === "best-effort") continue;
        throw new Error(`Task "${id}" does not belong to Legion "${legionId}".`);
      }
      if (record?.status === "waiting_for_human" && record.tier !== "deep_takeover") prompts.push(record);
    }
    const waiting = members.filter(member => member.status === "waiting_for_human" &&
      !activeMemberTakeovers(member, home, { legionId, status: "finished" }).length);
    for (const record of prompts) {
      saveHumanTakeover({
        ...record, status: "resumed", updatedAt: now,
        remediation: { message: "Legion finished. No reply required." },
      }, home);
    }
    for (const member of waiting) {
      member.status = "waiting";
      member.updatedAt = now;
    }
    persist(waiting.length > 0);
    completed = true;
  } finally {
    const failures: unknown[] = [];
    for (const { claim } of claims.reverse()) {
      try { claim.release(); } catch (error) { failures.push(error); }
    }
    if (completed && failures.length) throw failures[0];
  }
}

export function completionIntervention(task: TaskRecord, home: string, status: LegionRecord["status"]) {
  if (status === "finished") {
    const record = getHumanTakeover(task.taskId, home);
    return record?.status === "waiting_for_human" && record.tier === "deep_takeover" ? record : undefined;
  }
  const prompt = classifyHumanIntervention(task, { marshaiHome: home });
  return prompt.waitingForHuman ? prompt : undefined;
}

export function checkoutLease(cwd: string, home: string, worktreePath?: string | null) {
  const target = worktreePath ?? managedWorktreeForCwd(cwd, home);
  if (!target) return;
  const lease = inspectWorktreeLease(target, home);
  return lease.active ? lease : undefined;
}

export function reconcileMemberHumanStatus(
  member: LegionMember,
  home: string,
  legion: TakeoverScope
): LegionMember {
  if (member.role === "coordinator" || member.status === "killed") return member;
  const active = activeMemberTakeovers(member, home, legion);
  if (legion.status === "finished") {
    if (active.length) {
      return member.status === "waiting_for_human" ? member : { ...member, status: "waiting_for_human" };
    }
    return member.status === "waiting_for_human" ? { ...member, status: "waiting" } : member;
  }
  if (active.length) {
    const clearsCurrent = Boolean(
      member.currentTaskId && active.some(record => record.taskId === member.currentTaskId)
    );
    if (member.status === "waiting_for_human" && !clearsCurrent) return member;
    return {
      ...member,
      status: "waiting_for_human",
      ...(clearsCurrent ? { currentTaskId: undefined } : {}),
    };
  }
  if (member.status === "waiting_for_human") {
    const latestId = member.currentTaskId ?? member.lastTaskId ?? member.taskIds.at(-1);
    if (latestId) {
      const record = getHumanTakeover(latestId, home);
      const task = loadTask(latestId, home);
      if (record?.status === "resumed" && task && ownsMemberTask(task, legion)) {
        try {
          if (checkoutLease(member.cwd, home, member.worktreePath ?? task.worktreePath)?.role === "human") {
            return member;
          }
        } catch {
          return member;
        }
        const nextStatus: LegionMember["status"] =
          (task.sessionId ?? member.sessionId) ? "waiting" : "stopped";
        const clearsCurrent = member.currentTaskId === latestId && task.status !== "running";
        return {
          ...member,
          status: nextStatus,
          ...(clearsCurrent ? { currentTaskId: undefined } : {}),
        };
      }
    }
  }
  return member;
}

export function blockedByHuman(
  member: LegionMember, home: string, action: "dispatch" | "wake" | "switch" = "dispatch",
  legion?: TakeoverScope
): boolean {
  const effective = legion ? reconcileMemberHumanStatus(member, home, legion) : member;
  if (effective.status === "waiting_for_human" || activeMemberTakeovers(member, home, legion).length) return true;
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
    await startHumanTakeover({ taskId, tier, marshaiHome: home, automatic: true, syncLegion: false });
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
  members: LegionMember[], home: string, editorScheme?: string, legion?: TakeoverScope
): LegionHumanIntervention[] {
  const interventions: LegionHumanIntervention[] = [];
  for (const member of members) {
    if (member.role === "coordinator" || member.status === "killed") continue;
    if (legion?.status === "finished" && member.status !== "waiting_for_human") continue;
    const active = activeMemberTakeovers(member, home, legion);
    if (legion?.status === "finished") {
      for (const record of active) {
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
      if (!task || (legion && !ownsMemberTask(task, legion))) continue;
      const detail = describeTaskIntervention(task, home, editorScheme);
      if (detail) interventions.push({ member: member.name, ...detail });
    }
  }
  return interventions;
}
