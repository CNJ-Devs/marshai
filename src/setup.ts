import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAdapter } from "./adapters/index.js";
import { runCliProbe } from "./adapters/healthcheck.js";
import {
  getDefaultConfig,
  initConfig,
  loadConfig,
  resolveExecutorProfile,
} from "./config.js";
import type { AdapterHealth, MarshaiConfig, SpawnFn } from "./types.js";

export const SUPPORTED_HOSTS = [
  "antigravity",
  "codex",
  "claude",
  "cursor",
] as const;

export type SupportedHost = (typeof SUPPORTED_HOSTS)[number];

export type SetupActionStatus =
  | "created"
  | "updated"
  | "unchanged"
  | "would_create"
  | "would_update"
  | "skipped"
  | "not_detected"
  | "conflict"
  | "error";

export interface SetupConfigResult {
  path: string;
  status: SetupActionStatus;
  defaultExecutor?: string;
  message?: string;
}

export interface HostSetupResult {
  host: SupportedHost;
  detected: boolean;
  status: SetupActionStatus;
  target?: string;
  restartRequired?: boolean;
  message?: string;
}

export interface SkillLinkResult {
  target: string;
  source: string;
  status: SetupActionStatus;
  message?: string;
}

export interface DoctorSummaryEntry {
  name: string;
  adapter: string;
  enabled: boolean;
  command: string;
  health: AdapterHealth;
}

export interface SetupReport {
  ok: boolean;
  dryRun: boolean;
  entrypoint: string;
  nodePath: string;
  config: SetupConfigResult;
  hosts: HostSetupResult[];
  skills: SkillLinkResult[];
  doctor?: DoctorSummaryEntry[];
}

export type CommandLookupFn = (
  command: string,
  env: NodeJS.ProcessEnv
) => string | null;

export type DoctorProbeFn = (
  configPath: string,
  config: MarshaiConfig
) => Promise<DoctorSummaryEntry[]>;

export interface RunSetupOptions {
  hosts?: SupportedHost[];
  executor?: string;
  dryRun?: boolean;
  force?: boolean;
  skipMcp?: boolean;
  skipSkill?: boolean;
  skipDoctor?: boolean;
  homeDir?: string;
  configPath?: string;
  entrypoint?: string;
  packageRoot?: string;
  nodePath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  commandLookup?: CommandLookupFn;
  doctorFn?: DoctorProbeFn;
}

const PROBE_TIMEOUT_MS = 10_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function arraysEqual(a: unknown, b: readonly string[]): boolean {
  return (
    Array.isArray(a) &&
    a.length === b.length &&
    a.every((item, idx) => item === b[idx])
  );
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolves an executable path by inspecting PATH without spawning a subshell. */
export function findExecutableInPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!command) {
    return null;
  }
  if (command.includes("/") || command.includes(path.sep)) {
    return isExecutableFile(command) ? path.resolve(command) : null;
  }
  const pathValue = env.PATH ?? "";
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getDefaultEntrypoint(): string {
  const selfExt = path.extname(fileURLToPath(import.meta.url)) || ".js";
  return path.resolve(
    fileURLToPath(new URL(`./index${selfExt}`, import.meta.url))
  );
}

function summarizeCliError(
  commandLabel: string,
  res: { exitCode: number | null; stderr: string; stdout: string; timedOut: boolean; spawnError?: string }
): string {
  if (res.timedOut) {
    return `${commandLabel} timed out after ${PROBE_TIMEOUT_MS}ms`;
  }
  if (res.spawnError) {
    return `${commandLabel} failed to start: ${res.spawnError}`;
  }
  const detail = (res.stderr || res.stdout).trim().split(/\r?\n/)[0];
  return detail
    ? `${commandLabel} exited with code ${res.exitCode ?? "unknown"}: ${detail}`
    : `${commandLabel} exited with code ${res.exitCode ?? "unknown"}`;
}

function matchesExpectedStdioServer(
  entry: unknown,
  nodePath: string,
  entrypoint: string
): boolean {
  if (!isPlainObject(entry)) {
    return false;
  }
  if (entry.command !== nodePath || !arraysEqual(entry.args, [entrypoint])) {
    return false;
  }
  if (entry.url !== undefined || entry.serverUrl !== undefined) {
    return false;
  }
  if (entry.type !== undefined && entry.type !== "stdio") {
    return false;
  }
  if (entry.disabled === true) {
    return false;
  }
  return true;
}

function matchesCodexMcpEntry(
  parsed: unknown,
  nodePath: string,
  entrypoint: string
): boolean {
  if (!isPlainObject(parsed)) {
    return false;
  }
  if (parsed.enabled === false) {
    return false;
  }
  if (isPlainObject(parsed.transport)) {
    const t = parsed.transport;
    if (t.type !== undefined && t.type !== "stdio") {
      return false;
    }
    return t.command === nodePath && arraysEqual(t.args, [entrypoint]);
  }
  return matchesExpectedStdioServer(parsed, nodePath, entrypoint);
}

function readOptionalJsonObject(
  filePath: string
):
  | { exists: false }
  | { exists: true; ok: true; data: Record<string, unknown>; writeTarget: string }
  | { exists: true; ok: false; message: string } {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    return {
      exists: true,
      ok: false,
      message: `Cannot inspect ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let writeTarget = filePath;
  try {
    const targetStat = fs.statSync(filePath);
    if (!targetStat.isFile()) {
      return {
        exists: true,
        ok: false,
        message: `Expected a regular JSON file at ${filePath}`,
      };
    }
    if (lstat.isSymbolicLink()) {
      writeTarget = fs.realpathSync.native(filePath);
    }
  } catch (err) {
    return {
      exists: true,
      ok: false,
      message: `Invalid file or broken symlink at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    const raw = fs.readFileSync(writeTarget, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return {
        exists: true,
        ok: false,
        message: `Expected top-level JSON object in ${filePath}`,
      };
    }
    return { exists: true, ok: true, data: parsed, writeTarget };
  } catch (err) {
    return {
      exists: true,
      ok: false,
      message: `Failed to parse JSON at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function writeFileAtomically(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
}

function setupConfig(options: {
  configPath: string;
  executor?: string;
  dryRun: boolean;
  force: boolean;
}): { result: SetupConfigResult; config?: MarshaiConfig } {
  const { configPath, executor, dryRun, force } = options;
  const exists = fs.existsSync(configPath);

  if (!exists) {
    const defaults = getDefaultConfig();
    try {
      if (executor) {
        resolveExecutorProfile(defaults, executor);
      }
    } catch (err) {
      return {
        result: {
          path: configPath,
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
    const targetDefault = executor || defaults.defaultExecutor;
    if (dryRun) {
      defaults.defaultExecutor = targetDefault;
      return {
        result: {
          path: configPath,
          status: "would_create",
          defaultExecutor: targetDefault,
        },
        config: defaults,
      };
    }
    try {
      const initRes = initConfig(force, configPath, executor);
      return {
        result: {
          path: initRes.configPath,
          status: "created",
          defaultExecutor: initRes.config.defaultExecutor,
        },
        config: initRes.config,
      };
    } catch (err) {
      return {
        result: {
          path: configPath,
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  let existing: MarshaiConfig | undefined;
  if (!force) {
    try {
      existing = loadConfig(configPath);
      if (executor) {
        resolveExecutorProfile(existing, executor);
      }
    } catch (err) {
      return {
        result: {
          path: configPath,
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  } else if (executor) {
    try {
      resolveExecutorProfile(getDefaultConfig(), executor);
    } catch (err) {
      return {
        result: {
          path: configPath,
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  if (dryRun) {
    if (force) {
      const defaults = getDefaultConfig();
      const nextDefault = executor || defaults.defaultExecutor;
      defaults.defaultExecutor = nextDefault;
      return {
        result: {
          path: configPath,
          status: "would_update",
          defaultExecutor: nextDefault,
        },
        config: defaults,
      };
    }
    const unchanged = !executor || executor === existing!.defaultExecutor;
    const nextDefault = executor || existing!.defaultExecutor;
    return {
      result: {
        path: configPath,
        status: unchanged ? "unchanged" : "would_update",
        defaultExecutor: nextDefault,
      },
      config: { ...existing!, defaultExecutor: nextDefault },
    };
  }

  try {
    const previousDefault = existing?.defaultExecutor;
    const initRes = initConfig(force, configPath, executor);
    const status: SetupActionStatus = force
      ? "updated"
      : executor && executor !== previousDefault
        ? "updated"
        : "unchanged";
    return {
      result: {
        path: initRes.configPath,
        status,
        defaultExecutor: initRes.config.defaultExecutor,
      },
      config: initRes.config,
    };
  } catch (err) {
    return {
      result: {
        path: configPath,
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function configureJsonMcpHost(params: {
  host: "antigravity" | "cursor";
  detected: boolean;
  explicitlyRequested: boolean;
  configFilePath: string;
  nodePath: string;
  entrypoint: string;
  dryRun: boolean;
}): HostSetupResult {
  const {
    host,
    detected,
    explicitlyRequested,
    configFilePath,
    nodePath,
    entrypoint,
    dryRun,
  } = params;

  if (!detected && !explicitlyRequested) {
    return {
      host,
      detected: false,
      status: "not_detected",
      target: configFilePath,
    };
  }

  const readRes = readOptionalJsonObject(configFilePath);
  if (readRes.exists && !readRes.ok) {
    return {
      host,
      detected,
      status: "error",
      target: configFilePath,
      message: readRes.message,
    };
  }

  const root: Record<string, unknown> = readRes.exists ? { ...readRes.data } : {};
  const rawServers = root.mcpServers;
  if (rawServers !== undefined && !isPlainObject(rawServers)) {
    return {
      host,
      detected,
      status: "error",
      target: configFilePath,
      message: `Expected "mcpServers" to be a JSON object in ${configFilePath}`,
    };
  }

  const servers: Record<string, unknown> = isPlainObject(rawServers)
    ? { ...rawServers }
    : {};
  const existingMarshai = servers.marshai;
  const hadMarshai =
    Object.prototype.hasOwnProperty.call(servers, "marshai") &&
    existingMarshai !== undefined;

  if (hadMarshai && matchesExpectedStdioServer(existingMarshai, nodePath, entrypoint)) {
    return {
      host,
      detected,
      status: "unchanged",
      target: configFilePath,
      restartRequired: false,
    };
  }

  if (dryRun) {
    return {
      host,
      detected,
      status: hadMarshai ? "would_update" : "would_create",
      target: configFilePath,
      restartRequired: true,
    };
  }

  const nextMarshai: Record<string, unknown> = {
    command: nodePath,
    args: [entrypoint],
  };
  if (isPlainObject(existingMarshai) && isPlainObject(existingMarshai.env)) {
    nextMarshai.env = existingMarshai.env;
  }
  servers.marshai = nextMarshai;
  root.mcpServers = servers;

  const writeTarget = readRes.exists ? readRes.writeTarget : configFilePath;
  try {
    writeFileAtomically(writeTarget, `${JSON.stringify(root, null, 2)}\n`);
  } catch (err) {
    return {
      host,
      detected,
      status: "error",
      target: configFilePath,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  return {
    host,
    detected,
    status: hadMarshai ? "updated" : "created",
    target: configFilePath,
    restartRequired: true,
  };
}

async function configureCodexHost(params: {
  codexBin: string | null;
  nodePath: string;
  entrypoint: string;
  dryRun: boolean;
  env: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
}): Promise<HostSetupResult> {
  const { codexBin, nodePath, entrypoint, dryRun, env, spawnFn } = params;
  if (!codexBin) {
    return {
      host: "codex",
      detected: false,
      status: "not_detected",
    };
  }

  const probe = await runCliProbe(
    codexBin,
    ["mcp", "get", "marshai", "--json"],
    env,
    PROBE_TIMEOUT_MS,
    spawnFn
  );
  if (probe.timedOut || probe.spawnError) {
    return {
      host: "codex",
      detected: true,
      status: "error",
      target: "codex mcp",
      message: summarizeCliError("codex mcp get", probe),
    };
  }

  let hadExisting = false;
  if (probe.exitCode === 0) {
    hadExisting = true;
    try {
      const parsed: unknown = JSON.parse(probe.stdout);
      if (matchesCodexMcpEntry(parsed, nodePath, entrypoint)) {
        return {
          host: "codex",
          detected: true,
          status: "unchanged",
          target: "codex mcp",
        };
      }
    } catch {
      // Non-JSON or malformed output: overwrite cleanly via `codex mcp add`.
    }
  }

  if (dryRun) {
    return {
      host: "codex",
      detected: true,
      status: hadExisting ? "would_update" : "would_create",
      target: "codex mcp",
    };
  }

  const addRes = await runCliProbe(
    codexBin,
    ["mcp", "add", "marshai", "--", nodePath, entrypoint],
    env,
    PROBE_TIMEOUT_MS,
    spawnFn
  );
  if (addRes.timedOut || addRes.spawnError || addRes.exitCode !== 0) {
    return {
      host: "codex",
      detected: true,
      status: "error",
      target: "codex mcp",
      message: summarizeCliError("codex mcp add", addRes),
    };
  }

  return {
    host: "codex",
    detected: true,
    status: hadExisting ? "updated" : "created",
    target: "codex mcp",
  };
}

function isNotFoundOutput(res: { stdout: string; stderr: string }): boolean {
  const text = `${res.stderr}\n${res.stdout}`.toLowerCase();
  return text.includes("not found") || text.includes("no mcp server");
}

function isAlreadyExistsOutput(res: { stdout: string; stderr: string }): boolean {
  const text = `${res.stderr}\n${res.stdout}`.toLowerCase();
  return text.includes("already exists");
}

async function configureClaudeHost(params: {
  claudeBin: string | null;
  homeDir: string;
  nodePath: string;
  entrypoint: string;
  dryRun: boolean;
  env: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
}): Promise<HostSetupResult> {
  const { claudeBin, homeDir, nodePath, entrypoint, dryRun, env, spawnFn } =
    params;
  const claudeJsonPath = path.join(homeDir, ".claude.json");
  if (!claudeBin) {
    return {
      host: "claude",
      detected: false,
      status: "not_detected",
      target: claudeJsonPath,
    };
  }

  let hadExisting = false;
  const readRes = readOptionalJsonObject(claudeJsonPath);
  if (readRes.exists && readRes.ok && isPlainObject(readRes.data.mcpServers)) {
    const servers = readRes.data.mcpServers;
    if (Object.prototype.hasOwnProperty.call(servers, "marshai")) {
      const existing = servers.marshai;
      if (existing !== undefined) {
        hadExisting = true;
        if (matchesExpectedStdioServer(existing, nodePath, entrypoint)) {
          return {
            host: "claude",
            detected: true,
            status: "unchanged",
            target: claudeJsonPath,
          };
        }
      }
    }
  }

  if (dryRun) {
    return {
      host: "claude",
      detected: true,
      status: hadExisting ? "would_update" : "would_create",
      target: claudeJsonPath,
    };
  }

  if (hadExisting) {
    const rmRes = await runCliProbe(
      claudeBin,
      ["mcp", "remove", "-s", "user", "marshai"],
      env,
      PROBE_TIMEOUT_MS,
      spawnFn
    );
    if (
      (rmRes.timedOut || rmRes.spawnError || rmRes.exitCode !== 0) &&
      !isNotFoundOutput(rmRes)
    ) {
      return {
        host: "claude",
        detected: true,
        status: "error",
        target: claudeJsonPath,
        message: summarizeCliError("claude mcp remove", rmRes),
      };
    }
  }

  let addRes = await runCliProbe(
    claudeBin,
    ["mcp", "add", "-s", "user", "marshai", "--", nodePath, entrypoint],
    env,
    PROBE_TIMEOUT_MS,
    spawnFn
  );
  if (
    !hadExisting &&
    !addRes.timedOut &&
    !addRes.spawnError &&
    addRes.exitCode !== 0 &&
    isAlreadyExistsOutput(addRes)
  ) {
    hadExisting = true;
    const rmRes = await runCliProbe(
      claudeBin,
      ["mcp", "remove", "-s", "user", "marshai"],
      env,
      PROBE_TIMEOUT_MS,
      spawnFn
    );
    if (rmRes.timedOut || rmRes.spawnError || rmRes.exitCode !== 0) {
      return {
        host: "claude",
        detected: true,
        status: "error",
        target: claudeJsonPath,
        message: summarizeCliError("claude mcp remove", rmRes),
      };
    }
    addRes = await runCliProbe(
      claudeBin,
      ["mcp", "add", "-s", "user", "marshai", "--", nodePath, entrypoint],
      env,
      PROBE_TIMEOUT_MS,
      spawnFn
    );
  }

  if (addRes.timedOut || addRes.spawnError || addRes.exitCode !== 0) {
    return {
      host: "claude",
      detected: true,
      status: "error",
      target: claudeJsonPath,
      message: summarizeCliError("claude mcp add", addRes),
    };
  }

  return {
    host: "claude",
    detected: true,
    status: hadExisting ? "updated" : "created",
    target: claudeJsonPath,
  };
}

function linkSingleSkillTarget(params: {
  source: string;
  canonicalSource: string;
  target: string;
  dryRun: boolean;
  force: boolean;
}): SkillLinkResult {
  const { source, canonicalSource, target, dryRun, force } = params;
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        target,
        source,
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (!lstat) {
    if (dryRun) {
      return { target, source, status: "would_create" };
    }
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(source, target, "dir");
      return { target, source, status: "created" };
    } catch (err) {
      return {
        target,
        source,
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (lstat.isSymbolicLink()) {
    let resolvedTarget: string | null = null;
    try {
      resolvedTarget = fs.realpathSync.native(target);
    } catch {
      resolvedTarget = null;
    }
    if (resolvedTarget === canonicalSource) {
      return { target, source, status: "unchanged" };
    }
    if (dryRun) {
      return { target, source, status: "would_update" };
    }
    try {
      fs.unlinkSync(target);
      fs.symlinkSync(source, target, "dir");
      return { target, source, status: "updated" };
    } catch (err) {
      return {
        target,
        source,
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (!force) {
    return {
      target,
      source,
      status: "conflict",
      message: `Existing non-symlink entry at ${target}; pass --force to replace`,
    };
  }

  if (dryRun) {
    return { target, source, status: "would_update" };
  }
  try {
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(source, target, "dir");
    return { target, source, status: "updated" };
  } catch (err) {
    return {
      target,
      source,
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function setupSkillLinks(params: {
  homeDir: string;
  packageRoot: string;
  includeClaudeSkill: boolean;
  dryRun: boolean;
  force: boolean;
}): SkillLinkResult[] {
  const { homeDir, packageRoot, includeClaudeSkill, dryRun, force } = params;
  const source = path.join(packageRoot, "skills", "marshai");
  const agentsTarget = path.join(homeDir, ".agents", "skills", "marshai");

  if (!fs.existsSync(path.join(source, "SKILL.md"))) {
    return [
      {
        target: agentsTarget,
        source,
        status: "error",
        message: `Bundled skill directory missing SKILL.md at ${source}`,
      },
    ];
  }

  const canonicalSource = fs.realpathSync.native(source);
  const targets = [agentsTarget];
  if (includeClaudeSkill) {
    targets.push(path.join(homeDir, ".claude", "skills", "marshai"));
  }

  return targets.map((target) =>
    linkSingleSkillTarget({
      source,
      canonicalSource,
      target,
      dryRun,
      force,
    })
  );
}

async function runDefaultDoctor(
  _configPath: string,
  config: MarshaiConfig
): Promise<DoctorSummaryEntry[]> {
  const entries: DoctorSummaryEntry[] = [];
  for (const [name, profile] of Object.entries(config.executors)) {
    const adapter = getAdapter(profile.adapter);
    const health = await adapter.healthcheck(profile);
    entries.push({
      name,
      adapter: profile.adapter,
      enabled: profile.enabled,
      command: profile.command,
      health,
    });
  }
  return entries;
}

/** Runs MarshAI onboarding: init config, register MCP hosts, link skill, and check executors. */
export async function runSetup(
  options: RunSetupOptions = {}
): Promise<SetupReport> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const marshaiHome =
    env.MARSHAI_HOME || path.join(homeDir, ".config", "marshai");
  const configPath =
    options.configPath ?? path.join(marshaiHome, "config.json");
  const entrypoint = path.resolve(options.entrypoint ?? getDefaultEntrypoint());
  const packageRoot = path.resolve(
    options.packageRoot ?? path.resolve(path.dirname(entrypoint), "..")
  );
  const nodePath = options.nodePath ?? process.execPath;
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const commandLookup = options.commandLookup ?? findExecutableInPath;
  const explicitlyRequested = Boolean(options.hosts && options.hosts.length > 0);
  const requestedHosts: SupportedHost[] = explicitlyRequested
    ? Array.from(new Set(options.hosts))
    : [...SUPPORTED_HOSTS];

  const cfgPhase = setupConfig({
    configPath,
    executor: options.executor,
    dryRun,
    force,
  });

  const claudeBin = commandLookup("claude", env);
  const hosts: HostSetupResult[] = [];

  if (!options.skipMcp) {
    for (const host of requestedHosts) {
      if (host === "antigravity") {
        const detected =
          commandLookup("agy", env) !== null ||
          fs.existsSync(path.join(homeDir, ".gemini", "antigravity")) ||
          fs.existsSync(path.join(homeDir, ".gemini", "config", "mcp_config.json"));
        hosts.push(
          configureJsonMcpHost({
            host: "antigravity",
            detected,
            explicitlyRequested,
            configFilePath: path.join(
              homeDir,
              ".gemini",
              "config",
              "mcp_config.json"
            ),
            nodePath,
            entrypoint,
            dryRun,
          })
        );
      } else if (host === "cursor") {
        const detected =
          commandLookup("cursor", env) !== null ||
          fs.existsSync(path.join(homeDir, ".cursor"));
        hosts.push(
          configureJsonMcpHost({
            host: "cursor",
            detected,
            explicitlyRequested,
            configFilePath: path.join(homeDir, ".cursor", "mcp.json"),
            nodePath,
            entrypoint,
            dryRun,
          })
        );
      } else if (host === "codex") {
        hosts.push(
          await configureCodexHost({
            codexBin: commandLookup("codex", env),
            nodePath,
            entrypoint,
            dryRun,
            env,
            spawnFn: options.spawnFn,
          })
        );
      } else if (host === "claude") {
        hosts.push(
          await configureClaudeHost({
            claudeBin,
            homeDir,
            nodePath,
            entrypoint,
            dryRun,
            env,
            spawnFn: options.spawnFn,
          })
        );
      }
    }
  }

  const includeClaudeSkill = explicitlyRequested
    ? requestedHosts.includes("claude")
    : claudeBin !== null;

  const skills: SkillLinkResult[] = options.skipSkill
    ? []
    : setupSkillLinks({
        homeDir,
        packageRoot,
        includeClaudeSkill,
        dryRun,
        force,
      });

  let doctor: DoctorSummaryEntry[] | undefined;
  if (
    !options.skipDoctor &&
    !dryRun &&
    cfgPhase.result.status !== "error" &&
    cfgPhase.config
  ) {
    const doctorFn = options.doctorFn ?? runDefaultDoctor;
    doctor = await doctorFn(configPath, cfgPhase.config);
  }

  const hostsOk = hosts.every(
    (h) =>
      h.status !== "error" &&
      (!explicitlyRequested || h.status !== "not_detected")
  );
  const skillsOk = skills.every(
    (s) => s.status !== "error" && s.status !== "conflict"
  );
  const ok = cfgPhase.result.status !== "error" && hostsOk && skillsOk;

  return {
    ok,
    dryRun,
    entrypoint,
    nodePath,
    config: cfgPhase.result,
    hosts,
    skills,
    ...(doctor ? { doctor } : {}),
  };
}
