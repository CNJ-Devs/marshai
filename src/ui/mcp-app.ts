import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadDashboardHtml } from "./html.js";
import type { MarshaiDashboardService } from "./service.js";

export const DASHBOARD_RESOURCE_URI = "ui://marshai/dashboard.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

const APP_ONLY_META = {
  ui: {
    visibility: ["app"],
  },
};

const DASHBOARD_TOOL_META = {
  ui: {
    resourceUri: DASHBOARD_RESOURCE_URI,
  },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "MarshAI" },
      { type: "global", title: "MarshAI" },
    ],
  },
};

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
  service: MarshaiDashboardService
): void {
  server.registerResource(
    "marshai-dashboard-app",
    DASHBOARD_RESOURCE_URI,
    {
      title: "MarshAI Dashboard",
      description: "Live visual task dashboard, activity timeline, output viewer, and executor health panel for MarshAI.",
      mimeType: MCP_APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const html = loadDashboardHtml();
      return {
        contents: [
          {
            uri: DASHBOARD_RESOURCE_URI,
            mimeType: MCP_APP_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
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
      inputSchema: {
        task_id: z
          .string()
          .optional()
          .describe("Optional task_id to focus immediately in the dashboard."),
        cwd: z
          .string()
          .optional()
          .describe("Optional repository cwd filter to pre-apply."),
        status: TaskStatusFilterSchema.optional().describe(
          "Optional initial status filter."
        ),
        view: z
          .enum(["tasks", "stats"])
          .optional()
          .describe("Optional initial view (tasks or stats)."),
      },
      _meta: DASHBOARD_TOOL_META,
    },
    async (args) => {
      try {
        const bootstrap = service.getBootstrapPayload({
          task_id: args.task_id,
          cwd: args.cwd,
          status: args.status,
          view: args.view,
        });
        const counts = bootstrap.snapshot.status_counts;
        const text = `MarshAI dashboard ready (${counts.running} running, ${counts.all} total tasks).`;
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
      inputSchema: {
        status: TaskStatusFilterSchema.optional(),
        executor: z.string().optional(),
        cwd: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      _meta: APP_ONLY_META,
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
      inputSchema: {
        task_id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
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
      inputSchema: {
        task_id: z.string().min(1),
        mode: z.enum(["timeline", "raw", "both"]).optional(),
        cursor_byte: z.number().int().min(0).optional(),
        before_byte: z.number().int().min(0).optional(),
        max_bytes: z.number().int().min(4096).max(524288).optional(),
      },
      _meta: APP_ONLY_META,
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
      inputSchema: {
        task_id: z.string().min(1),
        max_diff_bytes: z.number().int().min(4096).max(131072).optional(),
      },
      _meta: APP_ONLY_META,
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
      inputSchema: {
        since: z.string().optional(),
        executor: z.string().optional(),
        kind: z.enum(["run", "resume", "review"]).optional(),
        cwd: z.string().optional(),
      },
      _meta: APP_ONLY_META,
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
      inputSchema: {
        check_health: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ check_health }) => {
      try {
        const data = await service.getExecutors({ checkHealth: check_health });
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
    "marshai_app_cancel",
    {
      title: "Dashboard: Cancel Task",
      description: "App-only endpoint to cancel an active MarshAI task owned by this MCP server.",
      inputSchema: {
        task_id: z.string().min(1),
        confirm: z.boolean(),
        expected_status: TaskStatusSchema.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ task_id, confirm }) => {
      try {
        const data = await service.cancelTask(task_id, confirm);
        return appStructuredResult(
          data.message,
          data as unknown as Record<string, unknown>
        );
      } catch (err) {
        return appErrorResult(err);
      }
    }
  );
}
