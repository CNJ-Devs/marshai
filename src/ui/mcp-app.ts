import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { APP_MIME_TYPE as MCP_APP_MIME_TYPE } from "endogent/contracts";
import { defineAppOnlyToolMeta, defineAppSurface } from "endogent/server";
import { z } from "zod";
import { EffortLevelSchema } from "../config.js";
import { LegionOutcomeSchema } from "../legion/store.js";
import { genericFallbackHostAdapter } from "../hosts/adapters.js";
import {
  CANCEL_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS,
  WORKSPACE_MUTATING_ANNOTATIONS,
} from "../hosts/primitives.js";
import { MARSHAI_VERSION } from "../runtime.js";
import { loadDashboardHtml } from "./html.js";
import { getMarshaiMcpIcons } from "./icons.js";
import {
  dashboardControlFields,
  LEGION_RAW_FILES,
  TaskStatusMismatchError,
  type MarshaiDashboardService,
  type LegionActionRequest,
} from "./service.js";

export const DASHBOARD_RESOURCE_URI = "ui://marshai/dashboard.html";
export { MCP_APP_MIME_TYPE };
const DASHBOARD_RESOURCE_NAME = "marshai-dashboard-app";

function appStructuredResult(summaryText: string, data: Record<string, unknown>, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: summaryText,
      },
    ],
    structuredContent: data,
    ...(isError ? { isError: true } : {}),
  };
}

function appErrorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return appStructuredResult(message, { error: message }, true);
}

const TaskStatusSchema = z.enum(["running", "completed", "failed", "cancelled", "timed_out"]);
const TaskStatusFilterSchema = z.enum(["all", "running", "completed", "failed", "cancelled", "timed_out"]);

/** Registers the MarshAI MCP App resource, entrypoint tool, and app-only backend tools. */
export function registerDashboardMcpApp(
  server: McpServer,
  service: MarshaiDashboardService,
  options?: { dashboardToolMeta?: Record<string, unknown> }
): void {
  const effectiveDashboardToolMeta: Record<string, unknown> =
    options?.dashboardToolMeta ?? genericFallbackHostAdapter.getDashboardToolMeta({}, DASHBOARD_RESOURCE_URI);
  const isOpenAiDualMode = typeof effectiveDashboardToolMeta["openai/outputTemplate"] === "string";
  const appOnlyMeta = {
    ...defineAppOnlyToolMeta(),
    ...(isOpenAiDualMode && {
      "openai/widgetAccessible": true,
      "openai/visibility": "private",
    }),
  };
  const openAiWidgetCsp =
    isOpenAiDualMode &&
    effectiveDashboardToolMeta["openai/widgetCSP"] &&
    typeof effectiveDashboardToolMeta["openai/widgetCSP"] === "object"
      ? effectiveDashboardToolMeta["openai/widgetCSP"]
      : undefined;
  const dashboardResourceMeta: Record<string, unknown> = {
    ui: {
      prefersBorder: false,
    },
    ...(openAiWidgetCsp ? { "openai/widgetCSP": openAiWidgetCsp } : {}),
  };

  server.registerResource(
    DASHBOARD_RESOURCE_NAME,
    DASHBOARD_RESOURCE_URI,
    {
      title: "MarshAI Dashboard",
      description: "Live visual task dashboard, activity timeline, output viewer, and executor health panel for MarshAI.",
      mimeType: MCP_APP_MIME_TYPE,
      icons: getMarshaiMcpIcons(),
      _meta: dashboardResourceMeta,
    },
    async () => {
      // Overrides are resolved at read time and may predate the data-build HTML attribute.
      const html = loadDashboardHtml();
      const surface = defineAppSurface({
        name: DASHBOARD_RESOURCE_NAME,
        uri: DASHBOARD_RESOURCE_URI,
        snapshot: {
          html,
          build: MARSHAI_VERSION,
          bytes: Buffer.byteLength(html),
          uiSha256: createHash("sha256").update(html).digest("hex"),
        },
      });
      const [content] = surface.read().contents;
      return { contents: [{ ...content, _meta: dashboardResourceMeta }] };
    }
  );

  // Model-facing + side-pane / global entrypoint tool. All arguments are optional
  // so Antigravity entrypoint launches work cleanly with `{}`.
  server.registerTool(
    "marshai_dashboard",
    {
      title: "MarshAI",
      description:
        "Open or focus the live MarshAI visual dashboard (task fleet status, real-time activity timeline, structured/Markdown output viewer, worktree diff, and executor health). All arguments are optional.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        task_id: z
          .string()
          .optional()
          .describe("Optional task_id to focus immediately in the dashboard."),
        legion_id: z
          .string()
          .optional()
          .describe("Optional legion_id to focus immediately in the dashboard."),
        cwd: z
          .string()
          .optional()
          .describe("Optional repository cwd filter to pre-apply."),
        status: TaskStatusFilterSchema.optional().describe(
          "Optional initial status filter."
        ),
        view: z
          .enum(["legions", "tasks", "stats", "commanders"])
          .optional()
          .describe("Optional initial view (legions, tasks, stats, or commanders)."),
      },
      _meta: effectiveDashboardToolMeta,
    },
    async (args) => {
      try {
        const bootstrap = service.getBootstrapPayload({
          task_id: args.task_id,
          legion_id: args.legion_id,
          cwd: args.cwd,
          status: args.status,
          view: args.view,
        });
        const counts = bootstrap.snapshot.status_counts;
        const sw = bootstrap.legions_summary;
        const text = `MarshAI dashboard ready (${sw.active} active legions, ${counts.running} running, ${counts.all} total tasks).`;
        return appStructuredResult(
          text,
          bootstrap as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  // App-only backend tools (hidden from the LLM context, callable only by the MCP App frame).
  server.registerTool(
    "marshai_app_tasks",
    {
      title: "Dashboard: List Tasks",
      description: "App-only endpoint returning filtered MarshAI tasks, facet counts, and live tail headlines.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        status: TaskStatusFilterSchema.optional(),
        executor: z.string().optional(),
        cwd: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const data = service.listTasks(args);
        return appStructuredResult(
          `${data.tasks.length} tasks (${data.status_counts.running} running)`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_task_detail",
    {
      title: "Dashboard: Task Detail",
      description: "App-only endpoint returning bounded prompt, structured result, raw/Markdown output, and resume lineage.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        task_id: z.string().min(1),
      },
      _meta: appOnlyMeta,
    },
    async ({ task_id }) => {
      try {
        const data = service.getTaskDetail(task_id);
        return appStructuredResult(
          `Detail for ${data.task.task_id}`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_task_log",
    {
      title: "Dashboard: Task Log Window",
      description: "App-only endpoint returning bounded incremental activity timeline events and/or raw log lines.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        task_id: z.string().min(1),
        mode: z.enum(["timeline", "raw", "both"]).optional(),
        cursor_byte: z.number().int().min(0).optional(),
        before_byte: z.number().int().min(0).optional(),
        max_bytes: z.number().int().min(4096).max(524288).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const data = service.getTaskLog({
          taskId: args.task_id,
          mode: args.mode,
          cursorByte: args.cursor_byte,
          beforeByte: args.before_byte,
          maxBytes: args.max_bytes,
        });
        return appStructuredResult(
          `Log window ${data.start_byte}-${data.end_byte}/${data.file_size}`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_task_diff",
    {
      title: "Dashboard: Task Git Diff",
      description: "App-only on-demand read-only Git status and bounded unified diff for a task worktree or cwd.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        task_id: z.string().min(1),
        max_diff_bytes: z.number().int().min(4096).max(131072).optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ task_id, max_diff_bytes }) => {
      try {
        const data = service.getTaskDiff(task_id, max_diff_bytes);
        return appStructuredResult(
          data.available ? `Git diff (${data.status_files.length} changed)` : "Git diff unavailable",
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_stats",
    {
      title: "Dashboard: Task Stats",
      description: "App-only endpoint returning local observability stats from src/stats.ts.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        since: z.string().optional(),
        executor: z.string().optional(),
        kind: z.enum(["run", "resume", "review"]).optional(),
        cwd: z.string().optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const data = service.getStats(args);
        return appStructuredResult(
          `Stats: ${data.summary.total_tasks} tasks`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_executors",
    {
      title: "Dashboard: Executors & Health",
      description: "App-only endpoint returning executor profiles, routing policy, strategy, and optional cached health checks.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        check_health: z.boolean().optional(),
        force: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ check_health, force }) => {
      try {
        const data = await service.getExecutors({ checkHealth: check_health, force });
        return appStructuredResult(
          `${data.executors.length} executors`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_quotas",
    {
      title: "Dashboard: Executor Quotas",
      description: "App-only endpoint returning live cross-executor subscription quotas, usage stats, and cached probe status.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        force: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ force }) => {
      try {
        const data = await service.getQuotas({ force });
        return appStructuredResult(
          `${data.summary.total} providers (${data.summary.ok} ok, ${data.summary.exhausted} exhausted, ${data.summary.warning} low)`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_cancel",
    {
      title: "Dashboard: Cancel Task",
      description: "App-only endpoint to cancel an active MarshAI task owned by this MCP server.",
      annotations: CANCEL_ANNOTATIONS,
      inputSchema: {
        task_id: z.string().min(1),
        confirm: z.boolean(),
        expected_status: TaskStatusSchema.optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ task_id, confirm, expected_status }) => {
      try {
        const data = await service.cancelTask(task_id, confirm, expected_status);
        return appStructuredResult(
          data.message,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        if (err instanceof TaskStatusMismatchError) {
          return appStructuredResult(
            err.message,
            {
              ok: false,
              signal_sent: false,
              error: err.message,
              code: err.code,
              task_id: err.taskId,
              expected_status: err.expectedStatus,
              actual_status: err.actualStatus,
            },
            true
          );
        }
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_commanders",
    {
      title: "Dashboard: List Commanders",
      description: "App-only Commander summaries for missions, wargames, and standalone tasks.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {},
      _meta: appOnlyMeta,
    },
    async () => {
      try {
        const data = service.listCommanders();
        return appStructuredResult(`${data.commanders.length} Commander groups`, { ...data });
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  // App-only Legion backend tools (hidden from model context).
  server.registerTool(
    "marshai_app_legions",
    {
      title: "Dashboard: List Legions",
      description: "App-only endpoint returning persistent multi-agent legions and summary metrics.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ limit }) => {
      try {
        const data = service.listLegions(limit ?? 50);
        return appStructuredResult(
          `${data.legions.length} legions`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_legion_overview",
    {
      title: "Dashboard: Legion Overview",
      description: "App-only endpoint returning full legion overview, plan, members, stalls, and screenshots.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        legion_id: z.string().min(1),
      },
      _meta: appOnlyMeta,
    },
    async ({ legion_id }) => {
      try {
        const data = service.getLegionOverview(legion_id);
        return appStructuredResult(
          `Legion ${data.legion.legionId} (${data.counts.working} working)`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_legion_board",
    {
      title: "Dashboard: Legion Board",
      description: "App-only endpoint returning filtered legion board messages and channel list.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        legion_id: z.string().min(1),
        channel: z.string().optional(),
        since_seq: z.number().int().min(0).optional(),
        author: z.string().optional(),
        query: z.string().optional(),
        tag: z.enum(["done", "checkpoint", "stall", "quota"]).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const data = service.getLegionBoard(args.legion_id, {
          channel: args.channel,
          sinceSeq: args.since_seq,
          author: args.author,
          query: args.query,
          tag: args.tag,
          limit: args.limit,
        });
        return appStructuredResult(
          `${data.messages.length} board messages`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_legion_raw",
    {
      title: "Dashboard: Legion Raw File",
      description: "App-only endpoint returning bounded raw contents of a legion state file.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        legion_id: z.string().min(1),
        file: z.enum(LEGION_RAW_FILES),
      },
      _meta: appOnlyMeta,
    },
    async ({ legion_id, file }) => {
      try {
        const data = service.getLegionRaw(legion_id, file);
        return appStructuredResult(
          `Raw ${file} (${data.bytes} bytes)`,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );

  server.registerTool(
    "marshai_app_legion_action",
    {
      title: "Dashboard: Legion Action",
      description: "App-only endpoint for interactive Legion actions, worker handoffs, steering, and Wargame judging or revision.",
      annotations: WORKSPACE_MUTATING_ANNOTATIONS,
      inputSchema: {
        action: z.enum([
          "create",
          "add_worker",
          "post",
          "switch_model",
          "take_over",
          "resume_takeover",
          "steer",
          "wargame_judge",
          "wargame_revise",
          "kill_member",
          "finish",
          "update_plan",
        ]),
        ...dashboardControlFields,
        legion_id: z.string().optional(),
        title: z.string().optional(),
        goal: z.string().optional(),
        cwd: z.string().optional(),
        name: z.string().optional(),
        role: z.enum(["coordinator", "worker", "monitor", "narrator"]).optional(),
        brief: z.string().optional(),
        executor: z.string().optional(),
        model: z.string().optional(),
        effort: EffortLevelSchema.optional(),
        sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
        workspace: z.enum(["inherit", "share", "branch"]).optional(),
        fork: z.string().optional(),
        n: z.number().int().min(1).max(32).optional(),
        tasks: z.array(z.string().min(1)).optional(),
        channels: z.array(z.string().min(1)).optional(),
        author: z.string().optional(),
        text: z.string().optional(),
        channel: z.string().optional(),
        wake: z.boolean().optional(),
        confirm: z.boolean().optional(),
        force: z.boolean().optional(),
        summary: z.string().optional(),
        outcome: LegionOutcomeSchema.optional(),
        steps: z
          .array(
            z.object({
              title: z.string().min(1),
              status: z.enum(["pending", "in_progress", "done", "blocked", "skipped"]),
              owner: z.string().optional(),
            })
          )
          .optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const res = await service.runLegionAction(args as unknown as LegionActionRequest);
        return appStructuredResult(`Legion action "${args.action}" completed.`, res);
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );
}
