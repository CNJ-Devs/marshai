import type { AdapterKind, ExecutorAdapter } from "../types.js";
import { AcpAdapter, SessionAdapter } from "./acp.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { CursorAdapter } from "./cursor.js";
import { CustomAdapter } from "./custom.js";
import { OpenCodeAdapter } from "./opencode.js";

const defaultAdapters = new Map<AdapterKind, ExecutorAdapter>([
  ["codex", new CodexAdapter()],
  ["claude", new ClaudeAdapter()],
  ["antigravity", new AntigravityAdapter()],
  ["opencode", new OpenCodeAdapter()],
  ["cursor", new CursorAdapter()],
  ["custom", new CustomAdapter()],
  ["acp", new AcpAdapter()],
]);

const adapters = new Map<AdapterKind, ExecutorAdapter>(defaultAdapters);

export function getAdapter(kind: AdapterKind, mode?: "oneshot" | "session"): ExecutorAdapter {
  if (mode === "session" && (kind === "codex" || kind === "claude")) return new SessionAdapter(kind);
  const adapter = adapters.get(kind);
  if (!adapter) {
    throw new Error(`Unsupported adapter kind: ${String(kind)}`);
  }
  return adapter;
}

/** Returns true when `kind` has been replaced or registered at runtime via `registerAdapter()`. */
export function isAdapterOverridden(kind: AdapterKind): boolean {
  return adapters.get(kind) !== defaultAdapters.get(kind);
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
export {
  DEFAULT_DISCOVER_MODELS_TIMEOUT_MS,
  discoverModelsForProfiles,
  type DiscoveredModelsEntry,
  type DiscoverModelsBatchResult,
  type DiscoverModelsOptions,
  type ListModelsFn,
} from "./models.js";
export {
  DEFAULT_QUOTA_PROBE_TIMEOUT_MS,
  probeQuotasForProfiles,
  type ExecutorQuotaEntry,
  type ProbeQuotasOptions,
  type ProbeQuotasResult,
  type QuotaProbeFn,
  type QuotaSummary,
} from "./quota.js";
