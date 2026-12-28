import type { HostId, HostSignals } from "./types.js";

export const MARSHAI_HOST_ENV = "MARSHAI_HOST";
export const SEP_1865_UI_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const CLAUDE_CHANNEL_CAPABILITY = "claude/channel";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function matchesUiCapability(candidate: unknown): boolean {
  if (candidate === true) {
    return true;
  }
  if (!isPlainRecord(candidate)) {
    return false;
  }
  if ("mimeTypes" in candidate && candidate.mimeTypes !== undefined) {
    return (
      Array.isArray(candidate.mimeTypes) &&
      candidate.mimeTypes.includes(MCP_APP_MIME_TYPE)
    );
  }
  return true;
}

export function normalizeHostId(raw: string | undefined): HostId | undefined {
  const val = raw?.trim().toLowerCase();
  if (!val) {
    return undefined;
  }
  if (val === "antigravity" || val === "agy") return "antigravity";
  if (val === "codex" || val === "openai" || val === "chatgpt") return "codex";
  if (val === "claude" || val === "claude-code" || val === "claude-desktop") return "claude";
  if (val === "cursor") return "cursor";
  if (val === "opencode") return "opencode";
  if (val === "vscode" || val === "vs-code" || val === "vscode-insiders" || val === "copilot") {
    return "vscode";
  }
  if (val === "windsurf" || val === "cascade") return "windsurf";
  if (val === "zed") return "zed";
  if (val === "mcp-apps" || val === "goose") return "mcp-apps";
  if (val === "generic") return "generic";
  return undefined;
}

export function detectEnvHost(env: NodeJS.ProcessEnv = process.env): HostId | undefined {
  const explicit = normalizeHostId(env[MARSHAI_HOST_ENV]);
  if (explicit) {
    return explicit;
  }
  if (
    env.ANTIGRAVITY_CONVERSATION_ID ||
    env.ANTIGRAVITY_LS_ADDRESS ||
    env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    env.ANTIGRAVITY_AGENTAPI_EXE
  ) {
    return "antigravity";
  }
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX_NETWORK_DISABLED || env.CODEX_MANAGED_BY_NPM) {
    return "codex";
  }
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) {
    return "cursor";
  }
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) {
    return "claude";
  }
  if (env.OPENCODE || env.OPENCODE_CLIENT) {
    return "opencode";
  }
  if (env.WINDSURF_PID || env.TERM_PROGRAM?.toLowerCase() === "windsurf") {
    return "windsurf";
  }
  if (env.ZED_TERM || env.TERM_PROGRAM?.toLowerCase() === "zed") {
    return "zed";
  }
  if (env.VSCODE_PID || env.TERM_PROGRAM?.toLowerCase() === "vscode") {
    return "vscode";
  }
  return undefined;
}

export function isMcpAppsSupported(signals: HostSignals = {}): boolean {
  const capabilities = signals.capabilities;
  if (!isPlainRecord(capabilities)) {
    return false;
  }
  const extensions = capabilities.extensions;
  if (
    isPlainRecord(extensions) &&
    SEP_1865_UI_EXTENSION_ID in extensions &&
    matchesUiCapability(extensions[SEP_1865_UI_EXTENSION_ID])
  ) {
    return true;
  }
  const experimental = capabilities.experimental;
  if (
    isPlainRecord(experimental) &&
    SEP_1865_UI_EXTENSION_ID in experimental &&
    matchesUiCapability(experimental[SEP_1865_UI_EXTENSION_ID])
  ) {
    return true;
  }
  if (
    SEP_1865_UI_EXTENSION_ID in capabilities &&
    matchesUiCapability(capabilities[SEP_1865_UI_EXTENSION_ID])
  ) {
    return true;
  }
  return false;
}

export function isRootsSupported(signals: HostSignals = {}): boolean {
  const capabilities = signals.capabilities;
  return isPlainRecord(capabilities) && capabilities.roots != null && capabilities.roots !== false;
}

export function isMcpTasksSupported(signals: HostSignals = {}): boolean {
  const capabilities = signals.capabilities;
  if (!isPlainRecord(capabilities)) {
    return false;
  }
  if (capabilities.tasks != null && capabilities.tasks !== false) {
    return true;
  }
  const experimental = capabilities.experimental;
  return isPlainRecord(experimental) && experimental.tasks != null && experimental.tasks !== false;
}

export function isClaudeChannelSupported(signals: HostSignals = {}): boolean {
  const capabilities = signals.capabilities;
  if (!isPlainRecord(capabilities)) {
    return false;
  }
  const experimental = capabilities.experimental;
  return (
    isPlainRecord(experimental) &&
    CLAUDE_CHANNEL_CAPABILITY in experimental &&
    experimental[CLAUDE_CHANNEL_CAPABILITY] != null &&
    experimental[CLAUDE_CHANNEL_CAPABILITY] !== false
  );
}

export function isElicitationSupported(signals: HostSignals = {}): boolean {
  const capabilities = signals.capabilities;
  return (
    isPlainRecord(capabilities) &&
    capabilities.elicitation != null &&
    capabilities.elicitation !== false
  );
}

/** True only when the client advertises MCP form elicitation (`capabilities.elicitation.form`). */
export function isFormElicitationSupported(signals: HostSignals = {}): boolean {
  const capabilities = signals.capabilities;
  if (!isPlainRecord(capabilities) || !isPlainRecord(capabilities.elicitation)) {
    return false;
  }
  const form = capabilities.elicitation.form;
  return form != null && form !== false;
}
