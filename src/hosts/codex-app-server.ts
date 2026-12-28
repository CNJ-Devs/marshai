import { MARSHAI_VERSION } from "../runtime.js";
import type { WakeupSendResult } from "./antigravity-wakeup.js";

export const CODEX_APP_SERVER_URL_ENV = "MARSHAI_CODEX_APP_SERVER_URL";
export const CODEX_THREAD_ID_ENV = "CODEX_THREAD_ID";

const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,127}$/;
const DEFAULT_CODEX_WAKEUP_TIMEOUT_MS = 5_000;
const MAX_DEDUP_KEYS = 1000;
const MAX_MESSAGE_CHARS = 1200;

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export type CodexFetchLike = (
  input: string,
  init: RequestInit
) => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }>;

export interface CodexAppServerWakeupOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: CodexFetchLike;
  webSocketFactory?: WebSocketFactory;
  timeoutMs?: number;
  cooldownMs?: number;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Strictly validates that a Codex App Server URL is a plain loopback `http://` or `ws://` endpoint
 * without embedded credentials, fragments, or control characters (prevents SSRF / credential leakage).
 */
export function validateLoopbackAppServerUrl(raw: string | undefined): URL | null {
  const trimmed = raw?.trim();
  if (!trimmed || /[\s\0]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") {
    return null;
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return null;
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  return parsed;
}

export function validateCodexThreadId(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !THREAD_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function defaultWebSocketFactory(url: string): WebSocketLike | null {
  const WsCtor = (globalThis as unknown as { WebSocket?: new (u: string) => WebSocketLike })
    .WebSocket;
  if (typeof WsCtor !== "function") {
    return null;
  }
  return new WsCtor(url);
}

function buildTurnStartRpc(id: number | string, threadId: string, message: string) {
  return {
    jsonrpc: "2.0" as const,
    id,
    method: "turn/start" as const,
    params: {
      threadId,
      input: [
        {
          type: "text" as const,
          text: message,
        },
      ],
    },
  };
}

function isJsonRpcResponseObject(value: unknown): value is {
  id?: number | string;
  result?: unknown;
  error?: { message?: string; code?: number };
  method?: unknown;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  // JSON-RPC 2.0 responses never include `method` (requests/notifications do) and must have `result` or `error`.
  if (typeof rec.method === "string") {
    return false;
  }
  return "result" in rec || "error" in rec;
}

/**
 * Deduplicated, loopback-only, Context-Firewall-safe async Commander wakeup via
 * Codex App Server JSON-RPC `turn/start` (`http://127.0.0.1:...` or `ws://127.0.0.1:...`).
 * Guards against concurrent in-flight duplicates, records dedup keys only on verified delivery
 * success, and degrades cleanly without throwing when unreachable.
 */
export class CodexAppServerWakeupDispatcher {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn: CodexFetchLike;
  private readonly webSocketFactory?: WebSocketFactory;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;
  private readonly sentKeys = new Set<string>();
  private readonly inFlightKeys = new Set<string>();
  private lastSentAt = 0;

  constructor(options: CodexAppServerWakeupOptions = {}) {
    this.env = options.env ?? process.env;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.webSocketFactory = options.webSocketFactory;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CODEX_WAKEUP_TIMEOUT_MS;
    this.cooldownMs = options.cooldownMs ?? 0;
  }

  /** Returns true when a valid loopback `MARSHAI_CODEX_APP_SERVER_URL` and `CODEX_THREAD_ID` are set. */
  isAvailable(): boolean {
    return (
      validateLoopbackAppServerUrl(this.env[CODEX_APP_SERVER_URL_ENV]) !== null &&
      validateCodexThreadId(this.env[CODEX_THREAD_ID_ENV]) !== null
    );
  }

  private rememberKey(eventKey: string): void {
    this.sentKeys.add(eventKey);
    if (this.sentKeys.size > MAX_DEDUP_KEYS) {
      const oldest = this.sentKeys.values().next().value;
      if (oldest !== undefined) {
        this.sentKeys.delete(oldest);
      }
    }
  }

  private async sendViaHttp(
    url: URL,
    threadId: string,
    message: string
  ): Promise<WakeupSendResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(url.href, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(buildTurnStartRpc(1, threadId, message)),
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) {
        return { sent: false, skippedReason: `HTTP ${res.status}` };
      }
      if (res.status === 204) {
        return { sent: true };
      }
      if (typeof res.json !== "function") {
        return { sent: false, skippedReason: "Missing JSON response parser" };
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch (err) {
        return {
          sent: false,
          skippedReason:
            err instanceof Error ? `Invalid JSON response: ${err.message}` : "Invalid JSON response",
        };
      }
      if (!isJsonRpcResponseObject(body)) {
        return {
          sent: false,
          skippedReason: "Unexpected non-JSON-RPC HTTP response",
        };
      }
      if (body.error) {
        return {
          sent: false,
          skippedReason: body.error.message || `JSON-RPC error ${body.error.code ?? ""}`.trim(),
        };
      }
      if (body.id !== undefined && body.id !== 1) {
        return {
          sent: false,
          skippedReason: `Mismatched JSON-RPC response id (${String(body.id)})`,
        };
      }
      return { sent: true };
    } catch (err) {
      return {
        sent: false,
        skippedReason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendViaWebSocket(
    url: URL,
    threadId: string,
    message: string
  ): Promise<WakeupSendResult> {
    let ws: WebSocketLike | null;
    try {
      ws = this.webSocketFactory ? this.webSocketFactory(url.href) : defaultWebSocketFactory(url.href);
    } catch (err) {
      return {
        sent: false,
        skippedReason: err instanceof Error ? err.message : String(err),
      };
    }
    if (!ws) {
      return {
        sent: false,
        skippedReason: "WebSocket client unavailable in this Node runtime.",
      };
    }

    return new Promise<WakeupSendResult>((resolve) => {
      let settled = false;
      let phase: "init" | "turn" = "init";

      const onOpen = () => {
        try {
          ws?.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                clientInfo: {
                  name: "marshai",
                  version: MARSHAI_VERSION,
                },
              },
            })
          );
        } catch (err) {
          finish({
            sent: false,
            skippedReason: err instanceof Error ? err.message : String(err),
          });
        }
      };

      const onMessage = (evt: unknown) => {
        let parsed: unknown;
        try {
          const rawData = (evt as { data?: unknown })?.data;
          const text = typeof rawData === "string" ? rawData : String(rawData ?? "");
          parsed = JSON.parse(text);
        } catch {
          // Ignore non-JSON frames until matching JSON-RPC response arrives or timeout fires.
          return;
        }
        if (!isJsonRpcResponseObject(parsed)) {
          // Ignore server notifications and server-initiated requests (which contain `method`).
          return;
        }
        if (parsed.id === 1 && phase === "init") {
          if (parsed.error) {
            finish({
              sent: false,
              skippedReason: parsed.error.message || "Codex App Server initialize error",
            });
            return;
          }
          phase = "turn";
          try {
            ws?.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "initialized",
                params: {},
              })
            );
            ws?.send(JSON.stringify(buildTurnStartRpc(2, threadId, message)));
          } catch (err) {
            finish({
              sent: false,
              skippedReason: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        if (parsed.id === 2 && phase === "turn") {
          if (parsed.error) {
            finish({
              sent: false,
              skippedReason: parsed.error.message || "Codex App Server turn/start error",
            });
          } else {
            finish({ sent: true });
          }
        }
      };

      const onError = () => {
        finish({ sent: false, skippedReason: "WebSocket transport error" });
      };

      const onClose = () => {
        finish({ sent: false, skippedReason: "WebSocket closed before turn/start completed" });
      };

      const finish = (result: WakeupSendResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws?.removeEventListener?.("open", onOpen);
        ws?.removeEventListener?.("message", onMessage);
        ws?.removeEventListener?.("error", onError);
        ws?.removeEventListener?.("close", onClose);
        try {
          ws?.close();
        } catch {
          // Ignore close errors.
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        finish({ sent: false, skippedReason: "WebSocket wakeup timeout" });
      }, this.timeoutMs);

      // Register message/error/close BEFORE open so synchronous or microtask open callbacks never race.
      ws.addEventListener("message", onMessage);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
      ws.addEventListener("open", onOpen);
    });
  }

  /** Sends a deduplicated, bounded Context-Firewall-safe wakeup turn to the Codex thread. */
  async sendWakeup(eventKey: string, message: string): Promise<WakeupSendResult> {
    if (this.sentKeys.has(eventKey) || this.inFlightKeys.has(eventKey)) {
      return { sent: false, deduplicated: true, skippedReason: "already_sent" };
    }

    const url = validateLoopbackAppServerUrl(this.env[CODEX_APP_SERVER_URL_ENV]);
    const threadId = validateCodexThreadId(this.env[CODEX_THREAD_ID_ENV]);
    if (!url || !threadId) {
      return {
        sent: false,
        skippedReason: "Valid loopback MARSHAI_CODEX_APP_SERVER_URL or CODEX_THREAD_ID unavailable.",
      };
    }

    const now = Date.now();
    if (this.cooldownMs > 0 && now - this.lastSentAt < this.cooldownMs) {
      return { sent: false, skippedReason: "cooldown_active" };
    }

    const boundedMsg = message.trim().slice(0, MAX_MESSAGE_CHARS);
    if (!boundedMsg) {
      return { sent: false, skippedReason: "empty_message" };
    }

    this.inFlightKeys.add(eventKey);
    try {
      const outcome =
        url.protocol === "ws:"
          ? await this.sendViaWebSocket(url, threadId, boundedMsg)
          : await this.sendViaHttp(url, threadId, boundedMsg);

      if (outcome.sent) {
        this.rememberKey(eventKey);
        this.lastSentAt = Date.now();
      }
      return outcome;
    } finally {
      this.inFlightKeys.delete(eventKey);
    }
  }
}
