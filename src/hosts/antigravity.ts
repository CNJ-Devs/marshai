/**
 * Antigravity host integration helpers (loopback Language Server RPCs).
 * Never logs to stdout and never transmits CSRF tokens to non-loopback hosts.
 */

export const ANTIGRAVITY_LS_ADDRESS_ENV = "ANTIGRAVITY_LS_ADDRESS";
export const ANTIGRAVITY_CSRF_TOKEN_ENV = "ANTIGRAVITY_CSRF_TOKEN";

const DEFAULT_LS_REFRESH_TIMEOUT_MS = 2_500;

export interface ParsedLoopbackAddress {
  host: string;
  port: number;
  origin: string;
}

/**
 * Validates that an Antigravity LS address points strictly to a loopback host and port.
 * Accepts `localhost:PORT`, `127.0.0.1:PORT`, `[::1]:PORT`, or `http://...` variants.
 * Returns null for any non-loopback host, path/query injection, credentials, or invalid port.
 */
export function parseLoopbackLsAddress(raw: string | undefined): ParsedLoopbackAddress | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) {
    return null;
  }
  if (url.pathname && url.pathname !== "/") {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  const isLoopback =
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
  if (!isLoopback) {
    return null;
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const hostBracketed = hostname === "::1" ? "[::1]" : hostname;
  return {
    host: hostBracketed,
    port,
    origin: `${url.protocol}//${hostBracketed}:${port}`,
  };
}

/** Returns true when Antigravity loopback LS env vars are present and safely parseable. */
export function isAntigravityLsAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  const token = env[ANTIGRAVITY_CSRF_TOKEN_ENV]?.trim();
  if (!token) {
    return false;
  }
  return parseLoopbackLsAddress(env[ANTIGRAVITY_LS_ADDRESS_ENV]) !== null;
}

export interface RefreshAntigravityMcpOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface RefreshAntigravityMcpResult {
  attempted: boolean;
  refreshed: boolean;
  reason?: string;
}

/**
 * Best-effort hot-reload of Antigravity MCP servers via loopback `RefreshMcpServers` Connect RPC.
 * Never throws; fails safely when env vars are missing, non-loopback, or unreachable.
 */
export async function refreshAntigravityMcpServers(
  options: RefreshAntigravityMcpOptions = {}
): Promise<RefreshAntigravityMcpResult> {
  const env = options.env ?? process.env;
  const token = env[ANTIGRAVITY_CSRF_TOKEN_ENV]?.trim();
  const parsed = parseLoopbackLsAddress(env[ANTIGRAVITY_LS_ADDRESS_ENV]);

  if (!token || !parsed) {
    return {
      attempted: false,
      refreshed: false,
      reason: "Antigravity loopback LS credentials not available.",
    };
  }

  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return {
      attempted: false,
      refreshed: false,
      reason: "Global fetch unavailable.",
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_LS_REFRESH_TIMEOUT_MS;
  const endpoint = `${parsed.origin}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`;

  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "x-codeium-csrf-token": token,
      },
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return {
        attempted: true,
        refreshed: false,
        reason: `RefreshMcpServers returned HTTP ${res.status}`,
      };
    }
    return {
      attempted: true,
      refreshed: true,
    };
  } catch (err) {
    return {
      attempted: true,
      refreshed: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
