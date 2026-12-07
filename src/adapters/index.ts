import type { AdapterKind, ExecutorAdapter } from "../types.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";

const adapters: Record<AdapterKind, ExecutorAdapter> = {
  codex: new CodexAdapter(),
  claude: new ClaudeAdapter(),
  antigravity: new AntigravityAdapter(),
};

/** Returns the registered adapter implementation for an adapter kind. */
export function getAdapter(kind: AdapterKind): ExecutorAdapter {
  const adapter = adapters[kind];
  if (!adapter) {
    throw new Error(`Unsupported adapter kind: ${String(kind)}`);
  }
  return adapter;
}

export { CodexAdapter, ClaudeAdapter, AntigravityAdapter };
