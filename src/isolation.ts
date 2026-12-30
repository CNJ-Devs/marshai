import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { getBuiltinAdapter } from "exogent/adapters";
import { createIsolatedSignInSpec, prepareIsolatedProfile } from "exogent/isolation";
import { createSession } from "exogent/session";
import type { ExecutorProfileConfig } from "./types.js";
import { isolationConfig } from "./config.js";

export function isolationKind(profile: ExecutorProfileConfig) {
  if (profile.adapter !== "acp") return profile.adapter;
  const command = path.basename(profile.command).toLowerCase().replace(/\.exe$/, "");
  if (command === "agy") return "antigravity";
  if (command === "cursor-agent" || command === "cursor") return "cursor";
  if (command === "opencode" || command === "claude" || command === "codex") return command;
  return "custom";
}

const loginMarker = ".marshai-login";

export function prepareIsolatedSignIn(profile: ExecutorProfileConfig) {
  const kind = isolationKind(profile);
  const config = isolationConfig(profile);
  prepareIsolatedProfile(config, kind, profile.env);
  const spec = createIsolatedSignInSpec(kind, config, { command: profile.command, env: profile.env });
  // A login can replace the account even if the command later exits unsuccessfully.
  const temp = path.join(config.profileDir, randomUUID());
  fs.writeFileSync(temp, "", { flag: "wx", mode: 0o600 });
  fs.renameSync(temp, path.join(config.profileDir, loginMarker));
  return spec;
}

export function accountScope(profile: ExecutorProfileConfig): string | undefined {
  if (profile.trustProfile !== "isolated-app") return undefined;
  const isolation = isolationConfig(profile);
  const identity = (file: string) => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && [String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
  };
  const inherited = profile.envAllowlist?.map(key => [key, process.env[key]]);
  return createHash("sha256").update(JSON.stringify([
    profile.adapter, profile.command, profile.executionMode, isolation, identity(isolation.profileDir),
    identity(path.join(isolation.profileDir, loginMarker)), inherited, profile.env, profile.mcpServers, profile.extraArgs,
    profile.acpReadOnlyArgs, profile.runArgs, profile.resumeArgs, profile.reviewArgs,
  ])).digest("hex");
}

// MarshAI owns oneshot parsing and process lifetime. Constructing Exogent's lazy route runs
// its workspace, unmanaged-flag and MCP checks without submitting a turn or launching a child.
export function checkIsolatedLaunch(profile: ExecutorProfileConfig, cwd: string): void {
  if (profile.trustProfile !== "isolated-app" || profile.adapter === "acp" || profile.executionMode === "session") return;
  const session = createSession(getBuiltinAdapter(profile.adapter), {
    cwd, profile: { command: profile.command, env: profile.env, extraArgs: profile.extraArgs },
    options: { executionMode: "oneshot", trustProfile: "isolated-app", attachMcpServers: profile.mcpServers },
    isolation: isolationConfig(profile),
  });
  void session.close();
}
