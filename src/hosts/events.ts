import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { LegionBoardMessage, LegionRecord } from "../legion/types.js";
import type { TaskRecord } from "../types.js";
import { AntigravityWakeupDispatcher } from "./antigravity-wakeup.js";
import { CodexAppServerWakeupDispatcher } from "./codex-app-server.js";
import { isClaudeChannelSupported } from "./detect.js";
import { emitServerLog } from "./primitives.js";
import { isAntigravitySidecarActive, type HostAdapterRegistry } from "./adapters.js";
import type { HostAdapter, HostSignals } from "./types.js";

export const CLAUDE_CHANNEL_NOTIFICATION_METHOD = "notifications/claude/channel";

const CHANNEL_META_KEY_RE = /^[A-Za-z0-9_]+$/;
const MAX_META_VALUE_CHARS = 200;
const MAX_CHANNEL_SUMMARY_CHARS = 800;
const MAX_DISPATCHED_KEYS = 1000;

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function cleanChannelText(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/[\0-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sanitizes Claude Code channel `meta` attributes strictly to `[A-Za-z0-9_]` keys and bounded,
 * control-character-free string values (Context Firewall & protocol safety).
 */
export function sanitizeChannelMeta(
  raw: Record<string, string | number | boolean | undefined | null>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!CHANNEL_META_KEY_RE.test(key)) continue;
    if (val === undefined || val === null) continue;
    const cleaned = cleanChannelText(String(val)).slice(0, MAX_META_VALUE_CHARS);
    if (cleaned) {
      out[key] = cleaned;
    }
  }
  return out;
}

/** Formats a Context-Firewall-safe short summary for a terminal MarshAI task (never raw logs/prompts). */
export function formatTaskChannelSummary(record: TaskRecord): string {
  const durationPart =
    typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
      ? ` in ${Math.max(0, Math.round(record.durationMs / 1000))}s`
      : "";
  const detail = record.result?.summary
    ? cleanChannelText(record.result.summary).slice(0, 240)
    : record.error
      ? cleanChannelText(record.error).slice(0, 240)
      : "";
  const line = `[MarshAI] Task ${record.taskId} (${record.executor}) ${record.status}${durationPart}.${
    detail ? ` ${detail}` : ""
  }`;
  return line.slice(0, MAX_CHANNEL_SUMMARY_CHARS);
}

/** Returns true when a Legion board post warrants notifying the Commander/host. */
export function isCoordinatorRelevantLegionPost(message: LegionBoardMessage): boolean {
  if (message.author === "coordinator") return false;
  return (
    message.mentions.includes("coordinator") ||
    message.mentions.includes("all") ||
    message.tags.includes("done") ||
    message.tags.includes("stall") ||
    message.tags.includes("quota") ||
    message.kind === "stall"
  );
}

/** Formats a Context-Firewall-safe short summary for a coordinator-relevant Legion board post. */
export function formatLegionBoardChannelSummary(
  legion: LegionRecord,
  message: LegionBoardMessage
): string {
  const snippet = cleanChannelText(message.text).slice(0, 260);
  const line = `[MarshAI Legion ${legion.legionId}] #${message.seq} @${message.author} (#${message.channel}): ${snippet}`;
  return line.slice(0, MAX_CHANNEL_SUMMARY_CHARS);
}

export interface HostEventDispatcherOptions {
  server: McpServer;
  hostRegistry: HostAdapterRegistry;
  getHostSignals: () => HostSignals;
  serverAdvertisedClaudeChannel?: boolean;
  env?: NodeJS.ProcessEnv;
  antigravityWakeup?: AntigravityWakeupDispatcher;
  codexWakeup?: CodexAppServerWakeupDispatcher;
}

export interface DispatchOutcome {
  eventKey: string;
  deduplicated?: boolean;
  claudeChannelSent: boolean;
  antigravityWakeupSent: boolean;
  codexWakeupSent: boolean;
}

/**
 * Unified, non-throwing host event dispatcher routing terminal task outcomes and
 * coordinator-relevant Legion board updates across:
 * 1. Standard MCP Logging (`notifications/message`)
 * 2. Claude Code Channels (`notifications/claude/channel`)
 * 3. Antigravity `agentapi` async Commander wakeup
 * 4. Codex App Server `turn/start` async Commander wakeup
 */
export class HostEventDispatcher {
  private readonly server: McpServer;
  private readonly hostRegistry: HostAdapterRegistry;
  private readonly getHostSignals: () => HostSignals;
  private readonly serverAdvertisedClaudeChannel: boolean;
  private readonly antigravityWakeup: AntigravityWakeupDispatcher;
  private readonly codexWakeup: CodexAppServerWakeupDispatcher;
  private readonly dispatchedKeys = new Set<string>();

  constructor(options: HostEventDispatcherOptions) {
    this.server = options.server;
    this.hostRegistry = options.hostRegistry;
    this.getHostSignals = options.getHostSignals;
    this.serverAdvertisedClaudeChannel = Boolean(options.serverAdvertisedClaudeChannel);
    const env = options.env ?? process.env;
    this.antigravityWakeup = options.antigravityWakeup ?? new AntigravityWakeupDispatcher({ env });
    this.codexWakeup = options.codexWakeup ?? new CodexAppServerWakeupDispatcher({ env });
  }

  private rememberKey(key: string): void {
    this.dispatchedKeys.add(key);
    if (this.dispatchedKeys.size > MAX_DISPATCHED_KEYS) {
      const oldest = this.dispatchedKeys.values().next().value;
      if (oldest !== undefined) {
        this.dispatchedKeys.delete(oldest);
      }
    }
  }

  private shouldSendClaudeChannel(signals: HostSignals, adapter: HostAdapter): boolean {
    if (signals.features?.claudeChannels === false) {
      return false;
    }
    if (!this.server.isConnected()) {
      return false;
    }
    if (isClaudeChannelSupported(signals)) {
      return true;
    }
    return adapter.id === "claude" && this.serverAdvertisedClaudeChannel;
  }

  private shouldSendAntigravityWakeup(signals: HostSignals, adapter: HostAdapter): boolean {
    if (adapter.id !== "antigravity") {
      return false;
    }
    if (signals.features?.antigravitySidecar === false) {
      return false;
    }
    const explicitWakeup = signals.env?.MARSHAI_ANTIGRAVITY_WAKEUP?.trim().toLowerCase();
    if (explicitWakeup === "0" || explicitWakeup === "false") {
      return false;
    }
    const enabledByEnv =
      explicitWakeup === "1" ||
      explicitWakeup === "true" ||
      isAntigravitySidecarActive(signals);
    return enabledByEnv && this.antigravityWakeup.isAvailable();
  }

  private async emitToSinks(
    eventKey: string,
    summary: string,
    channelMeta: Record<string, string | number | boolean | undefined | null>,
    logLevel: "info" | "notice" | "warning",
    loggerName: string,
    logData: Record<string, unknown>
  ): Promise<DispatchOutcome> {
    if (this.dispatchedKeys.has(eventKey)) {
      return {
        eventKey,
        deduplicated: true,
        claudeChannelSent: false,
        antigravityWakeupSent: false,
        codexWakeupSent: false,
      };
    }
    this.rememberKey(eventKey);

    const signals = this.getHostSignals();
    const adapter = this.hostRegistry.resolve(signals);
    emitServerLog(this.server, logLevel, loggerName, logData);

    let claudeChannelSent = false;
    if (this.shouldSendClaudeChannel(signals, adapter)) {
      try {
        await this.server.server.notification({
          method: CLAUDE_CHANNEL_NOTIFICATION_METHOD,
          params: {
            content: summary,
            meta: sanitizeChannelMeta(channelMeta),
          },
        });
        claudeChannelSent = true;
      } catch {
        // Best-effort channel push; never fail caller.
      }
    }

    let antigravityWakeupSent = false;
    if (this.shouldSendAntigravityWakeup(signals, adapter)) {
      const res = await this.antigravityWakeup.sendWakeup(eventKey, summary);
      antigravityWakeupSent = res.sent;
    }

    let codexWakeupSent = false;
    if (adapter.id === "codex" && this.codexWakeup.isAvailable()) {
      const res = await this.codexWakeup.sendWakeup(eventKey, summary);
      codexWakeupSent = res.sent;
    }

    return {
      eventKey,
      claudeChannelSent,
      antigravityWakeupSent,
      codexWakeupSent,
    };
  }

  async dispatchTaskTerminal(record: TaskRecord): Promise<DispatchOutcome> {
    const eventKey = `task:${record.taskId}:${record.status}`;
    const summary = formatTaskChannelSummary(record);
    const level =
      record.status === "failed" || record.status === "timed_out"
        ? "warning"
        : record.status === "cancelled"
          ? "notice"
          : "info";

    return this.emitToSinks(
      eventKey,
      summary,
      {
        source: "marshai",
        event: "task_terminal",
        task_id: record.taskId,
        executor: record.executor,
        status: record.status,
      },
      level,
      "marshai.events",
      {
        event: "task_terminal",
        task_id: record.taskId,
        executor: record.executor,
        status: record.status,
        duration_ms: record.durationMs,
      }
    );
  }

  async dispatchBoardEvent(
    legion: LegionRecord,
    message: LegionBoardMessage
  ): Promise<DispatchOutcome | null> {
    if (!isCoordinatorRelevantLegionPost(message)) {
      return null;
    }
    const eventKey = `board:${legion.legionId}:${message.seq}`;
    const summary = formatLegionBoardChannelSummary(legion, message);
    const level = message.kind === "stall" || message.tags.includes("stall") ? "warning" : "info";

    return this.emitToSinks(
      eventKey,
      summary,
      {
        source: "marshai",
        event: "legion_board",
        legion_id: legion.legionId,
        seq: String(message.seq),
        author: message.author,
        channel: message.channel,
      },
      level,
      "marshai.legion",
      {
        event: "legion_board",
        legion_id: legion.legionId,
        seq: message.seq,
        author: message.author,
        channel: message.channel,
      }
    );
  }
}
