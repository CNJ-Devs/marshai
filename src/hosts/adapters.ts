import type { ResourceUri } from "endogent/contracts";
import { defineAntigravitySurfaceMeta, defineCodexSurfaceMeta, isClaudeDesktopAgent } from "endogent/hosts";
import { resolveRoute } from "endogent/server";
import {
  detectClientHost,
  detectEnvHost,
  isClaudeChannelSupported,
  isElicitationSupported,
  isMcpAppsSupported,
  isMcpTasksSupported,
  isRootsSupported,
  normalizeHostId,
} from "./detect.js";
import type {
  EditorScheme,
  HostAdapter,
  HostDescriptor,
  HostId,
  HostSignals,
} from "./types.js";

const DEFAULT_TASK_WAIT_HINT =
  "Task is still running in the background. For zero-polling wakeup in hosts with background shell tasks, run 'marshai wait <task_id>' in the background; otherwise call marshai_status with task_id and wait_ms (e.g. 120000).";

const DEFAULT_LEGION_WAIT_HINT =
  "For zero-token wakeup while workers run, invoke `marshai legion wait <legion_id> --since <seq>` in a background shell, or call marshai_board(action='wait').";

function clientNameLower(signals: HostSignals): string {
  return signals.clientInfo?.name?.trim().toLowerCase() ?? "";
}

function buildAntigravityMeta(resourceUri: string): Record<string, unknown> {
  return defineAntigravitySurfaceMeta({
    resourceUri: resourceUri as ResourceUri,
    entrypoints: [
      { type: "aux_pane", title: "MarshAI", hideFloatingComposer: true },
      { type: "global", title: "MarshAI" },
    ],
  });
}

function buildStandardMcpAppMeta(resourceUri: string): Record<string, unknown> {
  return {
    ui: { resourceUri },
  };
}

function buildOpenAiDualModeMeta(resourceUri: string): Record<string, unknown> {
  return {
    ...defineCodexSurfaceMeta({
      resourceUri: resourceUri as ResourceUri,
      entrypoints: [
        { type: "global", greeting: "Monitor tasks and Legions in MarshAI." },
        { type: "thread" },
      ],
      widgetAccessible: true,
    }),
    "openai/toolInvocation/invoking": "Opening MarshAI dashboard…",
    "openai/toolInvocation/invoked": "MarshAI dashboard ready",
  };
}

function envHostOf(signals: HostSignals): HostId | undefined {
  return signals.env ? detectEnvHost(signals.env) : undefined;
}

function explicitHostOf(signals: HostSignals): HostId | undefined {
  return (
    normalizeHostId(signals.explicitHost) ??
    normalizeHostId(signals.env?.MARSHAI_HOST)
  );
}

export function isAntigravitySidecarActive(signals: HostSignals = {}): boolean {
  if (signals.features?.antigravitySidecar === false) {
    return false;
  }
  const env = signals.env;
  if (!env) return false;
  const flag = env.MARSHAI_ANTIGRAVITY_SIDECAR?.trim().toLowerCase();
  if (flag === "0" || flag === "false") {
    return false;
  }
  return flag === "1" || flag === "true" || Boolean(env.PLUGIN_ROOT?.trim());
}

export const antigravityHostAdapter: HostAdapter = {
  id: "antigravity",
  tier: "host",
  displayName: "Antigravity",
  match(signals) {
    const clientHost = detectClientHost(signals);
    if (clientHost) {
      return clientHost === "antigravity" ? 100 : false;
    }
    const name = clientNameLower(signals);
    if (
      name.includes("antigravity") ||
      name.includes("jetski") ||
      (name.includes("codeium") && !name.includes("windsurf") && !name.includes("cascade"))
    ) {
      return 100;
    }
    return envHostOf(signals) === "antigravity" ? 90 : false;
  },
  getDashboardToolMeta(_signals, resourceUri) {
    return buildAntigravityMeta(resourceUri);
  },
  getOpenBoardHint(ctx, signals) {
    const sidecarPill = isAntigravitySidecarActive(signals)
      ? "[Open MarshAI UI](sidecar://marshai/dashboard/) — "
      : "";
    if (ctx.legionId) {
      return `${sidecarPill}Call marshai_dashboard({ legion_id: "${ctx.legionId}", view: "legions" }) to open or focus the live MarshAI side pane for this legion.`;
    }
    if (ctx.taskId) {
      return `${sidecarPill}Call marshai_dashboard({ task_id: "${ctx.taskId}", view: "tasks" }) to open or focus the live MarshAI side pane for this task.`;
    }
    return `${sidecarPill}Call marshai_dashboard({}) to open or focus the live MarshAI side pane.`;
  },
  getEditorScheme() {
    return "antigravity-pane";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return [
      "MarshAI commands swappable local CLI executors (Codex, Antigravity, OpenCode, Cursor, Claude, custom) and multi-agent Legions.",
      "In Antigravity, call marshai_dashboard({ legion_id | task_id | cwd }) after creating a Legion or dispatching background tasks to open and focus the live right side pane.",
      "For long-running waits without polling turns, run `marshai wait <task_id>` or `marshai legion wait <legion_id> --since <seq>` in a background shell.",
    ].join(" ");
  },
};

export const codexHostAdapter: HostAdapter = {
  id: "codex",
  tier: "host",
  displayName: "OpenAI Codex",
  match(signals) {
    const clientHost = detectClientHost(signals);
    if (clientHost) {
      return clientHost === "codex" ? 100 : false;
    }
    const name = clientNameLower(signals);
    if (name.includes("codex") || name.includes("openai") || name.includes("chatgpt")) {
      return 100;
    }
    return envHostOf(signals) === "codex" ? 90 : false;
  },
  getDashboardToolMeta(signals, resourceUri) {
    if (signals.features?.openaiWidgetMeta === false) {
      return buildStandardMcpAppMeta(resourceUri);
    }
    return buildOpenAiDualModeMeta(resourceUri);
  },
  getOpenBoardHint(ctx, signals) {
    if (isMcpAppsSupported(signals)) {
      if (ctx.legionId) {
        return `Call marshai_dashboard({ legion_id: "${ctx.legionId}", view: "legions" }) to open the interactive MarshAI widget, or run \`marshai ui --open\` for the local web dashboard.`;
      }
      if (ctx.taskId) {
        return `Call marshai_dashboard({ task_id: "${ctx.taskId}", view: "tasks" }) to open the interactive MarshAI widget, or run \`marshai ui --open\` for the local web dashboard.`;
      }
      return "Call marshai_dashboard({}) to open the interactive MarshAI widget, or run `marshai ui --open` for the local web dashboard.";
    }
    return "Run `marshai ui --open` in a terminal to open the live read-only MarshAI web dashboard at http://127.0.0.1.";
  },
  getEditorScheme() {
    return "copy";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return [
      "MarshAI commands swappable local CLI executors and multi-agent Legions with Context Firewall protection.",
      "Supports Codex reasoning effort levels including `ultra` and `persistent`.",
      "Use `marshai wait <task_id>` or `marshai legion wait <legion_id> --since <seq>` for zero-token background waits, and `marshai ui --open` for the live local dashboard.",
    ].join(" ");
  },
};

export const claudeHostAdapter: HostAdapter = {
  id: "claude",
  tier: "host",
  displayName: "Claude",
  match(signals) {
    const clientHost = detectClientHost(signals);
    if (clientHost) {
      return clientHost === "claude" ? 100 : false;
    }
    const name = clientNameLower(signals);
    if (name.includes("claude") || isClaudeDesktopAgent(name)) {
      return 100;
    }
    return envHostOf(signals) === "claude" ? 90 : false;
  },
  getDashboardToolMeta(_signals, resourceUri) {
    return buildStandardMcpAppMeta(resourceUri);
  },
  getOpenBoardHint(_ctx, signals) {
    return isMcpAppsSupported(signals)
      ? "Call marshai_dashboard({}) to view live tasks and Legions inline."
      : "Run `marshai ui --open` to monitor live tasks and Legions in your browser.";
  },
  getEditorScheme() {
    return "copy";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions(signals) {
    const channelHint =
      signals.features?.claudeChannels !== false
        ? "Async completion and Legion board events may arrive via <channel source=\"marshai\"> notifications; inspect details with marshai_status or marshai_board."
        : "";
    return [
      "MarshAI commands swappable local CLI executors and multi-agent Legions with Context Firewall protection.",
      "Use `marshai wait <task_id>` or `marshai legion wait <legion_id> --since <seq>` for zero-token background waits.",
      channelHint,
    ]
      .filter(Boolean)
      .join(" ");
  },
};

export const cursorHostAdapter: HostAdapter = {
  id: "cursor",
  tier: "host",
  displayName: "Cursor",
  match(signals) {
    const clientHost = detectClientHost(signals);
    if (clientHost) {
      return clientHost === "cursor" ? 100 : false;
    }
    const name = clientNameLower(signals);
    if (
      name.includes("cursor") ||
      name.includes("grok build") ||
      name.includes("grok-build") ||
      name.includes("grokbuild")
    ) {
      return 100;
    }
    return envHostOf(signals) === "cursor" ? 90 : false;
  },
  getDashboardToolMeta(_signals, resourceUri) {
    return buildStandardMcpAppMeta(resourceUri);
  },
  getOpenBoardHint() {
    return "Call marshai_dashboard({}) to inspect live tasks and Legions inline, or run `marshai ui --open`.";
  },
  getEditorScheme() {
    return "cursor";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return [
      "MarshAI commands swappable local CLI executors and multi-agent Legions with Context Firewall protection.",
      "Call marshai_dashboard({}) to view live tasks/Legions in Cursor, and use `marshai wait` / `marshai legion wait` for zero-token background waits.",
    ].join(" ");
  },
};

export const opencodeHostAdapter: HostAdapter = {
  id: "opencode",
  tier: "host",
  displayName: "OpenCode",
  match(signals) {
    const clientHost = detectClientHost(signals);
    if (clientHost) {
      return clientHost === "opencode" ? 100 : false;
    }
    const name = clientNameLower(signals);
    if (name.includes("opencode") || /(?<![a-z0-9])open[\s._-]+code(?![a-z0-9])/.test(name)) {
      return 100;
    }
    return envHostOf(signals) === "opencode" ? 90 : false;
  },
  getDashboardToolMeta(_signals, resourceUri) {
    return buildStandardMcpAppMeta(resourceUri);
  },
  getOpenBoardHint() {
    return "Run `marshai ui --open` to monitor live tasks and Legions in your browser.";
  },
  getEditorScheme() {
    return "copy";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return [
      "MarshAI commands swappable local CLI executors and multi-agent Legions with Context Firewall protection.",
      "In OpenCode, use `marshai wait <task_id>` or `marshai legion wait <legion_id> --since <seq>` for zero-token waits and `marshai ui --open` for the live dashboard.",
    ].join(" ");
  },
};

export const vscodeHostAdapter: HostAdapter = {
  id: "vscode",
  tier: "host",
  displayName: "VS Code",
  match(signals) {
    const clientHost = detectClientHost(signals);
    if (clientHost) {
      return clientHost === "vscode" ? 100 : false;
    }
    const name = clientNameLower(signals);
    if (
      name.includes("visual studio code") ||
      name.includes("vscode") ||
      name.includes("copilot")
    ) {
      return 100;
    }
    if (/(?<![a-z0-9])vs[\s._-]+code(?![a-z0-9])/.test(name)) {
      return 95;
    }
    return envHostOf(signals) === "vscode" ? 80 : false;
  },
  getDashboardToolMeta(_signals, resourceUri) {
    return buildStandardMcpAppMeta(resourceUri);
  },
  getOpenBoardHint(_ctx, signals) {
    return isMcpAppsSupported(signals)
      ? "Call marshai_dashboard({}) to inspect live tasks and Legions in Copilot Chat."
      : "Run `marshai ui --open` to monitor live tasks and Legions in your browser.";
  },
  getEditorScheme(signals) {
    const name = clientNameLower(signals);
    const explicitRaw = (
      signals.explicitHost?.trim() ||
      signals.env?.MARSHAI_HOST?.trim() ||
      ""
    ).toLowerCase();
    const termProgram = (signals.env?.TERM_PROGRAM ?? "").trim().toLowerCase();
    const termVersion = (signals.env?.TERM_PROGRAM_VERSION ?? "").trim().toLowerCase();
    if (name.includes("insiders") || explicitRaw.includes("insiders")) {
      return "vscode-insiders";
    }
    if (
      !explicitRaw &&
      (termProgram.includes("insiders") || termVersion.includes("insider"))
    ) {
      return "vscode-insiders";
    }
    return "vscode";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return [
      "MarshAI commands swappable local CLI executors and multi-agent Legions with Context Firewall protection.",
      "Use `marshai wait` / `marshai legion wait` for zero-token background waits and `marshai_dashboard` or `marshai ui` for live monitoring.",
    ].join(" ");
  },
};

export const windsurfHostAdapter: HostAdapter = {
  id: "windsurf",
  tier: "host",
  displayName: "Windsurf",
  match(signals) {
    const name = clientNameLower(signals);
    if (name.includes("windsurf") || name.includes("cascade")) {
      return 100;
    }
    return envHostOf(signals) === "windsurf" ? 85 : false;
  },
  getDashboardToolMeta(_signals, resourceUri) {
    return buildStandardMcpAppMeta(resourceUri);
  },
  getOpenBoardHint() {
    return "Call marshai_dashboard({}) or run `marshai ui --open` to inspect live tasks and Legions.";
  },
  getEditorScheme() {
    return "vscode";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return "MarshAI commands swappable local CLI executors and multi-agent Legions with Context Firewall protection.";
  },
};

export const zedHostAdapter: HostAdapter = {
  id: "zed",
  tier: "host",
  displayName: "Zed",
  match(signals) {
    const name = clientNameLower(signals);
    if (name === "zed" || name.startsWith("zed ") || name.includes("zed-editor")) {
      return 100;
    }
    return envHostOf(signals) === "zed" ? 85 : false;
  },
  getDashboardToolMeta(_signals, resourceUri) {
    return buildStandardMcpAppMeta(resourceUri);
  },
  getOpenBoardHint() {
    return "Run `marshai ui --open` to open the live MarshAI dashboard in your browser.";
  },
  getEditorScheme() {
    return "zed";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return "MarshAI commands swappable local CLI executors and multi-agent Legions. Run `marshai ui --open` for the live visual dashboard.";
  },
};

export const mcpAppsCapabilityAdapter: HostAdapter = {
  id: "mcp-apps",
  tier: "capability",
  displayName: "MCP Apps Host",
  match(signals) {
    return isMcpAppsSupported(signals) ? 10 : false;
  },
  getDashboardToolMeta(_signals, resourceUri) {
    return buildStandardMcpAppMeta(resourceUri);
  },
  getOpenBoardHint() {
    return "Call marshai_dashboard({}) to view live tasks and Legions via MCP Apps.";
  },
  getEditorScheme() {
    return "copy";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return "MarshAI commands swappable local CLI executors and multi-agent Legions. Call marshai_dashboard({}) for live visual monitoring.";
  },
};

export const genericFallbackHostAdapter: HostAdapter = {
  id: "generic",
  tier: "fallback",
  displayName: "Universal MCP Host",
  getDashboardToolMeta(signals, resourceUri) {
    // Preserve backward compatibility for pre-MARSHAI_HOST Antigravity configs where tool
    // registration happens prior to MCP `initialize` clientInfo arrival.
    const explicit = explicitHostOf(signals);
    if (explicit === "generic") {
      return buildStandardMcpAppMeta(resourceUri);
    }
    return buildAntigravityMeta(resourceUri);
  },
  getOpenBoardHint() {
    return "Call marshai_dashboard({}) in MCP Apps hosts, or run `marshai ui --open` for the local read-only web dashboard.";
  },
  getEditorScheme() {
    return "copy";
  },
  getWaitHint(kind) {
    return kind === "legion" ? DEFAULT_LEGION_WAIT_HINT : DEFAULT_TASK_WAIT_HINT;
  },
  getServerInstructions() {
    return [
      "MarshAI commands swappable local CLI executors (Codex, Antigravity, OpenCode, Cursor, Claude, custom) and multi-agent Legions with Context Firewall protection.",
      "Call marshai_dashboard({}) to open the live visual panel in MCP Apps hosts, or run `marshai ui --open` in CLI hosts.",
      "For long-running waits, prefer background `marshai wait <task_id>` or `marshai legion wait <legion_id> --since <seq>`.",
    ].join(" ");
  },
};

export class HostAdapterRegistry {
  private readonly entries = new Map<HostId, HostAdapter>();

  register(adapter: HostAdapter): void {
    // A replacement joins the end of the registration order for equal scores.
    this.entries.delete(adapter.id);
    this.entries.set(adapter.id, adapter);
  }

  get(id: HostId): HostAdapter | undefined {
    return this.entries.get(id);
  }

  list(): HostAdapter[] {
    return [...this.entries.values()];
  }

  resolve(signals: HostSignals = {}): HostAdapter {
    const explicitId = explicitHostOf(signals);
    const candidates = this.list();
    // Partial registries may omit both the requested adapter and a fallback.
    if (!candidates.some((adapter) => adapter.tier === "fallback")) {
      candidates.push(genericFallbackHostAdapter);
    }
    return resolveRoute(
      { ...signals, capabilities: signals.capabilities ?? {} },
      candidates.map((adapter) => ({
        id: adapter.id,
        tier: adapter.tier,
        match: (hints: HostSignals) => adapter.match?.(hints) ?? false,
        adapter,
      })),
      explicitId && this.entries.has(explicitId) ? explicitId : undefined
    ).adapter;
  }

  describe(signals: HostSignals = {}): HostDescriptor {
    const adapter = this.resolve(signals);
    return {
      id: adapter.id,
      tier: adapter.tier,
      display_name: adapter.displayName,
      editor_scheme: adapter.getEditorScheme(signals),
      supports_mcp_apps: isMcpAppsSupported(signals),
      supports_roots: isRootsSupported(signals),
      supports_tasks: isMcpTasksSupported(signals),
      supports_claude_channel: isClaudeChannelSupported(signals),
      supports_elicitations: isElicitationSupported(signals),
    };
  }
}

export function createDefaultHostRegistry(): HostAdapterRegistry {
  const registry = new HostAdapterRegistry();
  registry.register(antigravityHostAdapter);
  registry.register(codexHostAdapter);
  registry.register(claudeHostAdapter);
  registry.register(cursorHostAdapter);
  registry.register(opencodeHostAdapter);
  registry.register(vscodeHostAdapter);
  registry.register(windsurfHostAdapter);
  registry.register(zedHostAdapter);
  registry.register(mcpAppsCapabilityAdapter);
  registry.register(genericFallbackHostAdapter);
  return registry;
}

export function resolveEditorScheme(
  registry: HostAdapterRegistry,
  signals: HostSignals
): EditorScheme {
  return registry.resolve(signals).getEditorScheme(signals);
}
