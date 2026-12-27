import type { AdapterKind, ExecutorAdapter } from "../types.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { CustomAdapter } from "./custom.js";

const adapters = new Map<AdapterKind, ExecutorAdapter>([
  ["codex", new CodexAdapter()],
  ["claude", new ClaudeAdapter()],
  ["antigravity", new AntigravityAdapter()],
  ["custom", new CustomAdapter()],
]);

export function getAdapter(kind: AdapterKind): ExecutorAdapter {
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

export { CodexAdapter, ClaudeAdapter, AntigravityAdapter, CustomAdapter };
