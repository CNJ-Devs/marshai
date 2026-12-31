import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compilePluginBundle, formatStandaloneMcpConfig } from "endogent/plugins";
import { getAdapter } from "./adapters/index.js";
import { runCliProbe } from "./adapters/healthcheck.js";
import {
  getDefaultConfig,
  initConfig,
  loadConfig,
  resolveActiveStrategy,
  resolveExecutorProfile,
} from "./config.js";
import {
  isAntigravityLsAvailable,
  refreshAntigravityMcpServers,
} from "./hosts/antigravity.js";
import {
  assertValidStrategyName,
  DEFAULT_STRATEGY_NAME,
  syncStrategyFiles,
  type StrategySyncResult,
} from "./strategy.js";
import type { AdapterHealth, MarshaiConfig, SpawnFn } from "./types.js";

export const SUPPORTED_HOSTS = [
  "antigravity",
  "codex",
  "claude",
  "cursor",
  "opencode",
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
  strategy?: string;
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
  error?: string;
  config: SetupConfigResult;
  hosts: HostSetupResult[];
  skills: SkillLinkResult[];
  strategy?: StrategySyncResult;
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
  strategy?: string;
  dryRun?: boolean;
  force?: boolean;
  plugin?: boolean;
  skipMcp?: boolean;
  skipSkill?: boolean;
  skipStrategy?: boolean;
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
  fetchFn?: typeof fetch;
}

const PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_HOST_FILE_MODE = 0o600;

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

function isSameOrParentPath(parentPath: string, childPath: string): boolean {
  const rel = path.relative(parentPath, childPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function extractStringEnv(envObj: unknown): Record<string, string> {
  if (!isPlainObject(envObj)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(envObj)) {
    if (typeof val === "string") {
      out[key] = val;
    }
  }
  return out;
}

function mergeLaunchEnv(
  existingEnv: unknown,
  explicitMarshaiHome?: string,
  host?: SupportedHost
): Record<string, string> | undefined {
  const base = extractStringEnv(existingEnv);
  if (host) {
    base.MARSHAI_HOST = host;
  }
  if (explicitMarshaiHome) {
    base.MARSHAI_HOME = explicitMarshaiHome;
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

function getPathSeparator(env: NodeJS.ProcessEnv): string {
  if (env.PATH && env.PATH.includes(";") && !env.PATH.includes(":")) {
    return ";";
  }
  return path.delimiter;
}

function getExecutableCandidates(
  basePath: string,
  env: NodeJS.ProcessEnv
): string[] {
  const pathext =
    process.platform === "win32" || env.PATHEXT
      ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [];
  if (pathext.length === 0) {
    return [basePath];
  }
  const lower = basePath.toLowerCase();
  if (pathext.some((ext) => lower.endsWith(ext.toLowerCase()))) {
    return [basePath];
  }
  const candidates: string[] = [];
  for (const ext of pathext) {
    const lowerExt = ext.toLowerCase();
    if (lowerExt !== ext) {
      candidates.push(`${basePath}${lowerExt}`);
    }
    candidates.push(`${basePath}${ext}`);
  }
  return candidates;
}

function looksLikeCursorOrGrokBuildBinary(filePath: string): boolean {
  const candidates = [filePath];
  try {
    const real = fs.realpathSync.native(filePath);
    if (real !== filePath) candidates.push(real);
  } catch {
    // Keep original path if realpath cannot resolve (e.g., mocked lookup path).
  }
  return candidates.some((candidate) => {
    const normalized = candidate.replaceAll("\\", "/").toLowerCase();
    const base = path.posix.basename(normalized).replace(/\.exe$/, "");
    if (
      base === "cursor-agent" ||
      base === "cursor" ||
      base === "grok" ||
      base === "grok-build" ||
      base === "grokbuild"
    ) {
      return true;
    }
    return (
      /(?:^|\/)\.grok\/bin\/(?:agent|agent-host|grok)(?:\.exe)?$/.test(normalized) ||
      /(?:^|\/)(?:cursor-agent|grok[- ]?build|grokbuild|cursor)(?:\.app)?(?:\/|$)/.test(
        normalized
      )
    );
  });
}

function isExecutableFile(candidate: string, windowsMode: boolean): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (!windowsMode) {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** Resolves an executable path by inspecting PATH (including Windows PATHEXT) without spawning a subshell. */
export function findExecutableInPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!command) {
    return null;
  }
  const windowsMode = process.platform === "win32" || Boolean(env.PATHEXT);
  if (command.includes("/") || command.includes("\\") || command.includes(path.sep)) {
    for (const candidate of getExecutableCandidates(command, env)) {
      if (isExecutableFile(candidate, windowsMode)) {
        return path.resolve(candidate);
      }
    }
    return null;
  }
  const pathValue = env.PATH ?? "";
  const sep = getPathSeparator(env);
  for (const dir of pathValue.split(sep)) {
    if (!dir) {
      continue;
    }
    for (const candidate of getExecutableCandidates(path.join(dir, command), env)) {
      if (isExecutableFile(candidate, windowsMode)) {
        return candidate;
      }
    }
  }
  return null;
}

export function isEphemeralPackagePath(targetPath: string): boolean {
  const normalized = targetPath.replaceAll("\\", "/");
  return [
    "/_npx/",
    "/pnpm/dlx/",
    "/pnpm-cache/dlx/",
    "/dlx-cache/",
    "/.pnpm-store/",
  ].some((cache) => normalized.includes(cache));
}

function resolveDefaultEntrypoint(
  explicitEntrypoint?: string,
  explicitPackageRoot?: string
): {
  entrypoint: string;
  builtExists: boolean;
  packageRoot: string;
} {
  if (explicitEntrypoint) {
    const resolved = path.resolve(explicitEntrypoint);
    return {
      entrypoint: resolved,
      builtExists: fs.existsSync(resolved),
      packageRoot: explicitPackageRoot
        ? path.resolve(explicitPackageRoot)
        : path.resolve(path.dirname(resolved), ".."),
    };
  }

  if (explicitPackageRoot) {
    const packageRoot = path.resolve(explicitPackageRoot);
    const distEntry = path.join(packageRoot, "dist", "index.js");
    return {
      entrypoint: distEntry,
      builtExists: fs.existsSync(distEntry),
      packageRoot,
    };
  }

  const selfPath = fileURLToPath(import.meta.url);
  const selfExt = path.extname(selfPath);
  if (selfExt === ".js") {
    const entry = path.resolve(fileURLToPath(new URL("./index.js", import.meta.url)));
    return {
      entrypoint: entry,
      builtExists: fs.existsSync(entry),
      packageRoot: path.resolve(path.dirname(entry), ".."),
    };
  }

  // Running TypeScript sources directly (e.g., via tsx): point MCP hosts at built dist/index.js.
  const packageRoot = path.resolve(path.dirname(selfPath), "..");
  const distEntry = path.join(packageRoot, "dist", "index.js");
  return {
    entrypoint: distEntry,
    builtExists: fs.existsSync(distEntry),
    packageRoot,
  };
}

function summarizeCliError(
  commandLabel: string,
  res: {
    exitCode: number | null;
    stderr: string;
    stdout: string;
    timedOut: boolean;
    spawnError?: string;
  }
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

function quoteCmdLiteralSegment(segment: string): string {
  return `"${segment.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function quoteWindowsCmdArg(arg: string): string {
  if (!arg) {
    return '""';
  }
  if (!/[\s"&|<>^()%!]/.test(arg)) {
    return arg;
  }
  if (!arg.includes("%")) {
    return quoteCmdLiteralSegment(arg);
  }
  // Escape literal '%' outside quotes via '^%' so `cmd.exe /c` never expands %VAR%.
  return arg
    .split("%")
    .map((segment) => (segment.length > 0 ? quoteCmdLiteralSegment(segment) : ""))
    .join("^%");
}

function quoteHookExecutable(executable: string): string {
  return process.platform === "win32"
    ? quoteWindowsCmdArg(executable)
    : "'" + executable.replace(/'/g, "'\\''") + "'";
}

/** Builds platform-safe spawn command/args, wrapping Windows .cmd/.bat shims via cmd.exe. */
export function buildHostCliInvocation(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
} {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const commandLine = [command, ...args].map(quoteWindowsCmdArg).join(" ");
    return {
      command: comspec,
      args: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command, args };
}

function runHostCli(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = PROBE_TIMEOUT_MS,
  spawnFn?: SpawnFn
) {
  const inv = buildHostCliInvocation(command, args, env);
  return runCliProbe(
    inv.command,
    inv.args,
    env,
    timeoutMs,
    spawnFn,
    inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : undefined
  );
}

function isCodexMcpNotFound(res: { stdout: string; stderr: string }): boolean {
  const raw = `${res.stderr}\n${res.stdout}`;
  const match =
    /(?:^|[\s:])no mcp server named (['"]?)([^\s'"]+)\1 found(?:\.|\s|$)/i.exec(
      raw
    );
  return match?.[2] === "marshai";
}

function isNotFoundOutput(res: { stdout: string; stderr: string }): boolean {
  const text = `${res.stderr}\n${res.stdout}`.toLowerCase();
  return text.includes("not found") || text.includes("no mcp server");
}

function isAlreadyExistsOutput(res: { stdout: string; stderr: string }): boolean {
  const text = `${res.stderr}\n${res.stdout}`.toLowerCase();
  return text.includes("already exists");
}

function matchesExpectedLaunchEnv(
  entryEnv: unknown,
  expectedMarshaiHome?: string,
  expectedHost?: SupportedHost
): boolean {
  if (expectedMarshaiHome) {
    if (!isPlainObject(entryEnv) || entryEnv.MARSHAI_HOME !== expectedMarshaiHome) {
      return false;
    }
  }
  if (expectedHost) {
    if (!isPlainObject(entryEnv) || entryEnv.MARSHAI_HOST !== expectedHost) {
      return false;
    }
  }
  return true;
}

function matchesExpectedStdioServer(
  entry: unknown,
  nodePath: string,
  entrypoint: string,
  expectedMarshaiHome?: string,
  expectedHost?: SupportedHost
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
  return matchesExpectedLaunchEnv(entry.env, expectedMarshaiHome, expectedHost);
}

function matchesCodexMcpEntry(
  parsed: unknown,
  nodePath: string,
  entrypoint: string,
  expectedMarshaiHome?: string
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
    if (t.command !== nodePath || !arraysEqual(t.args, [entrypoint])) {
      return false;
    }
    return matchesExpectedLaunchEnv(t.env, expectedMarshaiHome, "codex");
  }
  return matchesExpectedStdioServer(
    parsed,
    nodePath,
    entrypoint,
    expectedMarshaiHome,
    "codex"
  );
}

function readOptionalJsonObject(
  filePath: string
):
  | { exists: false }
  | {
      exists: true;
      ok: true;
      data: Record<string, unknown>;
      writeTarget: string;
      mode: number;
    }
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
  let mode = DEFAULT_HOST_FILE_MODE;
  try {
    const targetStat = fs.statSync(filePath);
    if (!targetStat.isFile()) {
      return {
        exists: true,
        ok: false,
        message: `Expected a regular JSON file at ${filePath}`,
      };
    }
    mode = targetStat.mode & 0o777;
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
    return { exists: true, ok: true, data: parsed, writeTarget, mode };
  } catch (err) {
    return {
      exists: true,
      ok: false,
      message: `Failed to parse JSON at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function writeFileAtomically(
  targetPath: string,
  content: string,
  mode = DEFAULT_HOST_FILE_MODE
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    fs.chmodSync(tmpPath, mode);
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
  strategy?: string;
  dryRun: boolean;
  force: boolean;
}): { result: SetupConfigResult; config?: MarshaiConfig } {
  const { configPath, executor, strategy, dryRun, force } = options;

  if (strategy !== undefined) {
    try {
      assertValidStrategyName(strategy);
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
    const targetStrategy = strategy ?? defaults.strategy ?? DEFAULT_STRATEGY_NAME;
    if (dryRun) {
      defaults.defaultExecutor = targetDefault;
      defaults.strategy = targetStrategy;
      return {
        result: {
          path: configPath,
          status: "would_create",
          defaultExecutor: targetDefault,
          strategy: targetStrategy,
        },
        config: defaults,
      };
    }
    try {
      const initRes = initConfig(force, configPath, executor, strategy);
      return {
        result: {
          path: initRes.configPath,
          status: "created",
          defaultExecutor: initRes.config.defaultExecutor,
          strategy: resolveActiveStrategy(initRes.config),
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
      const nextStrategy = strategy ?? defaults.strategy ?? DEFAULT_STRATEGY_NAME;
      defaults.defaultExecutor = nextDefault;
      defaults.strategy = nextStrategy;
      return {
        result: {
          path: configPath,
          status: "would_update",
          defaultExecutor: nextDefault,
          strategy: nextStrategy,
        },
        config: defaults,
      };
    }
    const executorChanged = Boolean(executor && executor !== existing!.defaultExecutor);
    const strategyChanged = strategy !== undefined && strategy !== existing!.strategy;
    const unchanged = !executorChanged && !strategyChanged;
    const nextDefault = executor || existing!.defaultExecutor;
    const nextStrategy = strategy ?? resolveActiveStrategy(existing!);
    return {
      result: {
        path: configPath,
        status: unchanged ? "unchanged" : "would_update",
        defaultExecutor: nextDefault,
        strategy: nextStrategy,
      },
      config: {
        ...existing!,
        defaultExecutor: nextDefault,
        ...(strategy !== undefined ? { strategy } : {}),
      },
    };
  }

  // Avoid rewriting an existing valid config when requested settings already match.
  const executorChanged = Boolean(executor && existing && executor !== existing.defaultExecutor);
  const strategyChanged = Boolean(strategy !== undefined && existing && strategy !== existing.strategy);
  if (!force && existing && !executorChanged && !strategyChanged) {
    return {
      result: {
        path: configPath,
        status: "unchanged",
        defaultExecutor: existing.defaultExecutor,
        strategy: resolveActiveStrategy(existing),
      },
      config: existing,
    };
  }

  try {
    const initRes = initConfig(force, configPath, executor, strategy);
    return {
      result: {
        path: initRes.configPath,
        status: "updated",
        defaultExecutor: initRes.config.defaultExecutor,
        strategy: resolveActiveStrategy(initRes.config),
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

function stringRecordsEqual(
  actual: unknown,
  expected: Record<string, string> | undefined
): boolean {
  if (expected === undefined) {
    return actual === undefined;
  }
  if (!isPlainObject(actual)) {
    return false;
  }
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  return (
    actualKeys.length === expectedKeys.length &&
    expectedKeys.every((key) => actual[key] === expected[key])
  );
}

function matchesExpectedOpenCodeServer(
  entry: unknown,
  nodePath: string,
  entrypoint: string,
  expectedMarshaiHome?: string
): boolean {
  if (!isPlainObject(entry)) {
    return false;
  }
  if (entry.type !== "local") {
    return false;
  }
  if (!arraysEqual(entry.command, [nodePath, entrypoint])) {
    return false;
  }
  if (entry.enabled === false) {
    return false;
  }
  if (entry.url !== undefined) {
    return false;
  }
  return matchesExpectedLaunchEnv(entry.environment, expectedMarshaiHome, "opencode");
}

function configureOpenCodeHost(params: {
  detected: boolean;
  explicitlyRequested: boolean;
  configFilePath: string;
  nodePath: string;
  entrypoint: string;
  explicitMarshaiHome?: string;
  dryRun: boolean;
}): HostSetupResult {
  const {
    detected,
    explicitlyRequested,
    configFilePath,
    nodePath,
    entrypoint,
    explicitMarshaiHome,
    dryRun,
  } = params;

  if (!detected && !explicitlyRequested) {
    return {
      host: "opencode",
      detected: false,
      status: "not_detected",
      target: configFilePath,
    };
  }

  const readRes = readOptionalJsonObject(configFilePath);
  if (readRes.exists && !readRes.ok) {
    return {
      host: "opencode",
      detected,
      status: "error",
      target: configFilePath,
      message: readRes.message,
    };
  }

  const root: Record<string, unknown> = readRes.exists ? { ...readRes.data } : {};
  const rawMcp = root.mcp;
  if (rawMcp !== undefined && !isPlainObject(rawMcp)) {
    return {
      host: "opencode",
      detected,
      status: "error",
      target: configFilePath,
      message: `Expected "mcp" to be a JSON object in ${configFilePath}`,
    };
  }

  const mcpEntries: Record<string, unknown> = isPlainObject(rawMcp)
    ? { ...rawMcp }
    : {};
  const existingMarshai = mcpEntries.marshai;
  const hadMarshai =
    Object.prototype.hasOwnProperty.call(mcpEntries, "marshai") &&
    existingMarshai !== undefined;

  if (
    hadMarshai &&
    matchesExpectedOpenCodeServer(
      existingMarshai,
      nodePath,
      entrypoint,
      explicitMarshaiHome
    )
  ) {
    return {
      host: "opencode",
      detected,
      status: "unchanged",
      target: configFilePath,
      restartRequired: false,
    };
  }

  const mergedEnv = mergeLaunchEnv(
    isPlainObject(existingMarshai) ? existingMarshai.environment : undefined,
    explicitMarshaiHome,
    "opencode"
  );
  let freshMarshai: Record<string, unknown>;
  try {
    const standalone = formatStandaloneMcpConfig(
      "marshai",
      {
        command: nodePath,
        args: [entrypoint],
        ...(mergedEnv ? { env: mergedEnv } : {}),
      },
      "opencode"
    );
    const compiled = JSON.parse(standalone.content) as { mcp?: Record<string, unknown> };
    const candidate = compiled.mcp?.marshai;
    if (
      !isPlainObject(candidate) ||
      candidate.enabled !== true ||
      !matchesExpectedOpenCodeServer(candidate, nodePath, entrypoint, explicitMarshaiHome) ||
      !stringRecordsEqual(candidate.environment, mergedEnv)
    ) {
      throw new Error("Endogent OpenCode config compiler returned an unexpected server entry.");
    }
    freshMarshai = candidate;
  } catch (err) {
    return {
      host: "opencode",
      detected,
      status: "error",
      target: configFilePath,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (dryRun) {
    return {
      host: "opencode",
      detected,
      status: hadMarshai ? "would_update" : "would_create",
      target: configFilePath,
      restartRequired: true,
    };
  }

  const nextMarshai: Record<string, unknown> = isPlainObject(existingMarshai)
    ? { ...existingMarshai }
    : {};
  delete nextMarshai.url;
  delete nextMarshai.headers;
  delete nextMarshai.oauth;
  Object.assign(nextMarshai, freshMarshai);

  if (!root.$schema) {
    root.$schema = "https://opencode.ai/config.json";
  }
  mcpEntries.marshai = nextMarshai;
  root.mcp = mcpEntries;

  const writeTarget = readRes.exists ? readRes.writeTarget : configFilePath;
  const writeMode = readRes.exists ? readRes.mode : DEFAULT_HOST_FILE_MODE;
  try {
    writeFileAtomically(
      writeTarget,
      `${JSON.stringify(root, null, 2)}\n`,
      writeMode
    );
  } catch (err) {
    return {
      host: "opencode",
      detected,
      status: "error",
      target: configFilePath,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  return {
    host: "opencode",
    detected,
    status: hadMarshai ? "updated" : "created",
    target: configFilePath,
    restartRequired: true,
  };
}

function configureJsonMcpHost(params: {
  host: "antigravity" | "cursor";
  detected: boolean;
  explicitlyRequested: boolean;
  configFilePath: string;
  nodePath: string;
  entrypoint: string;
  explicitMarshaiHome?: string;
  dryRun: boolean;
}): HostSetupResult {
  const {
    host,
    detected,
    explicitlyRequested,
    configFilePath,
    nodePath,
    entrypoint,
    explicitMarshaiHome,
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

  if (
    hadMarshai &&
    matchesExpectedStdioServer(
      existingMarshai,
      nodePath,
      entrypoint,
      explicitMarshaiHome,
      host
    )
  ) {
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

  const nextMarshai: Record<string, unknown> = isPlainObject(existingMarshai)
    ? { ...existingMarshai }
    : {};
  delete nextMarshai.url;
  delete nextMarshai.serverUrl;
  delete nextMarshai.disabled;
  if (nextMarshai.type !== undefined && nextMarshai.type !== "stdio") {
    delete nextMarshai.type;
  }
  nextMarshai.command = nodePath;
  nextMarshai.args = [entrypoint];
  const mergedEnv = mergeLaunchEnv(
    isPlainObject(existingMarshai) ? existingMarshai.env : undefined,
    explicitMarshaiHome,
    host
  );
  if (mergedEnv) {
    nextMarshai.env = mergedEnv;
  }

  servers.marshai = nextMarshai;
  root.mcpServers = servers;

  const writeTarget = readRes.exists ? readRes.writeTarget : configFilePath;
  const writeMode = readRes.exists ? readRes.mode : DEFAULT_HOST_FILE_MODE;
  try {
    writeFileAtomically(
      writeTarget,
      `${JSON.stringify(root, null, 2)}\n`,
      writeMode
    );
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

interface CodexSetupParams {
  codexBin: string | null;
  nodePath: string;
  entrypoint: string;
  explicitMarshaiHome?: string;
  dryRun: boolean;
  env: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  plugin?: { packageRoot: string; marshaiHome: string };
}

async function configureCodexPlugin(
  params: CodexSetupParams,
  codexBin: string,
  plugin: NonNullable<CodexSetupParams["plugin"]>,
  hadExisting: boolean
): Promise<HostSetupResult> {
  const { packageRoot, marshaiHome } = plugin;
  const source = path.join(packageRoot, "plugins", "codex");
  const marketName = "marshai-local";
  const selector = `marshai@${marketName}`;
  const target = path.join(marshaiHome, "codex-marketplace");
  const index = ".agents/plugins/marketplace.json";
  const host = { host: "codex", detected: true, target } as const;
  const run = async (...args: string[]) => {
    const result = await runHostCli(codexBin, ["plugin", ...args, "--json"], params.env, PROBE_TIMEOUT_MS, params.spawnFn);
    if (result.timedOut || result.spawnError || result.exitCode !== 0) {
      throw new Error(summarizeCliError(`codex plugin ${args.join(" ")}`, result));
    }
    return JSON.parse(result.stdout) as unknown;
  };
  let staging: string | undefined;
  let backup: string | undefined;
  let swapped = false;
  let addedMarket = false;
  try {
    const unsafe = assertNoSymlinkAncestors(marshaiHome, ["codex-marketplace", ...index.split("/")])
      ?? assertNoSymlinkAncestors(packageRoot, ["plugins", "codex", ".codex-plugin", "plugin.json"]);
    if (unsafe) throw new Error(unsafe);
    const exists = fs.existsSync(target);
    if (exists) {
      const marker = readOptionalJsonObject(path.join(target, index));
      if (!marker.exists || !marker.ok || marker.data.name !== marketName) {
        throw new Error(`Refusing to replace an unrelated directory at ${target}`);
      }
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(source, ".codex-plugin", "plugin.json"), "utf8"));
    if (manifest.name !== "marshai") throw new Error("Invalid bundled Codex plugin manifest");
    const { files } = compilePluginBundle({
      name: manifest.name, version: manifest.version, description: manifest.description,
      mcpServers: { marshai: {
        command: params.nodePath,
        args: [params.entrypoint],
        env: mergeLaunchEnv({}, params.explicitMarshaiHome, "codex"),
      } },
    }, "codex", {
      marketplace: { name: marketName, displayName: "MarshAI", sourcePath: "./plugins/marshai", category: "Developer Tools" },
    });
    if (params.dryRun) {
      return { ...host, status: exists ? "would_update" : "would_create", restartRequired: true };
    }

    // Codex owns its cache and config. Keep the marketplace source at a stable path for upgrades.
    fs.mkdirSync(marshaiHome, { recursive: true });
    staging = fs.mkdtempSync(path.join(marshaiHome, ".codex-stage-"));
    const stagedPlugin = path.join(staging, "plugins", "marshai");
    fs.cpSync(source, stagedPlugin, {
      recursive: true,
      filter(file) {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() && !stat.isDirectory()) throw new Error(`Refusing non-regular plugin asset at ${file}`);
        return true;
      },
    });
    writeFileAtomically(path.join(staging, index), files[index]!);
    writeFileAtomically(path.join(stagedPlugin, ".mcp.json"), files[".mcp.json"]!);
    writeFileAtomically(path.join(stagedPlugin, "runtime.json"), JSON.stringify({ packageRoot, marshaiHome }));
    const hooksPath = path.join(stagedPlugin, "hooks.json");
    const hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"), (key, value) =>
      key === "command" && typeof value === "string" && value.startsWith("node ")
        ? quoteHookExecutable(params.nodePath) + value.slice("node".length)
        : value
    );
    writeFileAtomically(hooksPath, JSON.stringify(hooks, null, 2) + "\n");
    if (exists) {
      fs.renameSync(target, staging + ".previous");
      backup = staging + ".previous";
    }
    fs.renameSync(staging, target);
    swapped = true;
    const market = await run("marketplace", "add", target);
    if (!isPlainObject(market) || market.marketplaceName !== marketName) {
      throw new Error("Unexpected Codex marketplace registration");
    }
    addedMarket = market.alreadyAdded === false;
    const installed = await run("add", selector);
    if (!isPlainObject(installed) || installed.pluginId !== selector) {
      throw new Error("Unexpected Codex plugin installation result");
    }
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (addedMarket) {
      try {
        await run("marketplace", "remove", marketName);
      } catch (removal) {
        message += ` Could not unregister ${marketName}: ${String(removal)}`;
      }
    }
    try {
      if (swapped) fs.rmSync(target, { recursive: true, force: true });
      if (backup) fs.renameSync(backup, target);
      if (staging && !swapped) fs.rmSync(staging, { recursive: true, force: true });
    } catch (rollback) {
      message += ` Rollback failed: ${rollback instanceof Error ? rollback.message : String(rollback)}`;
    }
    return { ...host, status: "error", message };
  }

  // 'mcp get' merges standalone and plugin servers, so it cannot authorize deleting a user entry.
  let message = `Installed ${selector}. Restart Codex to load the plugin.`;
  if (hadExisting) message += " A standalone marshai MCP entry, if present, takes precedence.";
  if (backup) {
    try {
      fs.rmSync(backup, { recursive: true, force: true });
    } catch {
      message += ` Could not remove the previous marketplace backup at ${backup}.`;
    }
  }
  return { ...host, status: backup ? "updated" : "created", restartRequired: true, message };
}

async function configureCodexHost(params: CodexSetupParams): Promise<HostSetupResult> {
  const {
    codexBin,
    nodePath,
    entrypoint,
    explicitMarshaiHome,
    dryRun,
    env,
    spawnFn,
  } = params;
  if (!codexBin) {
    return {
      host: "codex",
      detected: false,
      status: "not_detected",
    };
  }

  const probe = await runHostCli(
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
  let existingEnv: unknown;
  if (probe.exitCode === 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(probe.stdout);
    } catch {
      return {
        host: "codex",
        detected: true,
        status: "error",
        target: "codex mcp",
        message: "Failed to parse JSON output from codex mcp get marshai --json",
      };
    }
    hadExisting = true;
    if (
      !params.plugin && matchesCodexMcpEntry(parsed, nodePath, entrypoint, explicitMarshaiHome)
    ) {
      return {
        host: "codex",
        detected: true,
        status: "unchanged",
        target: "codex mcp",
      };
    }
    if (isPlainObject(parsed)) {
      existingEnv = isPlainObject(parsed.transport)
        ? parsed.transport.env
        : parsed.env;
    }
  } else if (!isCodexMcpNotFound(probe)) {
    return {
      host: "codex",
      detected: true,
      status: "error",
      target: "codex mcp",
      message: summarizeCliError("codex mcp get", probe),
    };
  }

  if (params.plugin) return configureCodexPlugin(params, codexBin, params.plugin, hadExisting);
  if (dryRun) {
    return {
      host: "codex",
      detected: true,
      status: hadExisting ? "would_update" : "would_create",
      target: "codex mcp",
    };
  }

  const mergedEnv = mergeLaunchEnv(existingEnv, explicitMarshaiHome, "codex");
  const envFlags = mergedEnv
    ? Object.entries(mergedEnv).flatMap(([k, v]) => ["--env", `${k}=${v}`])
    : [];
  const addRes = await runHostCli(
    codexBin,
    ["mcp", "add", ...envFlags, "marshai", "--", nodePath, entrypoint],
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

function buildClaudeAddArgs(
  nodePath: string,
  entrypoint: string,
  mergedEnv?: Record<string, string>
): string[] {
  const envFlags = mergedEnv
    ? Object.entries(mergedEnv).flatMap(([k, v]) => ["-e", `${k}=${v}`])
    : [];
  return [
    "mcp",
    "add",
    "-s",
    "user",
    "marshai",
    ...envFlags,
    "--",
    nodePath,
    entrypoint,
  ];
}

async function restoreClaudeEntry(params: {
  claudeBin: string;
  previousEntry: unknown;
  readRes: ReturnType<typeof readOptionalJsonObject>;
  env: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
}): Promise<boolean> {
  const { claudeBin, previousEntry, readRes, env, spawnFn } = params;
  if (!isPlainObject(previousEntry)) {
    return false;
  }

  if (
    typeof previousEntry.command === "string" &&
    Array.isArray(previousEntry.args) &&
    previousEntry.args.every((item) => typeof item === "string") &&
    previousEntry.url === undefined &&
    previousEntry.serverUrl === undefined
  ) {
    const prevEnv = mergeLaunchEnv(previousEntry.env);
    const envFlags = prevEnv
      ? Object.entries(prevEnv).flatMap(([k, v]) => ["-e", `${k}=${v}`])
      : [];
    const restoreArgs = [
      "mcp",
      "add",
      "-s",
      "user",
      "marshai",
      ...envFlags,
      "--",
      previousEntry.command,
      ...previousEntry.args,
    ];
    const restoreCli = await runHostCli(
      claudeBin,
      restoreArgs,
      env,
      PROBE_TIMEOUT_MS,
      spawnFn
    );
    if (!restoreCli.timedOut && !restoreCli.spawnError && restoreCli.exitCode === 0) {
      return true;
    }
  } else {
    const addJsonRes = await runHostCli(
      claudeBin,
      ["mcp", "add-json", "-s", "user", "marshai", JSON.stringify(previousEntry)],
      env,
      PROBE_TIMEOUT_MS,
      spawnFn
    );
    if (!addJsonRes.timedOut && !addJsonRes.spawnError && addJsonRes.exitCode === 0) {
      return true;
    }
  }

  if (readRes.exists && readRes.ok) {
    try {
      const current = readOptionalJsonObject(readRes.writeTarget);
      if (current.exists && current.ok) {
        const root = { ...current.data };
        const servers = isPlainObject(root.mcpServers) ? { ...root.mcpServers } : {};
        if (!Object.prototype.hasOwnProperty.call(servers, "marshai")) {
          servers.marshai = previousEntry;
          root.mcpServers = servers;
          writeFileAtomically(
            current.writeTarget,
            `${JSON.stringify(root, null, 2)}\n`,
            current.mode
          );
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  return false;
}

function resolveClaudePaths(
  homeDir: string,
  env: NodeJS.ProcessEnv
): {
  claudeJsonPath: string;
  claudeSkillsTarget: string;
} {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) {
    const resolved = path.resolve(configDir);
    return {
      claudeJsonPath: path.join(resolved, ".claude.json"),
      claudeSkillsTarget: path.join(resolved, "skills", "marshai"),
    };
  }
  return {
    claudeJsonPath: path.join(homeDir, ".claude.json"),
    claudeSkillsTarget: path.join(homeDir, ".claude", "skills", "marshai"),
  };
}

async function configureClaudeHost(params: {
  claudeBin: string | null;
  claudeJsonPath: string;
  nodePath: string;
  entrypoint: string;
  explicitMarshaiHome?: string;
  dryRun: boolean;
  env: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
}): Promise<HostSetupResult> {
  const {
    claudeBin,
    claudeJsonPath,
    nodePath,
    entrypoint,
    explicitMarshaiHome,
    dryRun,
    env,
    spawnFn,
  } = params;
  if (!claudeBin) {
    return {
      host: "claude",
      detected: false,
      status: "not_detected",
      target: claudeJsonPath,
    };
  }

  const readRes = readOptionalJsonObject(claudeJsonPath);
  if (readRes.exists && !readRes.ok) {
    return {
      host: "claude",
      detected: true,
      status: "error",
      target: claudeJsonPath,
      message: readRes.message,
    };
  }

  let hadExisting = false;
  let existingEntry: unknown;
  if (readRes.exists && readRes.ok) {
    if (
      readRes.data.mcpServers !== undefined &&
      !isPlainObject(readRes.data.mcpServers)
    ) {
      return {
        host: "claude",
        detected: true,
        status: "error",
        target: claudeJsonPath,
        message: `Expected "mcpServers" to be a JSON object in ${claudeJsonPath}`,
      };
    }
    const servers = readRes.data.mcpServers;
    if (isPlainObject(servers) && Object.prototype.hasOwnProperty.call(servers, "marshai")) {
      const existing = servers.marshai;
      if (existing !== undefined) {
        hadExisting = true;
        existingEntry = existing;
        if (
          matchesExpectedStdioServer(
            existing,
            nodePath,
            entrypoint,
            explicitMarshaiHome,
            "claude"
          )
        ) {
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

  let activeReadRes = readRes;
  let removedExisting = false;
  if (hadExisting) {
    const rmRes = await runHostCli(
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
    if (!rmRes.timedOut && !rmRes.spawnError && rmRes.exitCode === 0) {
      removedExisting = true;
    }
  }

  const mergedEnv = mergeLaunchEnv(
    isPlainObject(existingEntry) ? existingEntry.env : undefined,
    explicitMarshaiHome,
    "claude"
  );
  const addArgs = buildClaudeAddArgs(nodePath, entrypoint, mergedEnv);

  let addRes = await runHostCli(
    claudeBin,
    addArgs,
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
    const reread = readOptionalJsonObject(claudeJsonPath);
    if (reread.exists && !reread.ok) {
      return {
        host: "claude",
        detected: true,
        status: "error",
        target: claudeJsonPath,
        message: reread.message,
      };
    }
    const captured =
      reread.exists &&
      reread.ok &&
      isPlainObject(reread.data.mcpServers) &&
      Object.prototype.hasOwnProperty.call(reread.data.mcpServers, "marshai")
        ? reread.data.mcpServers.marshai
        : undefined;
    if (captured === undefined) {
      return {
        host: "claude",
        detected: true,
        status: "error",
        target: claudeJsonPath,
        message: `Claude MCP server "marshai" already exists outside inspected user config (${claudeJsonPath}); inspect or remove it manually via 'claude mcp remove marshai' before re-running setup.`,
      };
    }
    if (
      matchesExpectedStdioServer(
        captured,
        nodePath,
        entrypoint,
        explicitMarshaiHome,
        "claude"
      )
    ) {
      return {
        host: "claude",
        detected: true,
        status: "unchanged",
        target: claudeJsonPath,
      };
    }
    hadExisting = true;
    existingEntry = captured;
    activeReadRes = reread;
    const retryMergedEnv = mergeLaunchEnv(
      isPlainObject(captured) ? captured.env : undefined,
      explicitMarshaiHome,
      "claude"
    );
    const retryAddArgs = buildClaudeAddArgs(nodePath, entrypoint, retryMergedEnv);
    const rmRes = await runHostCli(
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
    removedExisting = true;
    addRes = await runHostCli(
      claudeBin,
      retryAddArgs,
      env,
      PROBE_TIMEOUT_MS,
      spawnFn
    );
  }

  if (addRes.timedOut || addRes.spawnError || addRes.exitCode !== 0) {
    let message = summarizeCliError("claude mcp add", addRes);
    if (removedExisting && existingEntry !== undefined) {
      const restored = await restoreClaudeEntry({
        claudeBin,
        previousEntry: existingEntry,
        readRes: activeReadRes,
        env,
        spawnFn,
      });
      message += restored
        ? " (restored previous registration)"
        : " (warning: previous registration could not be restored)";
    }
    return {
      host: "claude",
      detected: true,
      status: "error",
      target: claudeJsonPath,
      message,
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
  canonicalPackageRoot: string;
  target: string;
  dryRun: boolean;
  force: boolean;
}): SkillLinkResult {
  const {
    source,
    canonicalSource,
    canonicalPackageRoot,
    target,
    dryRun,
    force,
  } = params;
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

  try {
    const canonicalTarget = fs.realpathSync.native(target);
    if (
      isSameOrParentPath(canonicalTarget, canonicalSource) ||
      isSameOrParentPath(canonicalTarget, canonicalPackageRoot)
    ) {
      return {
        target,
        source,
        status: "conflict",
        message: `Refusing to replace ${target} because it contains the running MarshAI installation (${canonicalPackageRoot})`,
      };
    }
  } catch (err) {
    return {
      target,
      source,
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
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
  claudeSkillsTarget?: string;
  dryRun: boolean;
  force: boolean;
}): SkillLinkResult[] {
  const { homeDir, packageRoot, claudeSkillsTarget, dryRun, force } = params;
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
  const canonicalPackageRoot = fs.realpathSync.native(packageRoot);
  const targets = [agentsTarget];
  if (claudeSkillsTarget && claudeSkillsTarget !== agentsTarget) {
    targets.push(claudeSkillsTarget);
  }

  return targets.map((target) =>
    linkSingleSkillTarget({
      source,
      canonicalSource,
      canonicalPackageRoot,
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
function assertNoSymlinkAncestors(
  rootDir: string,
  segments: readonly string[]
): string | null {
  let cursor = path.resolve(rootDir);
  const rootStat = fs.lstatSync(cursor, { throwIfNoEntry: false });
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    return `Refusing symlink or non-directory at ${cursor}`;
  }
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      return null;
    }
    if (stat.isSymbolicLink()) {
      return `Refusing symlink at ${cursor}`;
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      return `Expected directory at ${cursor}`;
    }
  }
  return null;
}

function inspectStandaloneAntigravityEntry(
  homeDir: string,
  mcpConfigPath: string
): { hasDuplicate: boolean; existingMode?: number; error?: string } {
  const ancestorErr = assertNoSymlinkAncestors(homeDir, [
    ".gemini",
    "config",
    "mcp_config.json",
  ]);
  if (ancestorErr) {
    return { hasDuplicate: false, error: ancestorErr };
  }
  const stat = fs.lstatSync(mcpConfigPath, { throwIfNoEntry: false });
  if (!stat) {
    return { hasDuplicate: false };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { hasDuplicate: false, error: `Refusing non-regular file at ${mcpConfigPath}` };
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
      return { hasDuplicate: false };
    }
    return {
      hasDuplicate: "marshai" in parsed.mcpServers,
      existingMode: stat.mode & 0o777,
    };
  } catch (err) {
    return {
      hasDuplicate: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function removeStandaloneAntigravityEntry(
  mcpConfigPath: string,
  existingMode: number | undefined
): { removed: boolean; error?: string } {
  const stat = fs.lstatSync(mcpConfigPath, { throwIfNoEntry: false });
  if (!stat) {
    return { removed: false };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { removed: false, error: `Refusing non-regular file at ${mcpConfigPath}` };
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
      return { removed: false };
    }
    if (!("marshai" in parsed.mcpServers)) {
      return { removed: false };
    }
    const nextServers = { ...parsed.mcpServers };
    delete nextServers.marshai;
    const nextRoot = { ...parsed, mcpServers: nextServers };
    writeFileAtomically(
      mcpConfigPath,
      `${JSON.stringify(nextRoot, null, 2)}\n`,
      existingMode ?? (stat.mode & 0o777)
    );
    return { removed: true };
  } catch (err) {
    return {
      removed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function configureAntigravityPluginHost(params: {
  detected: boolean;
  explicitlyRequested: boolean;
  homeDir: string;
  packageRoot: string;
  nodePath: string;
  entrypoint: string;
  explicitMarshaiHome?: string;
  dryRun: boolean;
}): HostSetupResult {
  const pluginsParent = path.join(params.homeDir, ".gemini", "config", "plugins");
  const pluginDir = path.join(pluginsParent, "marshai");
  const standaloneMcpPath = path.join(params.homeDir, ".gemini", "config", "mcp_config.json");
  const sourcePluginDir = path.join(params.packageRoot, "plugins", "antigravity");

  if (!params.detected && !params.explicitlyRequested) {
    return {
      host: "antigravity",
      detected: false,
      status: "not_detected",
      target: pluginDir,
    };
  }

  const pluginAncestorErr = assertNoSymlinkAncestors(params.homeDir, [
    ".gemini",
    "config",
    "plugins",
    "marshai",
  ]);
  if (pluginAncestorErr) {
    return {
      host: "antigravity",
      detected: params.detected,
      status: "error",
      target: pluginDir,
      message: pluginAncestorErr,
    };
  }

  const existingPluginStat = fs.lstatSync(pluginDir, { throwIfNoEntry: false });
  if (existingPluginStat && !existingPluginStat.isDirectory()) {
    return {
      host: "antigravity",
      detected: params.detected,
      status: "error",
      target: pluginDir,
      message: `Refusing non-directory at ${pluginDir}`,
    };
  }
  const existed = Boolean(existingPluginStat);

  if (!fs.existsSync(path.join(sourcePluginDir, "plugin.json"))) {
    return {
      host: "antigravity",
      detected: params.detected,
      status: "error",
      target: pluginDir,
      message: `Bundled Antigravity plugin shell missing at ${sourcePluginDir}`,
    };
  }

  // Validate standalone mcp_config.json read-only BEFORE mutating anything.
  const standaloneCheck = inspectStandaloneAntigravityEntry(params.homeDir, standaloneMcpPath);
  if (standaloneCheck.error) {
    return {
      host: "antigravity",
      detected: params.detected,
      status: "error",
      target: pluginDir,
      message: standaloneCheck.error,
    };
  }

  if (params.dryRun) {
    const dedupNote = standaloneCheck.hasDuplicate
      ? " (would remove duplicate standalone marshai entry from mcp_config.json)"
      : "";
    return {
      host: "antigravity",
      detected: params.detected,
      status: existed ? "would_update" : "would_create",
      target: pluginDir,
      restartRequired: true,
      message: `Antigravity plugin bundle${dedupNote}`,
    };
  }

  const nonce = `${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const stagingDir = path.join(pluginsParent, `.marshai.staging.${nonce}`);
  const backupDir = path.join(pluginsParent, `.marshai.backup.${nonce}`);
  let movedExistingToBackup = false;

  try {
    fs.mkdirSync(pluginsParent, { recursive: true });
    fs.cpSync(sourcePluginDir, stagingDir, { recursive: true, dereference: false });

    const pluginMcpEnv: Record<string, string> = {
      MARSHAI_HOST: "antigravity",
      MARSHAI_ANTIGRAVITY_SIDECAR: "1",
      ...(params.explicitMarshaiHome ? { MARSHAI_HOME: params.explicitMarshaiHome } : {}),
    };
    const pluginMcp = {
      mcpServers: {
        core: {
          command: params.nodePath,
          args: [params.entrypoint],
          env: pluginMcpEnv,
        },
      },
    };
    writeFileAtomically(
      path.join(stagingDir, "mcp_config.json"),
      `${JSON.stringify(pluginMcp, null, 2)}\n`,
      DEFAULT_HOST_FILE_MODE
    );

    const runtimeMeta = {
      packageRoot: params.packageRoot,
      entrypoint: params.entrypoint,
      nodePath: params.nodePath,
      ...(params.explicitMarshaiHome ? { marshaiHome: params.explicitMarshaiHome } : {}),
    };
    writeFileAtomically(
      path.join(stagingDir, "runtime.json"),
      `${JSON.stringify(runtimeMeta, null, 2)}\n`,
      DEFAULT_HOST_FILE_MODE
    );

    // Pin absolute nodePath in installed hooks.json so GUI hosts (nvm/fnm) invoke the verified runtime.
    const stagedHooksPath = path.join(stagingDir, "hooks.json");
    if (fs.existsSync(stagedHooksPath)) {
      const hooksObj = JSON.parse(fs.readFileSync(stagedHooksPath, "utf8")) as Record<string, unknown>;
      const digest = isPlainObject(hooksObj["marshai-digest"]) ? hooksObj["marshai-digest"] : null;
      const preInv = digest && Array.isArray(digest.PreInvocation) ? digest.PreInvocation : null;
      const firstHook = preInv && isPlainObject(preInv[0]) ? preInv[0] : null;
      if (firstHook && typeof firstHook.command === "string") {
        firstHook.command = `${quoteHookExecutable(params.nodePath)} ./hooks/pre-invocation.mjs`;
        writeFileAtomically(
          stagedHooksPath,
          `${JSON.stringify(hooksObj, null, 2)}\n`,
          DEFAULT_HOST_FILE_MODE
        );
      }
    }

    // Atomic swap: move existing pluginDir to backup, move stagingDir into place, then delete backup.
    if (existed) {
      fs.renameSync(pluginDir, backupDir);
      movedExistingToBackup = true;
    }
    fs.renameSync(stagingDir, pluginDir);
    if (movedExistingToBackup) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }

    // Only AFTER plugin install succeeds, remove duplicate standalone marshai entry from mcp_config.json.
    let dedupNote = "";
    if (standaloneCheck.hasDuplicate) {
      const removed = removeStandaloneAntigravityEntry(
        standaloneMcpPath,
        standaloneCheck.existingMode
      );
      if (removed.removed) {
        dedupNote = " Removed duplicate standalone marshai entry from mcp_config.json.";
      } else if (removed.error) {
        dedupNote = ` Warning: could not remove duplicate standalone entry (${removed.error}).`;
      }
    }

    return {
      host: "antigravity",
      detected: params.detected,
      status: existed ? "updated" : "created",
      target: pluginDir,
      restartRequired: true,
      message: `Installed Antigravity MarshAI plugin (Sidecar + PreInvocation hook + MCP).${dedupNote}`,
    };
  } catch (err) {
    // Roll back cleanly so an existing working plugin is never lost.
    if (movedExistingToBackup && !fs.existsSync(pluginDir) && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, pluginDir);
      } catch {
        // Best-effort rollback.
      }
    }
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Ignore staging cleanup error.
    }
    return {
      host: "antigravity",
      detected: params.detected,
      status: "error",
      target: pluginDir,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runSetup(
  options: RunSetupOptions = {}
): Promise<SetupReport> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const rawMarshaiHome = env.MARSHAI_HOME?.trim();
  const explicitMarshaiHome = rawMarshaiHome
    ? path.resolve(rawMarshaiHome)
    : undefined;
  const marshaiHome =
    explicitMarshaiHome || path.join(homeDir, ".config", "marshai");
  const configPath =
    options.configPath ?? path.join(marshaiHome, "config.json");

  const resolvedEntry = resolveDefaultEntrypoint(
    options.entrypoint,
    options.packageRoot
  );
  const entrypoint = resolvedEntry.entrypoint;
  const packageRoot = resolvedEntry.packageRoot;
  const nodePath = options.nodePath ?? process.execPath;
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const commandLookup = options.commandLookup ?? findExecutableInPath;
  const explicitlyRequested = Boolean(options.hosts && options.hosts.length > 0);
  const requestedHosts: SupportedHost[] = explicitlyRequested
    ? Array.from(new Set(options.hosts))
    : [...SUPPORTED_HOSTS];

  if (
    !options.entrypoint &&
    (!options.skipMcp || !options.skipSkill) &&
    (isEphemeralPackagePath(packageRoot) || isEphemeralPackagePath(entrypoint))
  ) {
    return {
      ok: false,
      dryRun,
      entrypoint,
      nodePath,
      error: `Refusing to register ephemeral npx/dlx cache path (${packageRoot}) into host MCP configs or skill symlinks. Install persistently first ("npm install -g marshai && marshai setup") or build from a local clone.`,
      config: { path: configPath, status: "skipped" },
      hosts: [],
      skills: [],
    };
  }

  if (!options.skipMcp && !options.entrypoint && !resolvedEntry.builtExists) {
    return {
      ok: false,
      dryRun,
      entrypoint,
      nodePath,
      error: `Built entrypoint not found at ${entrypoint}. Run "pnpm build" before registering MCP hosts.`,
      config: { path: configPath, status: "skipped" },
      hosts: [],
      skills: [],
    };
  }

  const cfgPhase = setupConfig({
    configPath,
    executor: options.executor,
    strategy: options.strategy,
    dryRun,
    force,
  });

  const claudeBin = commandLookup("claude", env);
  const { claudeJsonPath, claudeSkillsTarget } = resolveClaudePaths(
    homeDir,
    env
  );
  const hosts: HostSetupResult[] = [];

  if (!options.skipMcp) {
    for (const host of requestedHosts) {
      if (host === "antigravity") {
        const detected =
          commandLookup("agy", env) !== null ||
          fs.existsSync(path.join(homeDir, ".gemini", "antigravity")) ||
          fs.existsSync(
            path.join(homeDir, ".gemini", "config", "mcp_config.json")
          );
        const agyResult = options.plugin
          ? configureAntigravityPluginHost({
              detected,
              explicitlyRequested,
              homeDir,
              packageRoot,
              nodePath,
              entrypoint,
              explicitMarshaiHome,
              dryRun,
            })
          : configureJsonMcpHost({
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
              explicitMarshaiHome,
              dryRun,
            });
        const allowLiveLsRefresh =
          !dryRun &&
          !options.plugin &&
          (agyResult.status === "created" || agyResult.status === "updated") &&
          isAntigravityLsAvailable(env) &&
          (options.fetchFn !== undefined || path.resolve(homeDir) === path.resolve(os.homedir()));
        if (allowLiveLsRefresh) {
          const refresh = await refreshAntigravityMcpServers({
            env,
            fetchFn: options.fetchFn,
          });
          if (refresh.refreshed) {
            agyResult.restartRequired = false;
            agyResult.message =
              "Refreshed Antigravity MCP servers live via RefreshMcpServers.";
          }
        }
        hosts.push(agyResult);
      } else if (host === "cursor") {
        const agentBin = commandLookup("agent", env);
        const detected =
          commandLookup("cursor", env) !== null ||
          commandLookup("cursor-agent", env) !== null ||
          commandLookup("grok", env) !== null ||
          commandLookup("grok-build", env) !== null ||
          (agentBin !== null && looksLikeCursorOrGrokBuildBinary(agentBin)) ||
          fs.existsSync(path.join(homeDir, ".cursor"));
        hosts.push(
          configureJsonMcpHost({
            host: "cursor",
            detected,
            explicitlyRequested,
            configFilePath: path.join(homeDir, ".cursor", "mcp.json"),
            nodePath,
            entrypoint,
            explicitMarshaiHome,
            dryRun,
          })
        );
      } else if (host === "opencode") {
        const opencodeConfigDir = path.join(homeDir, ".config", "opencode");
        const detected =
          commandLookup("opencode", env) !== null ||
          fs.existsSync(opencodeConfigDir);
        hosts.push(
          configureOpenCodeHost({
            detected,
            explicitlyRequested,
            configFilePath: path.join(opencodeConfigDir, "opencode.json"),
            nodePath,
            entrypoint,
            explicitMarshaiHome,
            dryRun,
          })
        );
      } else if (host === "codex") {
        hosts.push(
          await configureCodexHost({
            codexBin: commandLookup("codex", env),
            plugin: options.plugin ? { packageRoot, marshaiHome } : undefined,
            nodePath,
            entrypoint,
            explicitMarshaiHome,
            dryRun,
            env,
            spawnFn: options.spawnFn,
          })
        );
      } else if (host === "claude") {
        hosts.push(
          await configureClaudeHost({
            claudeBin,
            claudeJsonPath,
            nodePath,
            entrypoint,
            explicitMarshaiHome,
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
        claudeSkillsTarget: includeClaudeSkill ? claudeSkillsTarget : undefined,
        dryRun,
        force,
      });

  let strategyResult: StrategySyncResult | undefined;
  if (
    !options.skipStrategy &&
    cfgPhase.result.status !== "error" &&
    cfgPhase.config
  ) {
    const activeStrategy = options.strategy ?? resolveActiveStrategy(cfgPhase.config);
    strategyResult = syncStrategyFiles({
      strategyName: activeStrategy,
      packageRoot,
      marshaiHome,
      dryRun,
    });
  }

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
  const strategyOk =
    !strategyResult ||
    (strategyResult.definition_status !== "error" &&
      strategyResult.workspace_status !== "error");
  const ok =
    cfgPhase.result.status !== "error" && hostsOk && skillsOk && strategyOk;

  return {
    ok,
    dryRun,
    entrypoint,
    nodePath,
    config: cfgPhase.result,
    hosts,
    skills,
    ...(strategyResult ? { strategy: strategyResult } : {}),
    ...(doctor ? { doctor } : {}),
  };
}
