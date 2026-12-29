import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { LoggingLevel, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { EffortLevelSchema } from "../config.js";
import {
  BOARD_ANNOTATIONS,
  type HighRiskConfirmationRequest,
  type HighRiskConfirmationResult,
  WORKSPACE_MUTATING_ANNOTATIONS,
} from "../hosts/primitives.js";
import type { HostDashboardContext } from "../hosts/types.js";
import { MARSHAI_LEGION_ID_ENV, MARSHAI_MEMBER_NAME_ENV } from "../runner.js";
import type { BoardWaitProgressEvent, LegionEngine } from "./engine.js";

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

function createBoardProgressReporter(
  extra?: ToolExtra
): ((event: BoardWaitProgressEvent) => void) | undefined {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined) {
    return undefined;
  }
  return (event) => {
    void extra
      ?.sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress: event.progress,
          message: event.message,
        },
      })
      .catch(() => undefined);
  };
}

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

/** Registers `marshai_legion` and `marshai_board` MCP tools for multi-agent legion orchestration. */
export function registerLegionTools(
  server: McpServer,
  engine: LegionEngine,
  options?: RegisterLegionToolsOptions
): void {
  server.registerTool(
    "marshai_legion",
    {
      title: "Manage Multi-Agent Legion",
      description:
        "Create, inspect, and orchestrate a persistent multi-agent MarshAI legion (workers, shard groups, fork, warm model switching, channels, plans, stall checks, and overview).",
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
            "kill",
            "channel",
            "plan",
            "stall",
            "finish",
            "overview",
          ])
          .describe("Legion operation to execute."),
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
        view_groups: z.array(ViewGroupSchema).optional().describe("Optional UI overview groups when action='plan'."),
        summary: z.string().optional().describe("Summary message for finish or view."),
        force: z.boolean().optional().describe("Force kill even when managed worktree has uncommitted changes."),
        wake: z.boolean().optional().describe("For switch_model: automatically wake the switched member with handoff context."),
        reason: z.string().optional().describe("For switch_model: reason posted on the board."),
        check_health: z.boolean().optional().describe("For models: run live CLI auth & quota healthchecks."),
        auto_monitor: z.boolean().optional().describe("For create: enable active background stall monitor alerts."),
        monitor_interval_ms: z.number().int().min(1000).optional().describe("For create: stall monitor check interval in ms."),
        limit: z.number().int().min(1).max(100).optional().describe("Max legions to return for list."),
        wait_ms: z.number().int().min(0).optional().describe("Optional initial wait_ms when adding worker(s)."),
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
        switch (args.action) {
          case "list":
            return jsonResult({ legions: engine.listLegions(args.limit ?? 50) });
          case "models":
            return jsonResult(
              await engine.listModels({ checkHealth: args.check_health })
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
                action: "marshai_legion(add, sandbox=danger-full-access)",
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
              wake: args.wake,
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
                action: "marshai_legion(kill, force=true)",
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
          case "stall": {
            if (!args.legion_id) throw new Error('action="stall" requires "legion_id".');
            return jsonResult(engine.checkStall(args.legion_id));
          }
          case "finish": {
            engine.assertCommanderAllowed();
            if (!args.legion_id) throw new Error('action="finish" requires "legion_id".');
            const finished = engine.finishLegion(args.legion_id, args.summary);
            options?.onLifecycleLog?.("info", {
              event: "legion_finish",
              legion_id: finished.legionId,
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
                sinceSeq: args.since_seq,
                channel: args.channel,
                mentionsOnly: args.mentions_only,
                mentionTarget: args.mention_target,
                timeoutMs: args.timeout_ms,
                signal: extra?.signal,
                onProgress: createBoardProgressReporter(extra),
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
