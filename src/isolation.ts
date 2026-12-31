import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { getBuiltinAdapter, resolveExecutablePath } from "exogent/adapters";
import { createIsolatedSignInSpec, prepareIsolatedProfile } from "exogent/isolation";
import { createSession } from "exogent/session";
import type { ExecutorProfileConfig } from "./types.js";
import { isolationConfig } from "./config.js";

function expandCommandPaths(
  command: string,
  env?: NodeJS.ProcessEnv,
  includeRawBare = false
): string[] {
  const candidates: string[] = [];
  if (command.includes("/") || command.includes("\\")) {
    candidates.push(command);
  } else {
    let resolved: string | undefined;
    try {
      resolved = resolveExecutablePath(command, env);
    } catch {
      // Unreadable PATH entry (e.g. EACCES) must fail soft for display-name / isolation detection.
    }
    if (resolved) candidates.push(resolved);
  }
  const seen = new Set<string>();
  const expanded: string[] = [];
  for (const candidate of candidates) {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      expanded.push(candidate);
    }
    try {
      const real = fs.realpathSync.native(candidate);
      if (!seen.has(real)) {
        seen.add(real);
        expanded.push(real);
      }
    } catch {
      // Keep original path when realpath cannot resolve.
    }
  }
  if (includeRawBare && !command.includes("/") && !command.includes("\\") && !seen.has(command)) {
    expanded.push(command);
  }
  return expanded;
}

const GROK_INSTALL_PATH_RE =
  /(?:^|\/)\.grok\/(?:[^/]+\/)*(?:agent|agent-host|grok)(?:[-.][^/]*)?$/;

/** Detects whether a cursor-family command resolves (directly or via symlink realpath) to Grok Build. */
export function isGrokBuildCommand(
  command: string,
  env?: NodeJS.ProcessEnv
): boolean {
  for (const p of expandCommandPaths(command, env, true)) {
    const normalized = p.replaceAll("\\", "/").toLowerCase();
    const base = path.posix.basename(normalized).replace(/\.(?:cmd|exe|bat)$/i, "");
    if (
      base === "grok" ||
      base.startsWith("grok-") ||
      base === "grokbuild" ||
      GROK_INSTALL_PATH_RE.test(normalized) ||
      /(?:^|\/)(?:grok[- ]?build|grokbuild)(?:\.app)?(?:\/|$)/.test(normalized)
    ) {
      return true;
    }
  }
  return false;
}

function isCursorOrGrokBuildAgentCommand(
  command: string,
  env?: Record<string, string>
): boolean {
  const mergedEnv = env ? { ...process.env, ...env } : process.env;
  for (const p of expandCommandPaths(command, mergedEnv, false)) {
    const normalized = p.replaceAll("\\", "/").toLowerCase();
    const base = path.posix.basename(normalized).replace(/\.(?:cmd|exe|bat)$/i, "");
    if (
      base === "cursor-agent" ||
      base === "cursor" ||
      base === "grok" ||
      base.startsWith("grok-") ||
      base === "grokbuild" ||
      GROK_INSTALL_PATH_RE.test(normalized) ||
      /(?:^|\/)(?:cursor-agent|grok[- ]?build|grokbuild|cursor)(?:\.app)?(?:\/|$)/.test(
        normalized
      )
    ) {
      return true;
    }
  }
  return false;
}

export function isolationKind(profile: ExecutorProfileConfig) {
  if (profile.adapter !== "acp") return profile.adapter;
  const command = path.basename(profile.command).toLowerCase().replace(/\.exe$/, "");
  if (command === "agy") return "antigravity";
  if (
    command === "cursor-agent" ||
    command === "cursor" ||
    command === "grok" ||
    command === "grok-build" ||
    command === "grokbuild" ||
    ((command === "agent" || command === "agent-host") &&
      isCursorOrGrokBuildAgentCommand(profile.command, profile.env))
  ) {
    return "cursor";
  }
  if (command === "opencode" || command === "claude" || command === "codex") return command;
  return "custom";
}

export function prepareAccount(profile: ExecutorProfileConfig) {
  const prepare = () => prepareIsolatedProfile(isolationConfig(profile), isolationKind(profile), profile.env);
  try {
    return prepare();
  } catch (error) {
    // Two detached supervisors can race to create a shared ancestor on first use.
    // Repeat all containment and Exogent checks before accepting the winner's directory.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return prepare();
  }
}

const loginMarker = ".marshai-login";
const loginPending = loginMarker + ".pending";

export function prepareIsolatedSignIn(profile: ExecutorProfileConfig) {
  const kind = isolationKind(profile);
  const config = isolationConfig(profile);
  prepareAccount(profile);
  const adapter = getBuiltinAdapter(kind);
  const command =
    profile.command === adapter.command && adapter.resolveCommand
      ? undefined
      : profile.command;
  const spec = createIsolatedSignInSpec(kind, config, { command, env: profile.env });
  const pending = path.join(config.profileDir, loginPending);
  fs.writeFileSync(pending, "", { flag: "wx", mode: 0o600 });
  return {
    ...spec,
    finish() {
      // A login can replace the account even if the command later exits unsuccessfully.
      const root = isolationConfig(profile).profileDir;
      fs.renameSync(pending, path.join(root, loginMarker));
    },
  };
}

export function accountScope(profile: ExecutorProfileConfig, purpose: "session" | "assignment" = "session"): string | undefined {
  if (profile.trustProfile !== "isolated-app") return undefined;
  const isolation = isolationConfig(profile);
  if (fs.lstatSync(path.join(isolation.profileDir, loginPending), { throwIfNoEntry: false })) {
    throw new Error("Isolated profile sign-in is pending. Finish signing in before dispatch.");
  }
  const identity = (file: string) => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && [String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
  };
  const inherited = profile.envAllowlist?.map(key => [key, process.env[key]]);
  return createHash("sha256").update(JSON.stringify([
    profile.adapter, profile.command, profile.executionMode, isolation, profile.sandbox,
    // A queued assignment may precede first use. Once launched, pin the directory identity too.
    purpose === "session" ? identity(isolation.profileDir) : null,
    identity(path.join(isolation.profileDir, loginMarker)), inherited, profile.env, profile.mcpServers, profile.extraArgs,
    profile.acpReadOnlyArgs, profile.runArgs, profile.resumeArgs, profile.reviewArgs,
  ])).digest("hex");
}

// MarshAI owns oneshot parsing and process lifetime. Constructing Exogent's lazy route runs
// its workspace, unmanaged-flag and MCP checks without submitting a turn or launching a child.
export function checkIsolatedLaunch(profile: ExecutorProfileConfig, cwd: string): void {
  if (profile.trustProfile !== "isolated-app" || profile.adapter === "acp" || profile.executionMode === "session") return;
  const adapter = getBuiltinAdapter(profile.adapter);
  const command =
    profile.command === adapter.command && adapter.resolveCommand
      ? undefined
      : profile.command;
  const session = createSession(adapter, {
    cwd, profile: { command, env: profile.env, extraArgs: profile.extraArgs },
    options: { executionMode: "oneshot", trustProfile: "isolated-app", attachMcpServers: profile.mcpServers },
    isolation: isolationConfig(profile),
  });
  void session.close();
}
