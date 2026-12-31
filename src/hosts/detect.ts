import { APP_EXTENSION, APP_MIME_TYPE } from "endogent/contracts";
import { detectHost, normalizeHostId as normalizeEndogentHostId } from "endogent/hosts";
import { supportsApps } from "endogent/server";
import type { HostId, HostSignals } from "./types.js";

export const MARSHAI_HOST_ENV = "MARSHAI_HOST";
export { APP_EXTENSION as SEP_1865_UI_EXTENSION_ID, APP_MIME_TYPE as MCP_APP_MIME_TYPE };
export const CLAUDE_CHANNEL_CAPABILITY = "claude/channel";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function normalizeHostId(raw: string | undefined): HostId | undefined {
  const val = raw?.trim().toLowerCase();
  if (!val) {
    return undefined;
  }
  const host = normalizeEndogentHostId(val);
  if (host && host !== "universal") return host;
  if (val === "agy") return "antigravity";
  if (val === "openai") return "codex";
  if (val === "copilot") return "vscode";
  if (val === "windsurf" || val === "cascade") return "windsurf";
  if (val === "zed") return "zed";
  if (val === "mcp-apps" || val === "goose") return "mcp-apps";
  if (val === "generic") return "generic";
  return undefined;
}

/** Resolves an Endogent-recognized host ID from MCP `clientInfo.name`, ignoring `"universal"`. */
export function detectClientHost(signals: HostSignals = {}): HostId | undefined {
  const name = signals.clientInfo?.name?.trim();
  if (!name) {
    return undefined;
  }
  const host = normalizeEndogentHostId(name);
  return host && host !== "universal" ? host : undefined;
}

export function detectEnvHost(env: NodeJS.ProcessEnv = process.env): HostId | undefined {
  const explicit = normalizeHostId(env[MARSHAI_HOST_ENV]);
  if (explicit) {
    return explicit;
  }
  const { host } = detectHost({ env });
  if (
    host === "antigravity" ||
    env.ANTIGRAVITY_CONVERSATION_ID ||
    env.ANTIGRAVITY_LS_ADDRESS ||
    env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    env.ANTIGRAVITY_AGENTAPI_EXE
  ) {
    return "antigravity";
  }
  if (host === "codex" || env.CODEX_SANDBOX_NETWORK_DISABLED || env.CODEX_MANAGED_BY_NPM) {
    return "codex";
  }
  // Keep Cursor / Grok Build ahead of inherited Claude signals and editor-specific terminals ahead of VS Code.
  if (
    host === "claude" &&
    (env.CURSOR_TRACE_ID ||
      env.CURSOR_AGENT ||
      env.CURSOR_CLI ||
      env.GROK_BUILD_TRACE_ID ||
      env.GROK_BUILD_AGENT ||
      env.GROK_BUILD_CLI ||
      env.GROK_BUILD_SESSION_ID)
  ) {
    return "cursor";
  }
  if (host !== "universal" && host !== "vscode") return host;
  if (env.WINDSURF_PID || env.TERM_PROGRAM?.toLowerCase() === "windsurf") {
    return "windsurf";
  }
  if (env.ZED_TERM || env.TERM_PROGRAM?.toLowerCase() === "zed") {
    return "zed";
  }
  return host === "vscode" ? host : undefined;
}

export function isMcpAppsSupported(signals: HostSignals = {}): boolean {
  return isPlainRecord(signals.capabilities) && supportsApps(signals.capabilities);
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
