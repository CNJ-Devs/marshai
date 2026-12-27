export const KNOWN_HOST_IDS = [
  "antigravity",
  "codex",
  "claude",
  "cursor",
  "opencode",
  "vscode",
  "windsurf",
  "zed",
  "mcp-apps",
  "generic",
] as const;

export type HostId = (typeof KNOWN_HOST_IDS)[number];

export type HostTier = "host" | "capability" | "fallback";

export type EditorScheme =
  | "antigravity-pane"
  | "cursor"
  | "vscode"
  | "vscode-insiders"
  | "zed"
  | "copy";

export interface HostFeatureFlags {
  /** Include OpenAI Apps SDK metadata aliases (openai/outputTemplate, etc.). Default: auto for Codex/OpenAI hosts. */
  openaiWidgetMeta?: boolean;
  /** Enable Claude Code Channels async notifications when negotiated. Default: true. */
  claudeChannels?: boolean;
  /** Enable standard MCP Tasks augmentation when client advertises tasks support. Default: true. */
  mcpTasks?: boolean;
  /** Emit Antigravity sidecar:// open_board links when Antigravity sidecar is active. Default: true. */
  antigravitySidecar?: boolean;
  /** Enable MCP Elicitations safety prompts for high-risk overrides when supported. Default: true. */
  elicitations?: boolean;
}

export interface HostClientInfo {
  name?: string;
  version?: string;
}

export interface HostSignals {
  /** Explicit host override (e.g., from MARSHAI_HOST env injected by `marshai setup` or plugin manifest). */
  explicitHost?: string;
  /** MCP initialize clientInfo (name + version). */
  clientInfo?: HostClientInfo;
  /** MCP initialize client capabilities object. */
  capabilities?: Record<string, unknown>;
  /** Process environment variables for deterministic host fingerprinting. */
  env?: NodeJS.ProcessEnv;
  /** Optional feature flags from config.json. */
  features?: HostFeatureFlags;
}

export interface HostDashboardContext {
  legionId?: string;
  taskId?: string;
  cwd?: string;
}

export interface HostDescriptor {
  id: HostId;
  tier: HostTier;
  display_name: string;
  editor_scheme: EditorScheme;
  supports_mcp_apps: boolean;
  supports_roots: boolean;
  supports_tasks: boolean;
  supports_claude_channel: boolean;
  supports_elicitations: boolean;
}

export interface HostAdapter {
  readonly id: HostId;
  readonly tier: HostTier;
  readonly displayName: string;
  /** Synchronous deterministic matcher; returns false/0 for no match or a positive score. */
  match?(signals: HostSignals): number | boolean;
  /** Returns tool `_meta` for `marshai_dashboard` tailored to this host. */
  getDashboardToolMeta(signals: HostSignals, resourceUri: string): Record<string, unknown>;
  /** Optional guidance or native deep link (e.g., sidecar:// pill) to open/focus the UI. */
  getOpenBoardHint(ctx: HostDashboardContext, signals: HostSignals): string | undefined;
  /** Returns the optimal file-opening scheme for this host. */
  getEditorScheme(signals: HostSignals): EditorScheme;
  /** Returns concise host-appropriate wait instructions for running tasks or legions. */
  getWaitHint(kind: "task" | "legion", signals: HostSignals): string;
  /** Returns concise MCP server-level instructions tailored to this host. */
  getServerInstructions(signals: HostSignals): string;
}
