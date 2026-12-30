import type { AdapterKind, ExecutorAdapter } from "../types.js";
import { AcpAdapter, SessionAdapter } from "./acp.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { CursorAdapter } from "./cursor.js";
import { CustomAdapter } from "./custom.js";
import { OpenCodeAdapter } from "./opencode.js";

const adapters = new Map<AdapterKind, ExecutorAdapter>([
  ["codex", new CodexAdapter()],
  ["claude", new ClaudeAdapter()],
  ["antigravity", new AntigravityAdapter()],
  ["opencode", new OpenCodeAdapter()],
  ["cursor", new CursorAdapter()],
  ["custom", new CustomAdapter()],
  ["acp", new AcpAdapter()],
]);

export function getAdapter(kind: AdapterKind, mode?: "oneshot" | "session"): ExecutorAdapter {
  if (mode === "session" && (kind === "codex" || kind === "claude")) return new SessionAdapter(kind);
  const adapter = adapters.get(kind);
  if (!adapter) {
    throw new Error(`Unsupported adapter kind: ${String(kind)}`);
  }
  return adapter;
}

/** Registers or overrides a worker adapter implementation at runtime. */
export function registerAdapter(
  kind: AdapterKind,
  adapter: ExecutorAdapter
): void {
  adapters.set(kind, adapter);
}

export function listAdapterKinds(): AdapterKind[] {
  return [...adapters.keys()];
}

export {
  AcpAdapter,
  CodexAdapter,
  ClaudeAdapter,
  AntigravityAdapter,
  OpenCodeAdapter,
  CursorAdapter,
  CustomAdapter,
};
