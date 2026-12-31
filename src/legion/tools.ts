import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { LoggingLevel } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { EffortLevelSchema } from "../config.js";
import {
  BOARD_ANNOTATIONS,
  type HighRiskConfirmationRequest,
  type HighRiskConfirmationResult,
  toolProgressCallback,
  WORKSPACE_MUTATING_ANNOTATIONS,
} from "../hosts/primitives.js";
import type { HostDashboardContext } from "../hosts/types.js";
import { MARSHAI_LEGION_ID_ENV, MARSHAI_MEMBER_NAME_ENV } from "../runner.js";
import { InterventionTier } from "../takeover-store.js";
import { DagNodeInputSchema } from "./dag.js";
import type { LegionEngine } from "./engine.js";
import { formatMemberAction } from "./intervention.js";
import { LegionOutcomeSchema } from "./store.js";
import { WargameConfigSchema, WargameProfileSchema } from "./wargame.js";

function jsonResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function wargameResult({ legion, wargame, members, verdict }: ReturnType<LegionEngine["getWargameStatus"]>) {
  return jsonResult({
    legion_id: legion.legionId, legion, base_commit: wargame.baseCommit,
    max_concurrency: wargame.config.maxConcurrency, judge: wargame.config.judge,
    verdict,
    candidates: wargame.candidates.map(item => ({
      name: item.name, status: item.status, task_id: item.revision || item.launchFailed ? undefined : item.taskId,
      worktree_branch: item.worktreeBranch,
      worktree_path: members.find(member => member.name === item.name)?.worktreePath,
      ...(item.launchFailed ? { launch_failed: true } : {}),
    })),
  });
}

const PlanStepSchema = z.object({
  title: z.string().min(1),
  status: z.enum(["pending", "in_progress", "done", "blocked", "skipped"]),
  owner: z.string().optional(),
});

const ViewGroupSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  members: z.array(z.string().min(1)),
  status: z.enum(["pending", "active", "done", "blocked"]),
});

const MissionDagNodeSchema = DagNodeInputSchema.extend({
  member_name: DagNodeInputSchema.shape.memberName,
  depends_on: DagNodeInputSchema.shape.dependsOn,
  on_upstream_failure: DagNodeInputSchema.shape.onUpstreamFailure,
  timeout_ms: DagNodeInputSchema.shape.timeoutMs,
}).transform(({ member_name, depends_on, on_upstream_failure, timeout_ms, ...node }, ctx) => {
  if ((member_name !== undefined && node.memberName !== undefined) ||
      (depends_on !== undefined && node.dependsOn !== undefined) ||
      (on_upstream_failure !== undefined && node.onUpstreamFailure !== undefined) ||
      (timeout_ms !== undefined && node.timeoutMs !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Specify each DAG node field only once." });
    return z.NEVER;
  }
  return {
    ...node,
    memberName: member_name ?? node.memberName,
    dependsOn: depends_on ?? node.dependsOn,
    onUpstreamFailure: on_upstream_failure ?? node.onUpstreamFailure,
    timeoutMs: timeout_ms ?? node.timeoutMs,
  };
});

export interface RegisterLegionToolsOptions {
  confirmHighRiskAction?: (
    req: HighRiskConfirmationRequest
  ) => Promise<HighRiskConfirmationResult>;
  resolveEffectiveSandbox?: (
    executor: string | undefined,
    sandboxOverride: "read-only" | "workspace-write" | "danger-full-access" | undefined
  ) => "read-only" | "workspace-write" | "danger-full-access" | undefined;
  getOpenBoardHint?: (ctx: HostDashboardContext) => string | undefined;
  onLifecycleLog?: (level: LoggingLevel, data: Record<string, unknown>) => void;
}

export function registerLegionTools(
  server: McpServer,
  engine: LegionEngine,
  options?: RegisterLegionToolsOptions
): void {
  server.registerTool(
    "marshai_mission",
    {
      title: "Manage Multi-Agent Missions",
      description:
        "Create and coordinate a persistent mission for a MarshAI Legion. Manage workers, steering, human takeovers, task DAGs, shard groups, forks, warm model switches, channels, and plans. Check for stalls or view progress.",
      annotations: WORKSPACE_MUTATING_ANNOTATIONS,
      inputSchema: {
        action: z
          .enum([
            "create",
            "list",
            "status",
            "title",
            "models",
            "add",
            "configure_member",
            "switch_model",
            "take_over",
            "resume_takeover",
            "steer",
            "kill",
            "channel",
            "plan",
            "dag",
            "stall",
            "finish",
            "overview",
          ])
          .describe("Mission operation to execute."),
        legion_id: z.string().optional().describe("Target legion ID (required for most actions except create/list/models)."),
        title: z.string().optional().describe("Legion title (for create/title)."),
        goal: z.string().optional().describe("Legion goal description."),
        cwd: z.string().optional().describe("Working directory path (required for create; optional override for add)."),
        name: z.string().optional().describe("Member name or channel name."),
        role: z
          .enum(["coordinator", "worker", "monitor", "narrator"])
          .optional()
          .describe("Role for newly added member."),
        brief: z.string().optional().describe("Public assignment brief posted on the legion board."),
        silent_threshold_ms: z.number().int().positive().safe().nullish().describe(
          "For add/configure_member: alert after this many ms without task or board activity. Null restores the default (10 min)."
        ),
        status_note: z.string().trim().min(1).max(240).nullish().describe(
          "For add/configure_member: expected phase shown in the overview. Null clears the note."
        ),
        executor: z.string().optional().describe("Executor profile name."),
        model: z.string().optional().describe("Model override."),
        effort: EffortLevelSchema.optional().describe("Reasoning/effort level override."),
        sandbox: z
          .enum(["read-only", "workspace-write", "danger-full-access"])
          .optional()
          .describe("Sandbox mode override."),
        workspace: z
          .enum(["inherit", "share", "branch"])
          .optional()
          .describe("Workspace isolation mode (inherit shares cwd; share/branch create managed worktree)."),
        fork: z.string().optional().describe("Existing member name to fork context from."),
        n: z.number().int().min(1).max(32).optional().describe("Number of homogeneous worker clones (<name>-1..n)."),
        tasks: z.array(z.string().min(1)).optional().describe("Per-worker slice descriptions (<name>-1..k)."),
        channels: z.array(z.string().min(1)).optional().describe("Initial channel subscriptions for added worker(s)."),
        channel_action: z
          .enum(["create", "list", "subscribe", "unsubscribe", "archive"])
          .optional()
          .describe("Channel sub-action when action='channel'."),
        member: z.string().optional().describe("Member name for channel subscribe/unsubscribe."),
        description: z.string().optional().describe("Channel description."),
        steps: z.array(PlanStepSchema).optional().describe("Plan checklist steps when action='plan'."),
        dag_action: z.enum(["add", "status", "retry", "reconcile"]).optional()
          .describe("Add and start ready nodes, inspect status, retry a failed or blocked node, or reconcile persisted tasks."),
        dag_nodes: z.array(MissionDagNodeSchema).min(1).optional()
          .describe("Nodes for dag_action=add. depends_on lists node IDs. on_upstream_failure defaults to block. Use continue to wait for all outcomes."),
        node_id: z.string().min(1).optional().describe("Node to retry with optional brief, executor, model, effort, sandbox, cwd, workspace or timeout_ms overrides."),
        view_groups: z.array(ViewGroupSchema).optional().describe("Optional UI overview groups when action='plan'."),
        summary: z.string().optional().describe("Summary message for finish or view."),
        outcome: LegionOutcomeSchema.optional().describe(
          'Terminal outcome when action="finish": "completed" (default), "partial", or "cancelled".'
        ),
        force: z.boolean().optional().describe("Force kill even when managed worktree has uncommitted changes."),
        failover: z.boolean().optional().describe("For switch_model after quota exhaustion, select a ready isolated sibling account."),
        wake: z.boolean().optional().describe("For switch_model: automatically wake the switched member with handoff context."),
        reason: z.string().optional().describe("Reason for take_over or switch_model."),
        tier: InterventionTier.optional().describe("Human intervention tier for take_over. Defaults to deep_takeover."),
        instruction: z.string().optional().describe("Required direction for steer or optional reply for resume_takeover."),
        continue_run: z.boolean().optional().describe("Set false to resolve a takeover without launching another task."),
        check_health: z.boolean().optional().describe("For models: run live CLI auth & quota healthchecks."),
        include_models: z
          .boolean()
          .optional()
          .describe("For models: query live CLI model catalogs via Exogent (deduplicated per adapter/profile)."),
        auto_monitor: z.boolean().optional().describe("For create: enable active background stall monitor alerts."),
        monitor_interval_ms: z.number().int().min(1000).optional().describe("For create: stall monitor check interval in ms."),
        limit: z.number().int().min(1).max(100).optional().describe("Max legions to return for list."),
        wait_ms: z.number().int().min(0).optional().describe("Initial wait for add, steer or resume_takeover."),
        timeout_ms: z
          .number()
          .int()
          .refine((v) => v === 0 || v >= 1000, {
            message: "timeout_ms must be 0 or >= 1000",
          })
          .optional(),
        max_auto_wake_hops: z.number().int().min(0).max(20).optional(),
      },
    },
    async (args, extra) => {
      try {
        if (args.legion_id && !["create", "list", "models"].includes(args.action)) {
          engine.requireMission(args.legion_id);
        }
        switch (args.action) {
          case "list":
            return jsonResult({ legions: engine.listLegions(args.limit ?? 50, "mission") });
          case "models":
            return jsonResult(
              await engine.listModels({
                checkHealth: args.check_health,
                includeModels: args.include_models,
              })
            );
          case "create": {
            engine.assertCommanderAllowed();
            if (!args.title || !args.cwd) {
              throw new Error('action="create" requires "title" and "cwd".');
            }
            const created = engine.createLegion({
              title: args.title,
              goal: args.goal,
              cwd: args.cwd,
              maxAutoWakeHops: args.max_auto_wake_hops,
              autoMonitor: args.auto_monitor,
              monitorIntervalMs: args.monitor_interval_ms,
            });
            options?.onLifecycleLog?.("info", {
              event: "legion_create",
              legion_id: created.legion.legionId,
              title: created.legion.title,
            });
            const openBoard = options?.getOpenBoardHint?.({
              legionId: created.legion.legionId,
              cwd: created.legion.cwd,
            });
            return jsonResult({
              ...created,
              ...(openBoard ? { open_board: openBoard } : {}),
            });
          }
          case "status": {
            if (!args.legion_id) throw new Error('action="status" requires "legion_id".');
            return jsonResult(engine.getStatus(args.legion_id));
          }
          case "title": {
            engine.assertCommanderAllowed();
            if (!args.legion_id || !args.title) {
              throw new Error('action="title" requires "legion_id" and "title".');
            }
            return jsonResult({ legion: engine.setTitle(args.legion_id, args.title, args.goal) });
          }
          case "add": {
            engine.assertCommanderAllowed();
            if (!args.legion_id || !args.name || !args.brief) {
              throw new Error('action="add" requires "legion_id", "name", and "brief".');
            }
            const effectiveSandbox =
              options?.resolveEffectiveSandbox?.(args.executor, args.sandbox) ?? args.sandbox;
            if (effectiveSandbox === "danger-full-access" && options?.confirmHighRiskAction) {
              const check = await options.confirmHighRiskAction({
                action: "marshai_mission(add, sandbox=danger-full-access)",
                message: `Allow adding worker "${args.name}" to legion "${args.legion_id}" with sandbox="danger-full-access"?`,
                detail: "danger-full-access disables workspace sandbox containment for the spawned worker CLI.",
                signal: extra?.signal,
              });
              if (!check.allowed) {
                return jsonResult({ error: check.reason ?? "Action declined." }, true);
              }
            }
            const added = await engine.addWorker({
              legionId: args.legion_id,
              name: args.name,
              role: args.role,
              brief: args.brief,
              silentThresholdMs: args.silent_threshold_ms ?? undefined,
              statusNote: args.status_note ?? undefined,
              executor: args.executor,
              model: args.model,
              effort: args.effort,
              sandbox: args.sandbox,
              cwd: args.cwd,
              workspace: args.workspace,
              fork: args.fork,
              n: args.n,
              tasks: args.tasks,
              channels: args.channels,
              waitMs: args.wait_ms,
              timeoutMs: args.timeout_ms,
            });
            options?.onLifecycleLog?.("info", {
              event: "legion_add",
              legion_id: args.legion_id,
              members: added.added.map((m) => m.name),
            });
            const openBoard = options?.getOpenBoardHint?.({
              legionId: args.legion_id,
              cwd: added.legion.cwd,
            });
            return jsonResult({
              ...added,
              ...(openBoard ? { open_board: openBoard } : {}),
            });
          }
          case "configure_member": {
            if (!args.legion_id || !args.name) {
              throw new Error('action="configure_member" requires "legion_id" and "name".');
            }
            return jsonResult(await engine.configureMember({
              legionId: args.legion_id,
              name: args.name,
              silentThresholdMs: args.silent_threshold_ms,
              statusNote: args.status_note,
            }));
          }
          case "take_over":
          case "resume_takeover":
          case "steer": {
            if (!args.legion_id || !args.name) {
              throw new Error(`action="${args.action}" requires "legion_id" and "name".`);
            }
            const target = { legionId: args.legion_id, name: args.name };
            if (args.action === "take_over") {
              return jsonResult(formatMemberAction(await engine.takeOverMember({
                ...target, tier: args.tier, reason: args.reason,
              })));
            }
            const timing = { waitMs: args.wait_ms, timeoutMs: args.timeout_ms };
            if (args.action === "resume_takeover") {
              return jsonResult(formatMemberAction(await engine.resumeMemberTakeover({
                ...target, ...timing, instruction: args.instruction, continueRun: args.continue_run,
              })));
            }
            if (!args.instruction?.trim()) throw new Error('action="steer" requires "instruction".');
            return jsonResult(formatMemberAction(await engine.steerMember({
              ...target, ...timing, instruction: args.instruction,
            })));
          }
          case "switch_model": {
            engine.assertCommanderAllowed();
            if (!args.legion_id || !args.name) {
              throw new Error('action="switch_model" requires "legion_id" and "name".');
            }
            const switched = await engine.switchModel({
              legionId: args.legion_id,
              name: args.name,
              executor: args.executor,
              model: args.model,
              effort: args.effort,
              wake: args.wake, failover: args.failover,
              reason: args.reason,
            });
            options?.onLifecycleLog?.("info", {
              event: "legion_switch_model",
              legion_id: args.legion_id,
              member: args.name,
              executor: switched.member.executor,
              model: switched.member.model,
            });
            return jsonResult(switched);
          }
          case "kill": {
            engine.assertCommanderAllowed();
            if (!args.legion_id || !args.name) {
              throw new Error('action="kill" requires "legion_id" and "name".');
            }
            if (args.force === true && options?.confirmHighRiskAction) {
              const check = await options.confirmHighRiskAction({
                action: "marshai_mission(kill, force=true)",
                message: `Force-kill legion member "${args.name}" in "${args.legion_id}"?`,
                detail: "force=true bypasses dirty-worktree protection and removes the member's managed worktree.",
                signal: extra?.signal,
              });
              if (!check.allowed) {
                return jsonResult({ error: check.reason ?? "Action declined." }, true);
              }
            }
            const killed = await engine.killMember({
              legionId: args.legion_id,
              name: args.name,
              force: args.force,
            });
            options?.onLifecycleLog?.("notice", {
              event: "legion_kill",
              legion_id: args.legion_id,
              member: args.name,
              force: Boolean(args.force),
            });
            return jsonResult(killed);
          }
          case "channel": {
            if (!args.legion_id || !args.channel_action) {
              throw new Error('action="channel" requires "legion_id" and "channel_action".');
            }
            if (args.channel_action !== "list") {
              engine.assertCommanderAllowed();
            }
            return jsonResult(
              engine.manageChannel({
                legionId: args.legion_id,
                action: args.channel_action,
                name: args.name,
                description: args.description,
                member: args.member,
              })
            );
          }
          case "plan": {
            engine.assertCommanderAllowed();
            if (!args.legion_id) throw new Error('action="plan" requires "legion_id".');
            return jsonResult(
              engine.updatePlan({
                legionId: args.legion_id,
                goal: args.goal,
                steps: args.steps,
                ...(args.view_groups
                  ? {
                      view: {
                        ...(args.title ? { title: args.title } : {}),
                        ...(args.goal ? { goal: args.goal } : {}),
                        ...(args.summary ? { summary: args.summary } : {}),
                        groups: args.view_groups,
                      },
                    }
                  : {}),
              })
            );
          }
          case "dag": {
            const legionId = args.legion_id;
            if (!legionId || !args.dag_action) throw new Error('action="dag" requires "legion_id" and "dag_action".');
            if (args.dag_action === "status") return jsonResult(engine.getDagStatus(legionId));
            engine.assertCommanderAllowed();
            if (args.dag_action === "reconcile") return jsonResult(await engine.reconcileDag(legionId));
            const retry = args.dag_action === "retry";
            if (retry && !args.node_id) throw new Error('dag_action="retry" requires "node_id".');
            if (!retry && !args.dag_nodes) throw new Error('dag_action="add" requires "dag_nodes".');
            const current = retry ? engine.getDagStatus(legionId).nodes.find(node => node.id === args.node_id) : undefined;
            if (retry && !current) throw new Error(`DAG node "${args.node_id}" not found.`);
            const assignments = engine.resolveDagAssignments(current ? [{
              id: current.id, brief: current.brief,
              executor: args.executor ?? current.executor,
              sandbox: args.sandbox ?? (args.executor && args.executor !== current.executor ? undefined : current.sandbox),
            }] : args.dag_nodes!, options?.resolveEffectiveSandbox);
            const dangerous = assignments.filter(node => node.sandbox === "danger-full-access");
            if (dangerous.length && options?.confirmHighRiskAction) {
              const check = await options.confirmHighRiskAction({
                action: `marshai_mission(dag, ${args.dag_action}, sandbox=danger-full-access)`,
                message: `Allow DAG nodes ${dangerous.map(node => node.id).join(", ")} in "${legionId}" to run with sandbox="danger-full-access"?`,
                detail: "These workers can run without workspace sandbox containment when their dependencies settle.",
                signal: extra?.signal,
              });
              if (!check.allowed) return jsonResult({ error: check.reason ?? "Action declined." }, true);
            }
            if (current) {
              return jsonResult(await engine.retryDagNode({
                legionId, nodeId: current.id, brief: args.brief, executor: assignments[0].executor,
                model: args.model, effort: args.effort, sandbox: assignments[0].sandbox,
                cwd: args.cwd, workspace: args.workspace, timeoutMs: args.timeout_ms,
              }));
            }
            return jsonResult(await engine.addDagNodes({ legionId, nodes: assignments }));
          }
          case "stall": {
            if (!args.legion_id) throw new Error('action="stall" requires "legion_id".');
            return jsonResult(engine.checkStall(args.legion_id));
          }
          case "finish": {
            engine.assertCommanderAllowed();
            if (!args.legion_id) throw new Error('action="finish" requires "legion_id".');
            const finished = engine.finishLegion(args.legion_id, args.summary, args.outcome);
            options?.onLifecycleLog?.("info", {
              event: "legion_finish",
              legion_id: finished.legionId,
              outcome: finished.outcome,
            });
            return jsonResult({ legion: finished });
          }
          case "overview": {
            if (!args.legion_id) throw new Error('action="overview" requires "legion_id".');
            return jsonResult(engine.buildOverview(args.legion_id));
          }
        }
      } catch (err) {
        return jsonResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  server.registerTool(
    "marshai_wargame",
    {
      title: "Compare Isolated Wargame Candidates",
      description:
        "Run one goal in independent Git worktrees. Compare candidate facts, request a blind read-only verdict, revise, promote or dismiss by codename.",
      annotations: WORKSPACE_MUTATING_ANNOTATIONS,
      inputSchema: {
        action: z.enum(["create", "list", "status", "matrix", "judge", "promote", "revise", "dismiss"]),
        legion_id: z.string().min(1).optional().describe("Wargame ID returned by create."),
        cwd: z.string().trim().min(1).optional().describe("Git working directory for create."),
        goal: z.string().trim().min(1).optional().describe("Shared assignment for every candidate."),
        title: z.string().optional(),
        candidates: z.array(WargameProfileSchema).min(1).optional()
          .describe("Executor names or profiles with optional executor, model, effort and sandbox."),
        sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
        max_concurrency: WargameConfigSchema.shape.maxConcurrency.optional().describe("Concurrent candidates, default 3."),
        timeout_ms: WargameConfigSchema.shape.timeoutMs,
        judge: WargameConfigSchema.shape.judge.optional().describe("Enable judging at create. When false, judge requires an explicit override."),
        judges: WargameConfigSchema.shape.judges.describe("Read-only judge profiles for create or judge. Each receives a separate blind order."),
        judge_executor: z.string().trim().min(1).optional().describe("Single read-only judge override."),
        instructions: z.string().trim().min(1).optional().describe("Additional blind evaluation criteria."),
        wait_ms: z.number().int().nonnegative().safe().optional()
          .describe("Wait for judge tasks in milliseconds. If still running, keep this host open and check status for the verdict."),
        candidate: z.string().min(1).optional().describe("Candidate codename, e.g. cand-1."),
        executor: z.string().trim().min(1).optional().describe("For revise, hand off to another isolated account of the same family."),
        failover: z.boolean().optional().describe("For revise after quota exhaustion, select a ready isolated sibling account."),
        feedback: z.string().trim().min(1).optional().describe("Private instructions for revise."),
        mode: z.enum(["merge", "pr"]).optional().describe("Merge locally or push the candidate branch for a PR."),
        target_branch: z.string().min(1).optional(),
        strategy: z.enum(["ff", "merge", "squash"]).optional(),
        remote: z.string().min(1).optional(),
        open_pr: z.boolean().optional().describe("Also open a PR with gh in pr mode."),
        dismiss_others: z.boolean().optional().describe("Dismiss other candidates safely after a successful promotion."),
        force: z.boolean().optional().describe("Allow dismissal of an uncommitted checkout after approval."),
        limit: z.number().int().positive().max(100).optional(),
      },
    },
    async (args, extra) => {
      try {
        engine.assertCommanderAllowed();
        if (engine.getSessionContext().role !== "commander") throw new Error("Only the Commander can manage Wargames.");
        const confirm = async (request: HighRiskConfirmationRequest) => {
          const decision = await options?.confirmHighRiskAction?.({ ...request, mode: "fail-closed", signal: extra?.signal });
          if (decision?.allowed !== true || decision.source !== "elicitation") {
            throw new Error(decision?.reason ?? "Explicit MCP confirmation required.");
          }
          return decision;
        };
        const approveSandbox = (names: string[]) => confirm({
          action: `marshai_wargame(${args.action}, sandbox=danger-full-access)`,
          message: `Allow ${names.join(", ")} to run with sandbox="danger-full-access"?`,
          detail: "These candidates can run without workspace sandbox containment, including after waiting in the queue.",
        });
        if (args.action === "list") return jsonResult({ wargames: engine.listWargames(args.limit) });
        if (args.action === "create") {
          if (!args.goal || !args.cwd || !args.candidates) throw new Error("Create requires goal, cwd and candidates.");
          const candidates = engine.resolveWargameProfiles(args.candidates, args.sandbox, options?.resolveEffectiveSandbox);
          const dangerous = candidates.flatMap((item, i) => item.sandbox === "danger-full-access" ? [`cand-${i + 1}`] : []);
          if (dangerous.length) await approveSandbox(dangerous);
          return wargameResult(await engine.createWargame({
            cwd: args.cwd, title: args.title, goal: args.goal, candidates, maxConcurrency: args.max_concurrency,
            timeoutMs: args.timeout_ms, judge: args.judge, judges: args.judges,
          }));
        }
        const legionId = args.legion_id;
        if (!legionId) throw new Error(`${args.action} requires legion_id.`);
        if (args.action === "status") return wargameResult(await engine.reconcileWargame(legionId));
        if (args.action === "judge") {
          return jsonResult(await engine.judgeWargame({
            legionId, judges: args.judges, judgeExecutor: args.judge_executor, instructions: args.instructions,
            waitMs: args.wait_ms, timeoutMs: args.timeout_ms,
          }));
        }
        if (args.action === "matrix") {
          await engine.reconcileWargame(legionId);
          return jsonResult(engine.buildWargameMatrix(legionId));
        }
        const candidate = args.candidate;
        if (!candidate) throw new Error(`${args.action} requires candidate.`);
        const expected = engine.getWargameStatus(legionId).wargame.candidates.find(entry => entry.name === candidate);
        if (!expected) throw new Error(`Unknown Wargame candidate "${candidate}".`);
        const target = { legionId, candidate, expected };
        if (args.action === "revise") {
          if (!args.feedback) throw new Error("Revise requires feedback.");
          if (expected.sandbox === "danger-full-access") await approveSandbox([candidate]);
          return wargameResult(await engine.reviseWargameCandidate({ ...target, feedback: args.feedback, executor: args.executor, failover: args.failover }));
        }
        if (args.action === "dismiss") {
          if (args.force) await confirm({
            action: "marshai_wargame(dismiss, force=true)",
            message: `Force-dismiss ${candidate} in "${legionId}"?`,
            detail: "Uncommitted work in this managed checkout will be lost.",
          });
          return jsonResult(await engine.dismissWargameCandidate({ ...target, force: args.force }));
        }
        return jsonResult(await engine.promoteWargameCandidate({
          ...target, mode: args.mode ?? "merge", targetBranch: args.target_branch, strategy: args.strategy,
          remote: args.remote, openPr: args.open_pr, dismissOthers: args.dismiss_others, confirmFn: confirm,
        }));
      } catch (err) {
        return jsonResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    }
  );

  server.registerTool(
    "marshai_board",
    {
      title: "Legion Message Board",
      description:
        "Post messages (supporting @member, @all, @#channel, #seq, [done]/[checkpoint]/[stall]/[quota], Screenshot: refs), read board history, or wait for new board updates with progress heartbeats. Exempt from executor recursion depth limits so legion workers can collaborate directly.",
      annotations: BOARD_ANNOTATIONS,
      inputSchema: {
        action: z.enum(["post", "read", "wait"]).describe("Board action."),
        legion_id: z
          .string()
          .min(1)
          .optional()
          .describe("Target legion ID (defaults to MARSHAI_LEGION_ID inside a legion worker)."),
        author: z
          .string()
          .optional()
          .describe("Message author (defaults to MARSHAI_MEMBER_NAME inside a legion worker, else 'coordinator')."),
        text: z.string().optional().describe("Message body when action='post'."),
        channel: z.string().optional().describe("Board channel (default: 'main')."),
        since_seq: z.number().int().min(0).optional().describe("Return messages with seq > since_seq."),
        limit: z.number().int().min(1).max(200).optional().describe("Max messages to return."),
        wake: z.boolean().optional().describe("Wake mentioned waiting/stopped workers on post (default: true)."),
        mentions_only: z.boolean().optional().describe("When action='wait', only wake on messages containing @mentions."),
        mention_target: z.string().optional().describe("When action='wait', only wake on messages mentioning this member (or @all)."),
        timeout_ms: z.number().int().min(0).max(3_600_000).optional().describe("Wait timeout in ms when action='wait' (0 = wait indefinitely with progress heartbeats)."),
      },
    },
    async (args, extra) => {
      try {
        const session = engine.getSessionContext();
        const isExecutor = session.role === "executor" || session.depth >= session.maxDepth;
        const envLegionId = process.env[MARSHAI_LEGION_ID_ENV]?.trim();
        const envMemberName = process.env[MARSHAI_MEMBER_NAME_ENV]?.trim();

        if (isExecutor && (!envLegionId || !envMemberName)) {
          throw new Error(
            "Only assigned legion workers (with MARSHAI_LEGION_ID and MARSHAI_MEMBER_NAME) may access marshai_board from an executor context."
          );
        }

        let legionId = args.legion_id ?? envLegionId;
        if (isExecutor && envLegionId) {
          if (args.legion_id && args.legion_id !== envLegionId) {
            throw new Error(
              `Executor workers may only access their assigned legion "${envLegionId}".`
            );
          }
          legionId = envLegionId;
        }
        if (!legionId) {
          throw new Error(
            'Missing "legion_id" (pass legion_id or run inside a legion worker with MARSHAI_LEGION_ID).'
          );
        }

        const effectiveAuthor =
          isExecutor && envMemberName
            ? envMemberName
            : args.author ?? envMemberName ?? "coordinator";
        if (
          args.action === "post" &&
          isExecutor &&
          envMemberName &&
          args.author &&
          args.author !== envMemberName
        ) {
          throw new Error(
            `Executor worker "${envMemberName}" cannot spoof board author "${args.author}".`
          );
        }

        switch (args.action) {
          case "post": {
            if (!args.text) throw new Error('action="post" requires "text".');
            return jsonResult(
              await engine.postMessage({
                legionId,
                author: effectiveAuthor,
                text: args.text,
                channel: args.channel,
                // Workers post to the shared board without spawning nested peer processes in their own short-lived MCP process.
                wake: isExecutor ? false : args.wake,
              })
            );
          }
          case "read":
            return jsonResult(
              engine.readBoard({
                legionId,
                viewer: isExecutor ? effectiveAuthor : undefined,
                channel: args.channel,
                sinceSeq: args.since_seq,
                author: args.author,
                limit: args.limit,
              })
            );
          case "wait":
            return jsonResult(
              await engine.waitBoard({
                legionId,
                viewer: isExecutor ? effectiveAuthor : undefined,
                sinceSeq: args.since_seq,
                channel: args.channel,
                mentionsOnly: args.mentions_only,
                mentionTarget: args.mention_target,
                timeoutMs: args.timeout_ms,
                signal: extra?.signal,
                onProgress: toolProgressCallback(extra),
              })
            );
        }
      } catch (err) {
        return jsonResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );
}
