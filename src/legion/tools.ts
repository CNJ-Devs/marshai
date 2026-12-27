import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EffortLevelSchema } from "../config.js";
import type { LegionEngine } from "./engine.js";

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

/** Registers `marshai_legion` and `marshai_board` MCP tools for multi-agent legion orchestration. */
export function registerLegionTools(
  server: McpServer,
  engine: LegionEngine
): void {
  server.registerTool(
    "marshai_legion",
    {
      title: "Manage Multi-Agent Legion",
      description:
        "Create, inspect, and orchestrate a persistent multi-agent MarshAI legion (workers, shard groups, fork, warm model switching, channels, plans, stall checks, and overview).",
      inputSchema: {
        action: z
          .enum([
            "create",
            "list",
            "status",
            "title",
            "models",
            "add",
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
    async (args) => {
      try {
        switch (args.action) {
          case "list":
            return jsonResult({ legions: engine.listLegions(args.limit ?? 50) });
          case "models":
            return jsonResult(engine.listModels());
          case "create": {
            if (!args.title || !args.cwd) {
              throw new Error('action="create" requires "title" and "cwd".');
            }
            return jsonResult(
              engine.createLegion({
                title: args.title,
                goal: args.goal,
                cwd: args.cwd,
                maxAutoWakeHops: args.max_auto_wake_hops,
              })
            );
          }
          case "status": {
            if (!args.legion_id) throw new Error('action="status" requires "legion_id".');
            return jsonResult(engine.getStatus(args.legion_id));
          }
          case "title": {
            if (!args.legion_id || !args.title) {
              throw new Error('action="title" requires "legion_id" and "title".');
            }
            return jsonResult({ legion: engine.setTitle(args.legion_id, args.title, args.goal) });
          }
          case "add": {
            if (!args.legion_id || !args.name || !args.brief) {
              throw new Error('action="add" requires "legion_id", "name", and "brief".');
            }
            return jsonResult(
              await engine.addWorker({
                legionId: args.legion_id,
                name: args.name,
                role: args.role,
                brief: args.brief,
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
              })
            );
          }
          case "switch_model": {
            if (!args.legion_id || !args.name) {
              throw new Error('action="switch_model" requires "legion_id" and "name".');
            }
            return jsonResult(
              engine.switchModel({
                legionId: args.legion_id,
                name: args.name,
                executor: args.executor,
                model: args.model,
                effort: args.effort,
              })
            );
          }
          case "kill": {
            if (!args.legion_id || !args.name) {
              throw new Error('action="kill" requires "legion_id" and "name".');
            }
            return jsonResult(
              await engine.killMember({
                legionId: args.legion_id,
                name: args.name,
                force: args.force,
              })
            );
          }
          case "channel": {
            if (!args.legion_id || !args.channel_action) {
              throw new Error('action="channel" requires "legion_id" and "channel_action".');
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
            if (!args.legion_id) throw new Error('action="finish" requires "legion_id".');
            return jsonResult({ legion: engine.finishLegion(args.legion_id, args.summary) });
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
        "Post messages (supporting @member, @all, @#channel, #seq, [done]/[checkpoint]/[stall]/[quota], Screenshot: refs), read board history, or wait for new board updates.",
      inputSchema: {
        action: z.enum(["post", "read", "wait"]).describe("Board action."),
        legion_id: z.string().min(1).describe("Target legion ID."),
        author: z.string().optional().describe("Message author (default: 'coordinator')."),
        text: z.string().optional().describe("Message body when action='post'."),
        channel: z.string().optional().describe("Board channel (default: 'main')."),
        since_seq: z.number().int().min(0).optional().describe("Return messages with seq > since_seq."),
        limit: z.number().int().min(1).max(200).optional().describe("Max messages to return."),
        wake: z.boolean().optional().describe("Wake mentioned waiting/stopped workers on post (default: true)."),
        timeout_ms: z.number().int().min(0).max(3_600_000).optional().describe("Wait timeout in ms when action='wait'."),
      },
    },
    async (args) => {
      try {
        switch (args.action) {
          case "post": {
            if (!args.text) throw new Error('action="post" requires "text".');
            return jsonResult(
              await engine.postMessage({
                legionId: args.legion_id,
                author: args.author ?? "coordinator",
                text: args.text,
                channel: args.channel,
                wake: args.wake,
              })
            );
          }
          case "read":
            return jsonResult(
              engine.readBoard({
                legionId: args.legion_id,
                channel: args.channel,
                sinceSeq: args.since_seq,
                author: args.author,
                limit: args.limit,
              })
            );
          case "wait":
            return jsonResult(
              await engine.waitBoard({
                legionId: args.legion_id,
                sinceSeq: args.since_seq,
                channel: args.channel,
                timeoutMs: args.timeout_ms,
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
