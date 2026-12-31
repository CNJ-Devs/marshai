import { isolationConfig } from "../config.js";
import { accountScope, isolationKind, prepareAccount } from "../isolation.js";
import { customAdapter, getBuiltinAdapter } from "exogent/adapters";
import { parseCliEnvelope } from "exogent/core";
import { spawnProcessGroup, stopProcessGroup } from "exogent/process";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AdapterHealth, ExecutorProfileConfig, SpawnFn } from "../types.js";

export const MAX_PROBE_OUTPUT_BYTES = 512 * 1024;

export interface CliProbeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

// onProbe retains only the tail, but the version banner and provider list
// may begin before that boundary. Setup also consumes whole JSON documents.
function captureProbeOutput(child: ChildProcess, maxBytes = MAX_PROBE_OUTPUT_BYTES) {
  const makeState = () => ({
    decoder: new StringDecoder("utf8"),
    text: "",
    bytes: 0,
    truncated: false,
    flushed: false,
  });
  const stdoutState = makeState();
  const stderrState = makeState();

  const append = (state: ReturnType<typeof makeState>, chunk: Buffer | string) => {
    if (state.truncated) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    const remaining = maxBytes - state.bytes;
    if (remaining <= 0) {
      state.truncated = true;
      return;
    }
    if (buf.length <= remaining) {
      state.bytes += buf.length;
      state.text += state.decoder.write(buf);
    } else {
      state.bytes = maxBytes;
      state.truncated = true;
      state.text += state.decoder.write(buf.subarray(0, remaining));
    }
  };

  const flush = (state: ReturnType<typeof makeState>) => {
    if (state.flushed) return;
    state.flushed = true;
    if (!state.truncated) {
      state.text += state.decoder.end();
    }
  };

  child.stdout?.on("data", (chunk: Buffer | string) => append(stdoutState, chunk));
  child.stderr?.on("data", (chunk: Buffer | string) => append(stderrState, chunk));
  child.stdout?.once("end", () => flush(stdoutState));
  child.stderr?.once("end", () => flush(stderrState));

  return {
    finish(): { stdout: string; stderr: string } {
      flush(stdoutState);
      flush(stderrState);
      return { stdout: stdoutState.text, stderr: stderrState.text };
    },
  };
}

// Use a single probe so MarshAI controls auth fallbacks and environment shortcuts.
async function probeWithExogent(
  command: string, args: string[], env: NodeJS.ProcessEnv
): Promise<CliProbeResult> {
  let result: CliProbeResult | undefined;
  let output: ReturnType<typeof captureProbeOutput> | undefined;
  let spawnError: string | undefined;
  const health = await customAdapter.checkHealth({ command, healthcheckArgs: args, env }, {
    spawnTransport(spec, launch) {
      const child = launch({ ...spec, clearEnv: true });
      output = captureProbeOutput(child);
      child.once("error", err => { spawnError = err.message; });
      return child;
    },
    onProbe({ exitCode, stopped, stdout, stderr }) {
      result = {
        exitCode: stopped ? null : exitCode,
        timedOut: stopped,
        ...(output ? output.finish() : { stdout, stderr }),
        ...(spawnError && { spawnError }),
      };
    },
  });
  return result ?? {
    exitCode: null, timedOut: false, stdout: "", stderr: "",
    spawnError: health.message ?? "CLI unavailable.",
  };
}

export function runCliProbe(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 5000,
  spawnFn: SpawnFn = spawn,
  extraOptions?: Partial<SpawnOptions>
): Promise<CliProbeResult> {
  const native = spawnFn === spawn && !extraOptions;
  if (native && timeoutMs === 5000) return probeWithExogent(command, args, env);

  // Setup and agy usage have longer deadlines. Injected children and Windows
  // command shims may also lack the three pipes required by Exogent.
  return new Promise((resolve) => {
    const group = native
      ? spawnProcessGroup({ command, args, cwd: process.cwd(), clearEnv: true, envOverrides: env })
      : undefined;
    const child = group ?? spawnFn(command, args, {
      ...extraOptions, env, stdio: ["ignore", "pipe", "pipe"],
    });
    group?.stdin.on("error", () => {}).end();
    const output = captureProbeOutput(child);
    const timer = setTimeout(() => {
      if (group) void stopProcessGroup(group).catch(() => group.kill("SIGKILL"));
      else child.kill("SIGTERM");
      resolve({ ...output.finish(), exitCode: null, timedOut: true });
    }, timeoutMs);
    child.on("error", err => {
      clearTimeout(timer);
      resolve({ ...output.finish(), exitCode: null, timedOut: false, spawnError: err.message });
    });
    child.on("close", exitCode => {
      clearTimeout(timer);
      resolve({ ...output.finish(), exitCode, timedOut: false });
    });
  });
}

const HTTP_429_PATTERN =
  /\b(?:http(?:\/\d(?:\.\d)?)?\s+|(?:status(?:_?code)?|code|error)"?\s*[:=]\s*)429\b|\(429\)|\b429\s+too\s+many/i;
const HTTP_401_PATTERN =
  /\b(?:http(?:\/\d(?:\.\d)?)?\s+|(?:status(?:_?code)?|code|error)"?\s*[:=]\s*)401\b|\(401\)|\b401\s+unauthorized\b/i;

/** Returns true for transient rate-limit, network, or timeout errors during an auth probe. */
export function isTransientProbeError(text: string, timedOut: boolean): boolean {
  if (timedOut) {
    return true;
  }
  const lower = text.toLowerCase();
  return (
    HTTP_429_PATTERN.test(text) ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("dial tcp") ||
    lower.includes("no such host") ||
    lower.includes("enotfound") ||
    lower.includes("econnrefused") ||
    lower.includes("etimedout") ||
    lower.includes("network")
  );
}

/** Returns true when CLI output explicitly indicates missing or invalid authentication. */
export function isAuthFailureText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("not logged in") ||
    lower.includes("unauthenticated") ||
    lower.includes("unauthorized") ||
    lower.includes("login required") ||
    lower.includes("please run /login") ||
    lower.includes("invalid api key") ||
    HTTP_401_PATTERN.test(text)
  );
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export function firstNonEmptyLine(text: string): string | undefined {
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

/** Runs a quick CLI version probe with a 5-second timeout. */
export async function checkCliVersion(
  profile: ExecutorProfileConfig,
  args: string[] = ["--version"],
  spawnFn: SpawnFn = spawn
): Promise<AdapterHealth> {
  if (profile.trustProfile === "isolated-app") return isolatedHealth(profile);
  const probe = await runCliProbe(
    profile.command,
    args,
    { ...process.env, ...profile.env },
    5000,
    spawnFn
  );

  if (probe.timedOut) {
    return {
      status: "unavailable",
      available: false,
      message: `Timed out checking "${profile.command} ${args.join(" ")}"`,
    };
  }
  if (probe.spawnError) {
    return {
      status: "unavailable",
      available: false,
      message: probe.spawnError,
    };
  }
  const firstLine = firstNonEmptyLine(probe.stdout || probe.stderr);
  if (probe.exitCode === 0) {
    return {
      status: "ready",
      available: true,
      version: firstLine,
    };
  }
  return {
    status: "unavailable",
    available: false,
    message: firstLine || `Exited with code ${probe.exitCode ?? "unknown"}`,
  };
}

export async function checkLoginStatus(
  kind: "claude" | "codex",
  profile: ExecutorProfileConfig,
  spawnFn?: SpawnFn
): Promise<AdapterHealth> {
  if (profile.trustProfile === "isolated-app") return isolatedHealth(profile);
  const version = await checkCliVersion(profile, ["--version"], spawnFn);
  if (!version.available) return version;
  const claude = kind === "claude";
  const probe = await runCliProbe(
    profile.command, [claude ? "auth" : "login", "status"], { ...process.env, ...profile.env }, 5000, spawnFn
  );
  const loginHint = claude
    ? "Not logged in; run 'claude auth login' or set ANTHROPIC_API_KEY"
    : "Not authenticated; run 'codex login' or verify CODEX_HOME";
  const needsAuth = (message: string): AdapterHealth => ({
    status: "needs_auth", available: false, version: version.version, message,
  });
  if (claude) {
    const auth = parseCliEnvelope(probe.stdout.trim());
    if (auth?.loggedIn === false) return needsAuth(loginHint);
    if (auth?.loggedIn === true) {
      const method = typeof auth.authMethod === "string" && auth.authMethod !== "none"
        ? ` (${auth.authMethod})` : "";
      return { ...version, message: `Authenticated${method}` };
    }
  }
  const combined = `${probe.stdout}\n${probe.stderr}`.trim();
  const line = firstNonEmptyLine(combined);
  if (probe.exitCode === 0 && !isAuthFailureText(combined)) {
    return { ...version, message: line || "Authenticated" };
  }
  if (isTransientProbeError(combined, probe.timedOut)) {
    return { ...version, message: "CLI installed; auth probe inconclusive (transient network or rate-limit)" };
  }
  return needsAuth(line || loginHint);
}

export async function isolatedHealth(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
  try {
    prepareAccount(profile);
    const scope = accountScope(profile);
    const adapter = getBuiltinAdapter(isolationKind(profile));
    const command =
      profile.command === adapter.command && adapter.resolveCommand
        ? undefined
        : profile.command;
    const health = await adapter.checkHealth({
      command, env: profile.env, healthcheckArgs: profile.healthcheckArgs,
    }, { isolation: isolationConfig(profile) });
    if (scope !== accountScope(profile)) throw new Error("Account changed during health check.");
    return health;
  } catch (error) {
    return { status: "unavailable", available: false, message: error instanceof Error ? error.message : "Isolation failed." };
  }
}
