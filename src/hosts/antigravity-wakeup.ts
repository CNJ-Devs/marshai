import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const ANTIGRAVITY_AGENTAPI_EXE_ENV = "ANTIGRAVITY_AGENTAPI_EXE";
export const ANTIGRAVITY_CONVERSATION_ID_ENV = "ANTIGRAVITY_CONVERSATION_ID";

// Must start with alphanumeric so option-like IDs (e.g. "--as-user") are rejected.
const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const DEFAULT_WAKEUP_TIMEOUT_MS = 5_000;
const MAX_DEDUP_KEYS = 1000;
const MAX_MESSAGE_CHARS = 1200;

export interface ExecFileOptions {
  timeout: number;
  windowsHide: boolean;
  env: NodeJS.ProcessEnv;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  cb: (err: Error | null) => void
) => void;

export interface AntigravityWakeupOptions {
  env?: NodeJS.ProcessEnv;
  execFileFn?: ExecFileLike;
  timeoutMs?: number;
  cooldownMs?: number;
  /** Pass `--as-user` flag (only permitted when running inside an Antigravity sidecar process). Default: false. */
  asUser?: boolean;
}

export interface WakeupSendResult {
  sent: boolean;
  deduplicated?: boolean;
  skippedReason?: string;
}

function validateExecutablePath(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (!path.isAbsolute(trimmed)) return null;
  try {
    const stat = fs.lstatSync(trimmed);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function validateConversationId(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !CONVERSATION_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  cb: (err: Error | null) => void
): void {
  execFile(file, [...args], options, (err) => cb(err));
}

/**
 * Deduplicated, Context-Firewall-safe async Commander wakeup via Antigravity's
 * `language_server agentapi send-message [--as-user] <recipient_id> <content>`.
 * Strictly validates executable path & conversation ID, forwards env, never leaks raw logs/prompts,
 * records dedup keys only on delivery success, and never throws.
 */
export class AntigravityWakeupDispatcher {
  private readonly env: NodeJS.ProcessEnv;
  private readonly execFileFn: ExecFileLike;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;
  private readonly asUser: boolean;
  private readonly sentKeys = new Set<string>();
  private lastSentAt = 0;

  constructor(options: AntigravityWakeupOptions = {}) {
    this.env = options.env ?? process.env;
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WAKEUP_TIMEOUT_MS;
    this.cooldownMs = options.cooldownMs ?? 0;
    this.asUser = Boolean(options.asUser);
  }

  /** Returns true when valid `ANTIGRAVITY_AGENTAPI_EXE` and `ANTIGRAVITY_CONVERSATION_ID` are available. */
  isAvailable(): boolean {
    return (
      validateExecutablePath(this.env[ANTIGRAVITY_AGENTAPI_EXE_ENV]) !== null &&
      validateConversationId(this.env[ANTIGRAVITY_CONVERSATION_ID_ENV]) !== null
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

  /** Sends a deduplicated, bounded Context-Firewall-safe wakeup message to the Commander conversation. */
  async sendWakeup(eventKey: string, message: string): Promise<WakeupSendResult> {
    if (this.sentKeys.has(eventKey)) {
      return { sent: false, deduplicated: true, skippedReason: "already_sent" };
    }

    const exePath = validateExecutablePath(this.env[ANTIGRAVITY_AGENTAPI_EXE_ENV]);
    const convId = validateConversationId(this.env[ANTIGRAVITY_CONVERSATION_ID_ENV]);
    if (!exePath || !convId) {
      return {
        sent: false,
        skippedReason: "Antigravity agentapi executable or conversation ID unavailable.",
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

    // Go's flag package requires flags BEFORE positional arguments.
    const argv = this.asUser
      ? ["agentapi", "send-message", "--as-user", convId, boundedMsg]
      : ["agentapi", "send-message", convId, boundedMsg];

    return new Promise<WakeupSendResult>((resolve) => {
      try {
        this.execFileFn(
          exePath,
          argv,
          { timeout: this.timeoutMs, windowsHide: true, env: this.env },
          (err) => {
            if (err) {
              resolve({ sent: false, skippedReason: err.message });
            } else {
              this.rememberKey(eventKey);
              this.lastSentAt = Date.now();
              resolve({ sent: true });
            }
          }
        );
      } catch (err) {
        resolve({
          sent: false,
          skippedReason: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }
}
