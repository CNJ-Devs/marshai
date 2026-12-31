/**
 * Lightweight zero-dependency OpenCode V2 plugin for MarshAI.
 * Observes `tool.execute.after` for MarshAI dispatches (`marshai_run`, `marshai_mission`, `marshai_wargame`, `marshai_board`)
 * and emits non-intrusive Context-Firewall-safe logs without touching stdout.
 */

const WATCHED_TOOLS = new Set([
  "marshai_run",
  "marshai_resume",
  "marshai_review",
  "marshai_mission",
  "marshai_wargame",
  "marshai_board",
]);

function matchesMarshaiTool(toolName) {
  if (typeof toolName !== "string") return false;
  if (WATCHED_TOOLS.has(toolName)) return true;
  // OpenCode prefixes MCP tools as `<server>_<tool>` (e.g. `marshai_marshai_run`).
  for (const base of WATCHED_TOOLS) {
    if (toolName.endsWith(`_${base}`) || toolName.endsWith(`/${base}`)) {
      return true;
    }
  }
  return false;
}

export const MarshaiPlugin = async (ctx) => {
  const logInfo = (message, extra) => {
    try {
      const app = ctx?.client?.app;
      if (app && typeof app.log === "function") {
        // Call as a method on `app` so `this` receiver is preserved in `@opencode-ai/sdk`.
        void Promise.resolve(
          app.log({
            body: {
              service: "marshai",
              level: "info",
              message,
              extra,
            },
          })
        ).catch(() => undefined);
      }
    } catch {
      // Fail open; plugin hooks must never break tool execution.
    }
  };

  return {
    "tool.execute.after": async (input, output) => {
      try {
        const toolName = input?.tool;
        if (!matchesMarshaiTool(toolName)) {
          return;
        }
        const raw = typeof output?.output === "string" ? output.output : "";
        if (!raw) return;
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object") return;
        if (parsed.status === "running" && typeof parsed.task_id === "string") {
          logInfo("MarshAI background task running", {
            tool: toolName,
            task_id: parsed.task_id,
            hint: `marshai wait ${parsed.task_id}`,
          });
        } else if (parsed.legion && typeof parsed.legion.legionId === "string") {
          logInfo("MarshAI Legion active", {
            tool: toolName,
            legion_id: parsed.legion.legionId,
            dashboard: "marshai ui --open",
          });
        }
      } catch {
        // Strictly fail-open.
      }
    },
  };
};
