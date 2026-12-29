import { createHash } from "node:crypto";
import { z } from "zod";
import { EffortLevelSchema, ExecutorProfileConfigSchema } from "../config.js";
import type { TaskRecord } from "../types.js";
import { assertSafeTaskId } from "../ui/safe-fs.js";
import { validateMemberName } from "./mentions.js";
import type { LegionDagNode, LegionDagNodeInput, LegionDagRecord } from "./types.js";

export const DagAssignmentSchema = z.object({
  brief: z.string().trim().min(1),
  executor: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  sandbox: ExecutorProfileConfigSchema.shape.sandbox,
  cwd: z.string().min(1).optional(),
  workspace: z.enum(["inherit", "share", "branch"]).optional(),
  timeoutMs: z.number().int().safe().refine(ms => ms === 0 || ms >= 1000).optional(),
});

const name = z.string().refine(value => {
  try { return validateMemberName(value) === value; } catch { return false; }
}, "Invalid DAG node or member name");
const policy = z.enum(["block", "continue"]);

export const DagNodeInputSchema = DagAssignmentSchema.extend({
  id: name,
  memberName: name.optional(),
  dependsOn: z.array(name).optional(),
  onUpstreamFailure: policy.optional(),
}).strict();

const DagNodeSchema = DagNodeInputSchema.extend({
  memberName: name,
  dependsOn: z.array(name),
  onUpstreamFailure: policy,
  status: z.enum(["pending", "dispatching", "running", "completed", "failed", "blocked", "paused_upstream"]),
  attempt: z.number().int().nonnegative().safe(),
  taskId: z.string().refine(id => assertSafeTaskId(id) === id).optional(),
  dispatchedAt: z.string().optional(),
  dispatchOwner: z.object({
    claimId: z.string().min(1), pid: z.number().int().positive(),
    pidStartedAt: z.string().optional(), threadId: z.number().int().optional(),
  }).optional(),
  worktreeBaseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  upstreamContext: z.string().optional(),
  completedAt: z.string().optional(),
  lastResultStatus: z.enum(["completed", "blocked", "partial", "failed"]).optional(),
  summary: z.string().optional(),
  failureReason: z.string().optional(),
  blockedBy: z.array(name).optional(),
  notifiedFailureKey: z.string().optional(),
}).refine(node => !["running", "dispatching"].includes(node.status) || !!node.taskId,
  "An active DAG node must have a task ID");

export const DagRecordSchema: z.ZodType<LegionDagRecord> = z.object({
  legionId: z.string(),
  nodes: z.array(DagNodeSchema),
  updatedAt: z.string(),
});

export function newDagNode(input: LegionDagNodeInput): LegionDagNode {
  const node = DagNodeInputSchema.parse(input);
  return {
    ...node,
    memberName: node.memberName ?? node.id,
    dependsOn: node.dependsOn ?? [],
    onUpstreamFailure: node.onUpstreamFailure ?? "block",
    status: "pending",
    attempt: 0,
  };
}

/** Stable topological order lets a pause propagate through any number of edges in one pass. */
export function validateDag(nodes: readonly LegionDagNode[]): LegionDagNode[] {
  const byId = new Map<string, LegionDagNode>();
  const names = new Set<string>();
  const taskIds = new Set<string>();
  for (const node of nodes) {
    name.parse(node.id);
    name.parse(node.memberName);
    policy.parse(node.onUpstreamFailure);
    if (byId.has(node.id)) throw new Error(`Duplicate DAG node "${node.id}".`);
    if (names.has(node.memberName) || node.memberName === "coordinator") {
      throw new Error(`DAG member "${node.memberName}" is already reserved.`);
    }
    if (node.taskId) {
      if (taskIds.has(node.taskId)) throw new Error(`Duplicate DAG task ID "${node.taskId}".`);
      taskIds.add(node.taskId);
    }
    names.add(node.memberName);
    byId.set(node.id, node);
  }

  const remaining = new Map<string, number>();
  const dependents = new Map<string, LegionDagNode[]>();
  const order: LegionDagNode[] = [];
  for (const node of nodes) {
    const deps = new Set(node.dependsOn);
    if (deps.size !== node.dependsOn.length) throw new Error(`Duplicate dependency of "${node.id}".`);
    for (const id of deps) {
      if (id === node.id) throw new Error(`DAG node "${id}" cannot depend on itself.`);
      if (!byId.has(id)) throw new Error(`Missing DAG dependency "${id}" of "${node.id}".`);
      const children = dependents.get(id) ?? [];
      children.push(node);
      dependents.set(id, children);
    }
    remaining.set(node.id, deps.size);
    if (!deps.size) order.push(node);
  }
  for (const node of order) {
    for (const child of dependents.get(node.id) ?? []) {
      const count = remaining.get(child.id)! - 1;
      remaining.set(child.id, count);
      if (count === 0) order.push(child);
    }
  }
  if (order.length !== nodes.length) {
    const unresolved = nodes.filter(node => remaining.get(node.id)).map(node => node.id);
    throw new Error(`DAG cycle detected. Unresolved nodes: ${unresolved.join(", ")}.`);
  }
  return order;
}

function concise(value?: string): string | undefined {
  return value?.trim().replace(/\s+/g, " ").slice(0, 400) || undefined;
}

export function dagTaskOutcome(task: TaskRecord): Pick<LegionDagNode, "status"> & Partial<LegionDagNode> {
  // Running metadata is visible before spawn succeeds. Only a terminal outcome
  // ends the claim that is allowed to report a startup failure.
  if (task.status === "running") return { status: "running" };
  const result = task.result;
  const completed = task.status === "completed" && (!result || result.status === "completed");
  const blocked = task.status === "completed" && (result?.status === "blocked" || result?.status === "partial");
  const summary = concise(result?.summary);
  return {
    status: completed ? "completed" : blocked ? "blocked" : "failed",
    dispatchOwner: undefined,
    completedAt: task.completedAt ?? task.updatedAt,
    lastResultStatus: result?.status,
    summary,
    failureReason: completed ? undefined :
      concise(task.error) ?? concise(result?.blockers?.[0]) ?? summary ??
      `Task ${task.status === "completed" ? result?.status : task.status}.`,
  };
}

export function evaluateUpstream(node: LegionDagNode, dependencies: readonly LegionDagNode[]) {
  const weak = node.onUpstreamFailure === "continue";
  const blocked = weak ? [] : dependencies.filter(upstream =>
    upstream.status === "failed" || upstream.status === "blocked" || upstream.status === "paused_upstream"
  );
  const ready = dependencies.every(upstream => upstream.status === "completed" ||
    (weak && (upstream.status === "blocked" || upstream.status === "failed")));
  return {
    ready,
    blockedBy: blocked.map(upstream => upstream.id),
    // Bound the key even for a diamond with many shared, transitively paused ancestors.
    failureKey: blocked.length ? createHash("sha256").update(JSON.stringify(
      blocked.map(upstream => [upstream.id, upstream.attempt, upstream.notifiedFailureKey])
    )).digest("hex") : undefined,
  };
}

export function dagUpstreamContext(node: LegionDagNode, dependencies: readonly LegionDagNode[]): string | undefined {
  if (!dependencies.length || node.onUpstreamFailure !== "continue") return undefined;
  const lines = dependencies.map(upstream => {
    const detail = concise(upstream.failureReason ?? upstream.summary);
    return `- ${upstream.id}: ${upstream.status}${detail ? ` — ${detail}` : ""}`;
  });
  return `[Upstream DAG Context]\n${lines.join("\n")}`;
}
