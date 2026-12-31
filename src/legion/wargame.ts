import crypto from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { EffortLevelSchema, ExecutorProfileConfigSchema } from "../config.js";
import { loadTask } from "../store.js";
import type { TaskRecord } from "../types.js";
import { assertSafeTaskId } from "../ui/safe-fs.js";
import { computeCombinedWorktreeDiff, validateManagedWorktree, worktreeGit } from "../worktree.js";
import { isQuotaErrorText, quotaHit } from "./quota.js";
import type {
  LegionBoardMessage, LegionRecord, WargameCandidateRecord, WargameMatrix, WargameMatrixRow, WargameRecord,
  WargameVerdict, WargameVerdictSummary,
} from "./types.js";

export { isQuotaErrorText, quotaHit };

const profile = z.object({
  executor: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  sandbox: ExecutorProfileConfigSchema.shape.sandbox,
}).strict();

export const WargameProfileSchema = z.union([
  z.string().trim().min(1).transform(executor => ({ executor })),
  profile,
]);
export const WargameConfigSchema = z.object({
  maxConcurrency: z.number().int().positive().safe().default(3),
  judge: z.boolean().default(true),
  judges: z.array(WargameProfileSchema).optional(),
  timeoutMs: z.number().int().safe().refine(ms => ms === 0 || ms >= 1000).optional(),
});

const taskId = z.string().refine(value => assertSafeTaskId(value) === value);
const owner = z.object({
  claimId: z.string().min(1), pid: z.number().int().positive(),
  pidStartedAt: z.string().optional(), threadId: z.number().int().optional(),
});
const candidate = profile.extend({
  expectedProfileScope: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  executor: z.string().min(1),
  sandbox: ExecutorProfileConfigSchema.shape.sandbox.unwrap(),
  name: z.string().regex(/^cand-[1-9][0-9]*$/),
  worktreeBranch: z.string().regex(/^marshai\/wg-[a-f0-9]+-c[1-9][0-9]*$/),
  status: z.enum(["queued", "dispatching", "running", "completed", "failed", "cancelled", "timed_out", "promoted", "dismissed"]),
  worktreeTaskId: taskId.optional(),
  taskId: taskId.optional(),
  dispatchOwner: owner.optional(),
  promotionOwner: owner.optional(),
  revision: z.object({ parentTaskId: taskId, feedback: z.string().min(1), requestedAt: z.string() }).optional(),
  launchFailed: z.boolean().optional(),
});

export const WargameRecordSchema = z.object({
  legionId: z.string(),
  baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  config: WargameConfigSchema,
  candidates: z.array(candidate).min(1),
  updatedAt: z.string(),
}).superRefine(({ candidates }, ctx) => {
  const owners = new Map<string, string>();
  for (const [i, item] of candidates.entries()) {
    if (item.name !== `cand-${i + 1}` || !item.worktreeBranch.endsWith(`-c${i + 1}`) ||
        (isActiveCandidate(item) && (!item.taskId || !item.worktreeTaskId)) ||
        (item.revision && (item.taskId !== item.revision.parentTaskId || !item.worktreeTaskId ||
          !["queued", "dispatching"].includes(item.status)))) {
      ctx.addIssue({ code: "custom", message: "Invalid Wargame assignment." });
    }
    for (const id of [item.taskId, item.worktreeTaskId, item.revision?.parentTaskId]) {
      if (!id) continue;
      if (owners.has(id) && owners.get(id) !== item.name) {
        ctx.addIssue({ code: "custom", message: "Candidates cannot share tasks or worktrees." });
      }
      owners.set(id, item.name);
    }
  }
});

export function newCandidates(
  assignments: Pick<WargameCandidateRecord, "executor" | "model" | "effort" | "sandbox">[]
): WargameCandidateRecord[] {
  const code = crypto.randomBytes(4).toString("hex");
  return assignments.map((assignment, i) => ({
    ...assignment, name: `cand-${i + 1}`, worktreeBranch: `marshai/wg-${code}-c${i + 1}`, status: "queued",
  }));
}

export function isActiveCandidate(item: WargameCandidateRecord): boolean {
  return item.status === "dispatching" || item.status === "running";
}

export function readyCandidates({ candidates, config }: WargameRecord): WargameCandidateRecord[] {
  const slots = Math.max(0, config.maxConcurrency - candidates.filter(isActiveCandidate).length);
  return candidates.filter(item => item.status === "queued").slice(0, slots);
}

export function visibleWargameMessages(
  messages: LegionBoardMessage[], viewer?: string
): LegionBoardMessage[] {
  if (!viewer || viewer === "coordinator") return messages;
  return messages.filter(m => m.author === "coordinator" || m.author === "system" || m.author === viewer);
}

export function assertCandidateMentions(author: string, mentions: string[], channels: string[]): void {
  if (channels.length || mentions.some(name =>
    name === "all" || name === "cand" || (name.startsWith("cand-") && name !== author)
  )) throw new Error("Wargame candidates cannot mention other candidates or broadcast.");
}

export function candidateWorktree(
  item: WargameCandidateRecord, task: TaskRecord | null, legion: LegionRecord, home: string,
  interruptedSetup?: { path: string; baseCommit: string }
): string {
  // Setup creates the checkout before the first task record. Only dismissal can supply the reservation.
  const reservation = !task && item.status === "failed" && item.launchFailed && item.taskId === item.worktreeTaskId
    ? interruptedSetup : undefined;
  const dir = reservation?.path ?? task?.worktreePath;
  if (!dir || !item.worktreeTaskId || path.basename(dir) !== item.worktreeTaskId ||
      task?.worktreePathVerified === false || validateManagedWorktree(dir, legion.cwd, home) !== dir ||
      (reservation && worktreeGit(dir, ["rev-parse", "--verify", "HEAD"]) !== reservation.baseCommit) ||
      worktreeGit(dir, ["symbolic-ref", "--quiet", "HEAD"]) !== `refs/heads/${item.worktreeBranch}`) {
    throw new Error(`No verified managed worktree for "${item.name}".`);
  }
  return dir;
}

export function verdictSummary(verdict: WargameVerdict | null): WargameVerdictSummary | undefined {
  if (!verdict) return undefined;
  const { judges, rankings, ...summary } = verdict;
  return summary;
}

export function reconcileVerdictStaleness(
  legion: LegionRecord,
  wargame: WargameRecord,
  verdict: WargameVerdict | null,
  home: string
): WargameVerdict | null {
  if (!verdict || verdict.stale_snapshot) return verdict;
  const byName = new Map(wargame.candidates.map(item => [item.name, item]));
  const winnerPromoted = Boolean(verdict.winner && byName.get(verdict.winner)?.status === "promoted");
  if (verdict.winner) {
    const winner = byName.get(verdict.winner);
    if (!winner || winner.status === "dismissed") {
      return { ...verdict, stale_snapshot: true };
    }
  }
  const judged = new Map<string, { snapshotHead: string; snapshotTree: string }>();
  for (const judge of verdict.judges) {
    for (const entry of judge.blind_order) {
      if (!judged.has(entry.candidate)) {
        judged.set(entry.candidate, {
          snapshotHead: entry.snapshotHead,
          snapshotTree: entry.snapshotTree,
        });
      }
    }
  }
  for (const [name, expected] of judged) {
    const item = byName.get(name);
    if (!item) return { ...verdict, stale_snapshot: true };
    if (item.status === "dismissed") {
      // Dismissing losing candidates after promoting the judged winner preserves the winning verdict.
      if (winnerPromoted && name !== verdict.winner) continue;
      return { ...verdict, stale_snapshot: true };
    }
    if (item.revision || item.status === "queued" || isActiveCandidate(item)) {
      return { ...verdict, stale_snapshot: true };
    }
    const task = item.taskId ? loadTask(item.taskId, home) : null;
    let dir: string;
    try {
      dir = candidateWorktree(item, task, legion, home);
    } catch {
      if (item.status === "promoted") continue;
      return { ...verdict, stale_snapshot: true };
    }
    try {
      const [head, tree] = worktreeGit(dir, ["rev-parse", "HEAD", "HEAD^{tree}"]).split("\n");
      if (head !== expected.snapshotHead || tree !== expected.snapshotTree) {
        return { ...verdict, stale_snapshot: true };
      }
    } catch {
      return { ...verdict, stale_snapshot: true };
    }
  }
  return verdict;
}

export function buildMatrix(
  legion: LegionRecord, record: WargameRecord, home: string, verdict?: WargameVerdictSummary
): WargameMatrix {
  const rows = record.candidates.map((item): WargameMatrixRow => {
    const checkout = item.taskId ? loadTask(item.taskId, home) : null;
    // A queued or failed resume still needs its parent to locate the checkout, not to score the new attempt.
    const task = item.revision || item.launchFailed ? null : checkout;
    const result = task?.result;
    const commands = result?.commands_run ?? [];
    const passed = commands.filter(command => command.passed).length;
    const elapsed = task?.completedAt ? Date.parse(task.completedAt) - Date.parse(task.createdAt) : NaN;
    const row: WargameMatrixRow = {
      candidate: item.name, task_id: task?.taskId ?? null,
      status: isActiveCandidate(item) && task ? task.status : item.status,
      ...(item.launchFailed ? { launch_failed: true } : {}),
      result: result ? { status: result.status } : null,
      duration_ms: task?.durationMs ?? (elapsed >= 0 ? elapsed : null),
      tokens_used: task?.tokensUsed ?? null, quota_hit: task ? quotaHit(task) : false,
      commands_run: { total: commands.length, passed, failed: commands.length - passed },
      changed_files_count: result?.changed_files.length ?? 0,
      summary: result?.summary.trim().slice(0, 1500) || null,
      files_changed: null, insertions: null, deletions: null, dirty_files: null,
    };
    if (item.status === "dismissed" || !checkout?.worktreePath) return row;
    try {
      const dir = candidateWorktree(item, checkout, legion, home);
      const diff = computeCombinedWorktreeDiff(dir, { baseCommit: record.baseCommit, statsOnly: true });
      if (diff.truncated) return row;
      row.files_changed = diff.diff_stats.length;
      row.insertions = diff.diff_stats.reduce((count, file) => count + (file.added ?? 0), 0);
      row.deletions = diff.diff_stats.reduce((count, file) => count + (file.deleted ?? 0), 0);
      row.dirty_files = diff.status_files.length;
    } catch {
      // A checkout may be missing or mid-cleanup. Unknown counts must stay distinct from a clean diff.
    }
    return row;
  });
  return { legion_id: record.legionId, base_commit: record.baseCommit, rows, ...(verdict && { verdict }) };
}
