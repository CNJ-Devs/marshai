import { spawn, type SpawnOptions } from "node:child_process";
import type { AdapterHealth, ExecutorProfileConfig, SpawnFn } from "../types.js";

export interface CliProbeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

/** Runs a short read-only CLI probe with a bounded timeout. */
export function runCliProbe(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 5000,
  spawnFn: SpawnFn = spawn,
  extraOptions?: Partial<SpawnOptions>
): Promise<CliProbeResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (result: CliProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const child = spawnFn(command, args, {
      ...extraOptions,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut: true,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut: false,
        spawnError: err.message,
      });
    });

    child.on("close", (code) => {
      finish({
        exitCode: code,
        stdout,
        stderr,
        timedOut: false,
      });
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
