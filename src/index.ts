#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { prepareIsolatedSignIn, isolationKind } from "./isolation.js";
import { getAdapter } from "./adapters/index.js";
import {
  EffortLevelSchema,
  getConfigPath,
  getMarshaiHome,
  initConfig,
  loadConfig,
  removeRoutingRule,
  resolveActiveStrategy,
  resolveExecutorProfile,
  saveConfig,
  upsertRoutingRule,
} from "./config.js";
import { createDefaultHostRegistry } from "./hosts/adapters.js";
import {
  evaluateAntigravityPreInvocationHook,
  evaluateClaudeHook,
  evaluateCodexHook,
  evaluateCursorHook,
} from "./hosts/hooks.js";
import { TaskRunner } from "./runner.js";
import { MARSHAI_VERSION, inspectServerRuntime } from "./runtime.js";
import { createMarshaiServer } from "./server.js";
import { startDashboardHttpServer } from "./ui/http-server.js";
import { MarshaiDashboardService } from "./ui/service.js";
import { LegionEngine, waitForLegionBoard } from "./legion/engine.js";
import { spawn } from "node:child_process";
import { runSetup, SUPPORTED_HOSTS, type SupportedHost } from "./setup.js";
import { computeTaskStats, formatStatsReport } from "./stats.js";
import {
  getHumanTakeover, listHumanTakeovers, resumeHumanTakeover, startHumanTakeover, type HumanTakeoverRecord,
} from "./takeover.js";
import {
  assertValidStrategyName,
  ensureWorkspaceDir,
  listBundledStrategies,
  listInstalledStrategies,
  resolveStrategyInfo,
  STRATEGY_NONE,
} from "./strategy.js";
import { formatCompactTaskOutcome, waitForTasks } from "./wait.js";
import {
  cleanManagedWorktrees,
  getWorktreesRoot,
  listManagedWorktrees,
  parseDurationMs,
  resolveRepoRoot,
} from "./worktree.js";
import { inspectSetup, isSetupTrusted, updateSetupTrust } from "./worktree-setup.js";
import { previewWorktreeMerge, promoteWorktree } from "./worktree-promote.js";

import type { TaskKind } from "./types.js";

const VERSION = MARSHAI_VERSION;

function getEntrypointPath(): string {
  return path.resolve(fileURLToPath(import.meta.url));
}

function parseFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === flag) {
      return args[i + 1];
    }
    if (arg?.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

function printHelp(): void {
  console.log(`marshai v${VERSION} — Command swappable CLI coding agents through one MCP server

Usage:
  marshai [serve] [--dashboard-only]        Start stdio MCP server (default)
  marshai ui [--port <n>] [--open] [--interactive]  Start local web dashboard (127.0.0.1; read-only by default)
  marshai setup [options]                   Init config, register host MCPs, and link skill
  marshai init [--force] [--executor <p>]   Create ~/.config/marshai/config.json
  marshai doctor [--sign-in <profile>]      Check runtime and executors or sign in to an isolated profile
  marshai wait <task_id...> [--any]         Wait without polling until task(s) finish
  marshai steer <task_id> <instruction>    Redirect a running task in its current checkout
  marshai takeover <task_id> [--reason <text>]  Pause the executor for human edits
  marshai takeover status [task_id]         Inspect one takeover or list active takeovers
  marshai takeover resume <task_id> [instruction]  Hand the checkout back to the executor
  marshai legion wait <legion_id> [opts]    Wait without polling until new legion board posts arrive
  marshai hook <antigravity|codex|claude|cursor>  Evaluate a host lifecycle hook payload from stdin
  marshai config show                       Print active configuration
  marshai config set-default <profile>      Set defaultExecutor profile
  marshai config set-timeout <ms>           Set defaultTimeoutMs (0 = unlimited, or >= 1000)
  marshai config enable <profile>           Enable an executor profile
  marshai config disable <profile>          Disable an executor profile
  marshai policy [show]                     Print active routing policy
  marshai policy set-strategy <text>        Update routing policy strategy
  marshai policy self-delegation <on|off>   Toggle isolated self-delegation
  marshai policy set-rule <id> ...          Add/update a routing rule
  marshai policy remove-rule <id>           Remove a routing rule
  marshai strategy [show]                   Print active strategy and workspace paths
  marshai strategy list                     List installed and bundled strategies
  marshai strategy use <name|none>          Switch active strategy (or disable with none)
  marshai trust [repoPath] [--status | --revoke]  Approve, inspect, or revoke worktree setup
  marshai worktree [list] [--json]          List managed worktrees and cleanup safety status
  marshai worktree preview <task_id>        Check merge safety and obtain a preview hash
  marshai worktree promote <task_id> [opts] Merge or push the reviewed worktree commit
  marshai worktree clean [options]          Safely remove completed/stale managed worktrees
  marshai stats [options]                   Summarize task success rate, duration, tokens, and reviews
  marshai --help | -h                       Show this help
  marshai --version | -v                    Show version
`);
}

function cmdTrust(args: string[]): void {
  const usage = "Usage: marshai trust [repoPath] [--status | --revoke]";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`${usage}
Approve the current .marshai/setup.json and its referenced files for future managed worktrees.
Use --status to inspect without approving or --revoke to remove approval.`);
    return;
  }
  const paths = args.filter(a => !a.startsWith("-"));
  const flags = args.filter(a => a.startsWith("-"));
  if (paths.length > 1 || flags.length > 1 || flags.some(f => !["--status", "--revoke"].includes(f))) {
    throw new Error(usage);
  }
  const repo = resolveRepoRoot(paths[0] ?? process.cwd());
  const home = getMarshaiHome();
  console.log(`Repository: ${JSON.stringify(repo)}`);
  if (flags.includes("--revoke")) {
    updateSetupTrust(home, repo);
    console.log("Approval revoked.");
    return;
  }
  let plan: ReturnType<typeof inspectSetup>;
  try {
    plan = inspectSetup(repo);
  } catch (err) {
    if (!flags.includes("--status")) throw err;
    console.log("Untrusted (invalid or unsafe setup).");
    return;
  }
  if (!plan) {
    if (!flags.includes("--status")) throw new Error("No .marshai/setup.json found.");
    console.log("Untrusted (no .marshai/setup.json).");
    return;
  }
  console.log(`Setup: ${JSON.stringify(plan.config, null, 2)}`);
  console.log(`Referenced files: ${JSON.stringify(plan.referencedFiles)}`);
  console.log(`SHA-256: ${plan.sha256}`);
  if (!flags.includes("--status")) updateSetupTrust(home, repo, plan);
  console.log(isSetupTrusted(home, repo, plan.sha256) ? "Trusted" : "Untrusted");
}

function cmdInit(args: string[]): void {
  const force = args.includes("--force");
  const executor = parseFlagValue(args, "--executor");
  const { configPath, created, config } = initConfig(force, getConfigPath(), executor);
  const entryPath = getEntrypointPath();

  console.log(
    created
      ? `Created MarshAI config at: ${configPath}`
      : `Config already exists at: ${configPath} (pass --force to overwrite)`
  );
  console.log(`Default executor: ${config.defaultExecutor}`);

  const snippet = {
    mcpServers: {
      marshai: {
        command: process.execPath,
        args: [entryPath],
      },
    },
  };

  console.log("\nNext steps:");
  console.log("  1. Inspect available executor CLIs: node " + entryPath + " doctor");
  console.log(
    "  2. Switch default executor anytime: node " +
      entryPath +
      " config set-default <profile>"
  );
  console.log("\nRegister this stdio MCP server in your host (or via host CLI):");
  console.log(JSON.stringify(snippet, null, 2));
}

export async function cmdSetup(
  args: string[],
  overrides?: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    packageRoot?: string;
    entrypoint?: string;
  }
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  marshai setup [options]

Options:
  --host <list>        Target hosts (${SUPPORTED_HOSTS.join(", ")}); comma-separated or repeatable
  --executor <profile> Set defaultExecutor profile during setup
  --strategy <name>    Set active strategy ("edd", custom slug, or "none") and sync bundle
  --dry-run            Preview planned changes without writing files or mutating host configs
  --plugin             Install the native Codex or Antigravity plugin bundle with hooks and MCP
  --json               Output structured JSON report
  --force              Overwrite existing config.json or conflicting non-symlink skill folders
  --skip-mcp           Skip host MCP server registration
  --skip-skill         Skip companion Skill symlink creation
  --skip-strategy      Skip strategy file sync and workspace initialization
  --skip-doctor        Skip post-setup executor CLI health checks`);
    return;
  }

  const parsedHosts: SupportedHost[] = [];
  let hasHostFlag = false;
  let executor: string | undefined;
  let strategy: string | undefined;
  let dryRun = false;
  let plugin = false;
  let json = false;
  let force = false;
  let skipMcp = false;
  let skipSkill = false;
  let skipStrategy = false;
  let skipDoctor = false;

  const parseHostList = (raw: string | undefined): boolean => {
    if (!raw) {
      console.error(
        `Missing --host value. Supported hosts: ${SUPPORTED_HOSTS.join(", ")}`
      );
      return false;
    }
    const items = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length === 0) {
      console.error(
        `Empty --host value. Supported hosts: ${SUPPORTED_HOSTS.join(", ")}`
      );
      return false;
    }
    for (const item of items) {
      if (!(SUPPORTED_HOSTS as readonly string[]).includes(item)) {
        console.error(
          `Unknown host "${item}". Supported hosts: ${SUPPORTED_HOSTS.join(", ")}`
        );
        return false;
      }
      parsedHosts.push(item as SupportedHost);
    }
    return true;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--plugin") {
      plugin = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--skip-mcp") {
      skipMcp = true;
      continue;
    }
    if (arg === "--skip-skill") {
      skipSkill = true;
      continue;
    }
    if (arg === "--skip-strategy") {
      skipStrategy = true;
      continue;
    }
    if (arg === "--skip-doctor") {
      skipDoctor = true;
      continue;
    }
    if (arg === "--host" || arg.startsWith("--host=")) {
      hasHostFlag = true;
      const raw = arg === "--host" ? args[++i] : arg.slice("--host=".length);
      if (!raw || (arg === "--host" && raw.startsWith("-"))) {
        console.error(
          `Missing --host value. Supported hosts: ${SUPPORTED_HOSTS.join(", ")}`
        );
        process.exitCode = 1;
        return;
      }
      if (!parseHostList(raw)) {
        process.exitCode = 1;
        return;
      }
      continue;
    }
    if (arg === "--executor" || arg.startsWith("--executor=")) {
      const raw =
        arg === "--executor" ? args[++i] : arg.slice("--executor=".length);
      if (!raw || (arg === "--executor" && raw.startsWith("-"))) {
        console.error("Missing --executor value.");
        process.exitCode = 1;
        return;
      }
      executor = raw;
      continue;
    }
    if (arg === "--strategy" || arg.startsWith("--strategy=")) {
      const raw =
        arg === "--strategy" ? args[++i] : arg.slice("--strategy=".length);
      if (!raw || (arg === "--strategy" && raw.startsWith("-"))) {
        console.error("Missing --strategy value.");
        process.exitCode = 1;
        return;
      }
      strategy = raw;
      continue;
    }
    console.error(`Unknown setup option: ${arg}`);
    process.exitCode = 1;
    return;
  }

  const report = await runSetup({
    hosts: hasHostFlag ? parsedHosts : undefined,
    executor,
    strategy,
    dryRun,
    plugin,
    force,
    skipMcp,
    skipSkill,
    skipStrategy,
    skipDoctor,
    ...(overrides ?? {}),
  });

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  console.log(
    `MarshAI v${VERSION} setup${report.dryRun ? " (dry-run)" : ""}`
  );
  console.log(`Entrypoint: ${report.entrypoint}`);
  if (report.error) {
    console.error(`Error:      ${report.error}`);
  }
  console.log(
    `Config:     [${report.config.status}] ${report.config.path}${
      report.config.defaultExecutor
        ? ` (default=${report.config.defaultExecutor})`
        : ""
    }${report.config.message ? ` — ${report.config.message}` : ""}`
  );

  if (skipMcp) {
    console.log("\nHosts:      [skipped]");
  } else {
    console.log("\nHosts:");
    for (const h of report.hosts) {
      const details = [h.target, h.message].filter(Boolean).join(" — ");
      console.log(
        `  - ${h.host}: [${h.status}]${details ? ` ${details}` : ""}`
      );
    }
  }

  if (skipSkill) {
    console.log("\nSkills:     [skipped]");
  } else {
    console.log("\nSkills:");
    for (const s of report.skills) {
      console.log(
        `  - [${s.status}] ${s.target} -> ${s.source}${
          s.message ? ` — ${s.message}` : ""
        }`
      );
    }
  }

  if (skipStrategy) {
    console.log("\nStrategy:   [skipped]");
  } else if (report.strategy) {
    console.log(`\nStrategy (${report.strategy.name}):`);
    console.log(
      `  - definition: [${report.strategy.definition_status}] ${report.strategy.definition_path ?? "(none)"}`
    );
    console.log(
      `  - workspace:  [${report.strategy.workspace_status}] ${report.strategy.workspace_path ?? "(none)"}`
    );
    if (report.strategy.message) {
      console.log(`  - note:       ${report.strategy.message}`);
    }
  }

  if (report.doctor) {
    console.log("\nExecutors:");
    for (const entry of report.doctor) {
      const state = entry.enabled ? "enabled" : "disabled";
      const detailParts = [entry.health.version, entry.health.message].filter(
        Boolean
      );
      const detail =
        detailParts.length > 0 ? ` (${detailParts.join(" — ")})` : "";
      console.log(
        `  - ${entry.name}: ${entry.health.status}${detail}, ${state}`
      );
    }
  }

  const restartHosts = report.hosts
    .filter((h) => h.restartRequired)
    .map((h) => h.host);
  if (!report.dryRun && restartHosts.length > 0) {
    console.log(
      `\nRestart or reload MCP in: ${restartHosts.join(", ")} to load MarshAI.`
    );
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}

async function cmdDoctor(args: string[]): Promise<void> {
  const configPath = getConfigPath();
  const configExists = fs.existsSync(configPath);
  const cfg = loadConfig(configPath);

  if (args[0] === "--sign-in") {
    if (args.length !== 2 || !args[1]) throw new Error("Usage: marshai doctor --sign-in <isolated-profile>");
    const { profile } = resolveExecutorProfile(cfg, args[1]);
    const { command, args: loginArgs, cwd, env, finish } = prepareIsolatedSignIn(profile);
    try {
      await new Promise<void>((resolve, reject) => {
        const login = spawn(command, loginArgs, { cwd, env, stdio: "inherit", shell: false });
        login.once("error", reject);
        login.once("close", code => code === 0 ? resolve() : reject(new Error("Isolated sign-in failed.")));
      });
    } finally {
      finish();
    }
    return;
  }

  console.log(`MarshAI v${VERSION}`);
  console.log(`Node:             ${process.version}`);
  console.log(
    `Config:           ${configPath} (${configExists ? "present" : "using built-in defaults; run 'marshai init' to persist"})`
  );
  console.log(`Default executor: ${cfg.defaultExecutor}`);
  console.log("\nExecutors:");

  for (const [name, profile] of Object.entries(cfg.executors)) {
    const adapter = getAdapter(profile.adapter);
    const health = await adapter.healthcheck(profile);
    const state = profile.enabled ? "enabled" : "disabled";
    const supportTag = adapter.supported ? "supported" : "stub(v2)";
    const detailParts = [health.version, health.message, health.quotaSummary].filter(Boolean);
    const healthTag = `${health.status}${
      detailParts.length > 0 ? ` (${detailParts.join(" — ")})` : ""
    }`;
    console.log(
      `  - ${name}: adapter=${profile.adapter} [${supportTag}], ${state}, cmd="${profile.command}", health=${healthTag}`
    );
    if (profile.trustProfile === "isolated-app") {
      const hint = isolationKind(profile) === "custom" ? "Use the provider's isolated sign-in procedure."
        : "Sign in with marshai doctor --sign-in '" + name.replaceAll("'", "'\\''") + "'";
      process.stdout.write(`    isolated-app ${profile.profileDir}  ${hint}\n`);
    }
  }
}

function cmdConfig(args: string[]): void {
  const sub = args[0];
  const configPath = getConfigPath();

  if (!sub || sub === "show") {
    const cfg = loadConfig(configPath);
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }

  if (sub === "set-default") {
    const target = args[1];
    if (!target) {
      console.error("Usage: marshai config set-default <profile>");
      process.exitCode = 1;
      return;
    }
    const cfg = loadConfig(configPath);
    if (!cfg.executors[target]) {
      console.error(
        `Unknown profile "${target}". Available: ${Object.keys(cfg.executors).join(", ")}`
      );
      process.exitCode = 1;
      return;
    }
    if (!cfg.executors[target].enabled) {
      console.error(
        `Profile "${target}" is disabled in config. Enable it before setting as default.`
      );
      process.exitCode = 1;
      return;
    }
    cfg.defaultExecutor = target;
    saveConfig(cfg, configPath);
    console.log(`Default executor updated to "${target}" in ${configPath}`);
    return;
  }

  if (sub === "set-timeout") {
    const raw = args[1];
    if (!raw || !/^\d+$/.test(raw)) {
      console.error("Usage: marshai config set-timeout <ms> (0 for unlimited, or >= 1000)");
      process.exitCode = 1;
      return;
    }
    const ms = Number.parseInt(raw, 10);
    if (ms !== 0 && ms < 1000) {
      console.error("Invalid timeout: expected 0 (unlimited) or an integer >= 1000 milliseconds.");
      process.exitCode = 1;
      return;
    }
    const cfg = loadConfig(configPath);
    cfg.defaultTimeoutMs = ms;
    saveConfig(cfg, configPath);
    console.log(
      ms === 0
        ? `Default timeout set to unlimited (0ms) in ${configPath}`
        : `Default timeout updated to ${ms}ms in ${configPath}`
    );
    return;
  }

  if (sub === "enable" || sub === "disable") {
    const target = args[1];
    if (!target) {
      console.error(`Usage: marshai config ${sub} <profile>`);
      process.exitCode = 1;
      return;
    }
    const cfg = loadConfig(configPath);
    const profile = cfg.executors[target];
    if (!profile) {
      console.error(
        `Unknown profile "${target}". Available: ${Object.keys(cfg.executors).join(", ")}`
      );
      process.exitCode = 1;
      return;
    }
    if (sub === "disable" && cfg.defaultExecutor === target) {
      console.error(
        `Cannot disable "${target}" because it is the defaultExecutor. Run 'marshai config set-default <other>' first.`
      );
      process.exitCode = 1;
      return;
    }
    profile.enabled = sub === "enable";
    saveConfig(cfg, configPath);
    console.log(
      `Profile "${target}" ${profile.enabled ? "enabled" : "disabled"} in ${configPath}`
    );
    return;
  }

  console.error(`Unknown config subcommand: ${sub}`);
  process.exitCode = 1;
}

export function cmdStrategy(
  args: string[],
  overrides?: {
    marshaiHome?: string;
    configPath?: string;
    packageRoot?: string;
  }
): void {
  const sub = args[0];
  const marshaiHome = overrides?.marshaiHome ?? getMarshaiHome();
  const configPath =
    overrides?.configPath ??
    (overrides?.marshaiHome
      ? path.join(marshaiHome, "config.json")
      : getConfigPath());
  const packageRoot =
    overrides?.packageRoot ??
    path.resolve(path.dirname(getEntrypointPath()), "..");

  if (!sub || sub === "show") {
    const cfg = loadConfig(configPath);
    const info = resolveStrategyInfo(resolveActiveStrategy(cfg), marshaiHome);
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  if (sub === "list") {
    const cfg = loadConfig(configPath);
    const active = resolveActiveStrategy(cfg);
    console.log(
      JSON.stringify(
        {
          active,
          installed: listInstalledStrategies(marshaiHome),
          bundled: listBundledStrategies(packageRoot),
        },
        null,
        2
      )
    );
    return;
  }

  if (sub === "use") {
    const target = args[1];
    if (!target) {
      console.error("Usage: marshai strategy use <name|none>");
      process.exitCode = 1;
      return;
    }
    let validated: string;
    try {
      validated = assertValidStrategyName(target);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }
    try {
      if (validated !== STRATEGY_NONE) {
        ensureWorkspaceDir(validated, marshaiHome);
      }
      initConfig(false, configPath, undefined, validated);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }
    const info = resolveStrategyInfo(validated, marshaiHome);
    console.log(
      `Active strategy set to "${validated}" in ${configPath}${
        info.workspace_path ? ` (workspace: ${info.workspace_path})` : ""
      }`
    );
    return;
  }

  console.error(`Unknown strategy subcommand: ${sub}`);
  process.exitCode = 1;
}

const WORKTREE_USAGE_TEXT = `Usage:
  marshai worktree [list] [--json]
  marshai worktree preview <task_id> [--target <branch>] [--json]
  marshai worktree promote <task_id> --mode <merge|pr> --preview-hash <sha256> [--target <branch>]
      [--branch <name>] [--remote <name>] [--strategy ff|merge|squash] [--cleanup] [--yes] [--json]
  marshai worktree clean [<task_id...>] [--all] [--older-than <dur>] [--dry-run] [--force] [--json]

Promotion options:
  --target <branch>     Local target branch (defaults to the current branch)
  --yes                 Confirm promotion of the exact preview (required)
  --strategy <strategy> Use ff (fast-forward only), merge (default), or squash
  --cleanup             Remove the clean worktree after a successful merge
  --branch <name>       Name a detached worktree branch for PR push
  --remote <name>       Push the PR branch to this Git remote (default origin)

Cleanup options:
  --all                 Target all managed worktrees under <MARSHAI_HOME>/worktrees
  --older-than <dur>    Filter targets by age threshold (e.g. 30m, 24h, 7d)
  --dry-run             Preview planned removals without modifying disk
  --force               Override dirty, unmerged and task metadata checks. Leases, Git locks and symlinks still block removal.
  --json                Output structured JSON report`;

function failWorktreeCli(message: string, wantsJson: boolean, showUsage = false): void {
  if (wantsJson) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(message);
    if (showUsage) {
      console.error(WORKTREE_USAGE_TEXT);
    }
  }
  process.exitCode = 1;
}

function formatAgeCompact(ageMs: number): string {
  const sec = Math.floor(ageMs / 1_000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

export async function cmdWorktree(
  args: string[],
  overrides?: { marshaiHome?: string; nowMs?: number }
): Promise<void> {
  const marshaiHome = overrides?.marshaiHome ?? getMarshaiHome();
  const wantsJson = args.includes("--json");
  const first = args[0];

  if (args.includes("--help") || args.includes("-h") || first === "help") {
    console.log(WORKTREE_USAGE_TEXT);
    return;
  }

  const sub = !first || first.startsWith("-") ? "list" : first;
  const subArgs = sub === first ? args.slice(1) : args;

  if (sub === "preview" || sub === "promote") {
    try {
      const { values, positionals } = parseArgs({
        args: subArgs, allowPositionals: true,
        options: {
          target: { type: "string" }, json: { type: "boolean" },
          mode: { type: "string" }, "preview-hash": { type: "string" },
          branch: { type: "string" }, remote: { type: "string" },
          strategy: { type: "string" }, cleanup: { type: "boolean" }, yes: { type: "boolean" },
        },
      });
      if (positionals.length !== 1) throw new Error("Specify exactly one worktree task ID.");
      const input = { repoDir: process.cwd(), taskId: positionals[0], marshaiHome, targetBranch: values.target };
      if (sub === "preview") {
        if (Object.keys(values).some(key => !["target", "json"].includes(key))) {
          throw new Error("Preview accepts only --target and --json.");
        }
        const preview = previewWorktreeMerge(input);
        if (wantsJson) console.log(JSON.stringify(preview, null, 2));
        else {
          console.log(`${preview.worktree_head} → ${preview.target_branch} (${preview.target_head})`);
          console.log(`Can merge: ${preview.can_merge}  Can push: ${preview.can_pr}  Already merged: ${preview.already_merged}`);
          console.log(`Dirty files: ${JSON.stringify(preview.dirty_files)}  Conflicts: ${JSON.stringify(preview.conflicts)}`);
          console.log(`Preview hash: ${preview.preview_hash}`);
        }
        return;
      }
      const { mode, strategy, "preview-hash": expectedPreviewHash } = values;
      if (mode !== "merge" && mode !== "pr") throw new Error("Specify --mode merge or --mode pr.");
      if (!expectedPreviewHash || !/^[a-f0-9]{64}$/.test(expectedPreviewHash)) {
        throw new Error("Specify --preview-hash with the SHA-256 from worktree preview.");
      }
      if (strategy !== undefined && strategy !== "ff" && strategy !== "merge" && strategy !== "squash") {
        throw new Error("Expected --strategy ff, merge or squash.");
      }
      const result = await promoteWorktree({
        ...input, mode, expectedPreviewHash, strategy, branchName: values.branch,
        remote: values.remote, cleanup: values.cleanup, confirm: values.yes,
      });
      if (wantsJson) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(result.mode === "pr"
          ? `Pushed ${result.head_commit} to ${result.remote}/${result.branch}.`
          : `Merged into ${result.target_branch} at ${result.head_commit}.`);
        if (result.semantic_verification_pending) console.log("Semantic verification pending.");
        if (result.mode === "merge" && result.cleanup) console.log(JSON.stringify(result.cleanup, null, 2));
        if (result.mode === "merge" && result.cleanup_error) console.error(result.cleanup_error);
      }
      if (result.mode === "merge" && (result.cleanup_error || result.cleanup?.ok === false)) process.exitCode = 1;
    } catch (err) {
      failWorktreeCli(err instanceof Error ? err.message : String(err), wantsJson, true);
    }
    return;
  }

  if (sub === "list") {
    let json = false;
    for (const arg of subArgs) {
      if (arg === "--json") {
        json = true;
      } else {
        failWorktreeCli(`Unknown worktree list option: ${arg}`, wantsJson);
        return;
      }
    }
    const worktreesRoot = getWorktreesRoot(marshaiHome);
    try {
      const worktrees = listManagedWorktrees(marshaiHome, {
        nowMs: overrides?.nowMs,
      });
      if (json) {
        console.log(JSON.stringify({ worktrees_root: worktreesRoot, worktrees }, null, 2));
        return;
      }
      console.log(`Worktrees root: ${worktreesRoot}`);
      if (worktrees.length === 0) {
        console.log("No managed worktrees found.");
        return;
      }
      for (const wt of worktrees) {
        const safety = wt.safe_to_clean
          ? "safe_to_clean"
          : `blocked:${wt.blocked_reasons.join(",")}`;
        console.log(
          `- ${wt.task_id}: kind=${wt.kind} task=${wt.task_status} age=${formatAgeCompact(wt.age_ms)} ${safety}`
        );
      }
      return;
    } catch (err) {
      failWorktreeCli(err instanceof Error ? err.message : String(err), json);
      return;
    }
  }

  if (sub === "clean") {
    let all = false;
    let dryRun = false;
    let force = false;
    let json = false;
    let olderThanMs: number | undefined;
    const taskIds: string[] = [];

    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i];
      if (!arg) continue;
      if (arg === "--all") {
        all = true;
        continue;
      }
      if (arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg === "--force") {
        force = true;
        continue;
      }
      if (arg === "--json") {
        json = true;
        continue;
      }
      if (arg === "--older-than" || arg.startsWith("--older-than=")) {
        const raw =
          arg === "--older-than"
            ? subArgs[++i]
            : arg.slice("--older-than=".length);
        if (!raw || (arg === "--older-than" && raw.startsWith("-"))) {
          failWorktreeCli(
            "Missing --older-than value (expected e.g. 24h, 7d).",
            wantsJson
          );
          return;
        }
        try {
          olderThanMs = parseDurationMs(raw);
        } catch (err) {
          failWorktreeCli(err instanceof Error ? err.message : String(err), wantsJson);
          return;
        }
        continue;
      }
      if (arg.startsWith("-")) {
        failWorktreeCli(`Unknown worktree clean option: ${arg}`, wantsJson);
        return;
      }
      taskIds.push(arg);
    }

    let report;
    try {
      report = cleanManagedWorktrees({
        taskIds, all, olderThanMs, dryRun, force, marshaiHome, nowMs: overrides?.nowMs,
      });
    } catch (err) {
      failWorktreeCli(err instanceof Error ? err.message : String(err), json);
      return;
    }

    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      if (report.error) {
        console.error(report.error);
      }
      for (const item of report.results) {
        const suffix = item.reasons?.length ? ` (${item.reasons.join(", ")})` : "";
        const msg = item.message ? ` — ${item.message}` : "";
        console.log(`- [${item.status}] ${item.task_id}${suffix}${msg}`);
      }
      if (!report.error) {
        console.log(
          `Summary: removed=${report.removed_count}, would_remove=${report.would_remove_count}, skipped=${report.skipped_count}, errors=${report.error_count}`
        );
      }
    }

    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  failWorktreeCli(`Unknown worktree subcommand: ${sub}`, wantsJson, true);
}

const STATS_USAGE_TEXT = `Usage:
  marshai stats [options]

Options:
  --since <duration>            Only include tasks created within <duration> (e.g. 24h, 7d)
  --executor <name>             Filter by executor profile name
  --kind <run|resume|review>    Filter by task kind
  --cwd <path>                  Filter by canonical working directory path
  --json                        Output structured JSON report`;

function failStatsCli(message: string, wantsJson: boolean): void {
  if (wantsJson) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(message);
  }
  process.exitCode = 1;
}

export function cmdStats(
  args: string[],
  overrides?: { marshaiHome?: string; nowMs?: number }
): void {
  const marshaiHome = overrides?.marshaiHome ?? getMarshaiHome();
  const wantsJson = args.includes("--json");

  let json = false;
  let help = false;
  let sinceMs: number | undefined;
  let sinceRaw: string | undefined;
  let executor: string | undefined;
  let kind: TaskKind | undefined;
  let cwd: string | undefined;

  const readValue = (arg: string, flag: string, index: number): { value?: string; nextIdx: number } => {
    if (arg === flag) {
      const next = args[index + 1];
      if (!next || next.startsWith("-")) {
        return { nextIdx: index };
      }
      return { value: next, nextIdx: index + 1 };
    }
    const inline = arg.slice(flag.length + 1);
    return inline ? { value: inline, nextIdx: index } : { nextIdx: index };
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;

    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--since" || arg.startsWith("--since=")) {
      const parsed = readValue(arg, "--since", i);
      if (parsed.value === undefined) {
        failStatsCli("Missing --since value (expected e.g. 24h, 7d).", wantsJson);
        return;
      }
      i = parsed.nextIdx;
      try {
        sinceMs = parseDurationMs(parsed.value);
        sinceRaw = parsed.value;
      } catch (err) {
        failStatsCli(err instanceof Error ? err.message : String(err), wantsJson);
        return;
      }
      continue;
    }
    if (arg === "--executor" || arg.startsWith("--executor=")) {
      const parsed = readValue(arg, "--executor", i);
      if (parsed.value === undefined) {
        failStatsCli("Missing --executor value.", wantsJson);
        return;
      }
      i = parsed.nextIdx;
      executor = parsed.value;
      continue;
    }
    if (arg === "--kind" || arg.startsWith("--kind=")) {
      const parsed = readValue(arg, "--kind", i);
      if (parsed.value === undefined) {
        failStatsCli("Missing --kind value (expected run, resume, or review).", wantsJson);
        return;
      }
      i = parsed.nextIdx;
      if (parsed.value !== "run" && parsed.value !== "resume" && parsed.value !== "review") {
        failStatsCli(`Invalid --kind "${parsed.value}". Expected run, resume, or review.`, wantsJson);
        return;
      }
      kind = parsed.value;
      continue;
    }
    if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const parsed = readValue(arg, "--cwd", i);
      if (parsed.value === undefined) {
        failStatsCli("Missing --cwd value.", wantsJson);
        return;
      }
      i = parsed.nextIdx;
      cwd = parsed.value;
      continue;
    }
    if (arg.startsWith("-")) {
      failStatsCli(`Unknown stats option: ${arg}`, wantsJson);
      return;
    }
    failStatsCli(`Unexpected positional argument for stats: ${JSON.stringify(arg)}`, wantsJson);
    return;
  }

  if (help) {
    console.log(STATS_USAGE_TEXT);
    return;
  }

  try {
    const report = computeTaskStats({
      marshaiHome,
      sinceMs,
      sinceRaw,
      executor,
      kind,
      cwd,
      nowMs: overrides?.nowMs,
    });
    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatStatsReport(report));
    }
  } catch (err) {
    failStatsCli(err instanceof Error ? err.message : String(err), wantsJson);
  }
}

function cmdPolicy(args: string[]): void {
  const sub = args[0];
  const configPath = getConfigPath();
  const cfg = loadConfig(configPath);

  if (!sub || sub === "show") {
    console.log(JSON.stringify(cfg.policy ?? null, null, 2));
    return;
  }

  if (sub === "set-strategy") {
    const strategy = args.slice(1).join(" ").trim();
    if (!strategy) {
      console.error("Usage: marshai policy set-strategy <strategy text>");
      process.exitCode = 1;
      return;
    }
    cfg.policy = {
      allowSelfDelegation: cfg.policy?.allowSelfDelegation ?? true,
      rules: cfg.policy?.rules ?? [],
      strategy,
    };
    saveConfig(cfg, configPath);
    console.log(`Updated policy strategy in ${configPath}`);
    return;
  }

  if (sub === "self-delegation") {
    const val = args[1]?.toLowerCase();
    if (val !== "on" && val !== "off" && val !== "true" && val !== "false") {
      console.error("Usage: marshai policy self-delegation <on|off>");
      process.exitCode = 1;
      return;
    }
    const allow = val === "on" || val === "true";
    cfg.policy = {
      allowSelfDelegation: allow,
      strategy: cfg.policy?.strategy,
      rules: cfg.policy?.rules ?? [],
    };
    saveConfig(cfg, configPath);
    console.log(`Updated allowSelfDelegation=${allow} in ${configPath}`);
    return;
  }

  if (sub === "set-rule") {
    const id = args[1];
    const when = parseFlagValue(args.slice(2), "--when");
    const executor = parseFlagValue(args.slice(2), "--executor");
    const model = parseFlagValue(args.slice(2), "--model");
    const rawEffort = parseFlagValue(args.slice(2), "--effort");
    const notes = parseFlagValue(args.slice(2), "--notes");
    const worktree = args.includes("--worktree") ? true : undefined;

    if (!id || id.startsWith("--") || !when || !executor) {
      console.error(
        "Usage: marshai policy set-rule <id> --when <text> --executor <profile> [--model <m>] [--effort <level>] [--worktree] [--notes <n>]"
      );
      process.exitCode = 1;
      return;
    }

    const effort = rawEffort ? EffortLevelSchema.parse(rawEffort) : undefined;
    const updated = upsertRoutingRule(cfg, {
      id,
      when,
      executor,
      model,
      effort,
      worktree,
      notes,
    });
    saveConfig(updated, configPath);
    console.log(`Saved routing rule "${id}" -> "${executor}" in ${configPath}`);
    return;
  }

  if (sub === "remove-rule") {
    const id = args[1];
    if (!id) {
      console.error("Usage: marshai policy remove-rule <id>");
      process.exitCode = 1;
      return;
    }
    const { config: updated, removed } = removeRoutingRule(cfg, id);
    if (!removed) {
      console.error(`Routing rule "${id}" not found.`);
      process.exitCode = 1;
      return;
    }
    saveConfig(updated, configPath);
    console.log(`Removed routing rule "${id}" from ${configPath}`);
    return;
  }

  console.error(`Unknown policy subcommand: ${sub}`);
  process.exitCode = 1;
}

async function cmdServe(args: string[]): Promise<void> {
  const dashboardOnly = args.includes("--dashboard-only");
  const runner = new TaskRunner({ supervision: "dispatch" });
  const server = createMarshaiServer({ runner, dashboardOnly });
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    // Only in-process fallback executions and pending startups belong to this server.
    void runner
      .shutdownAll()
      .catch(() => undefined)
      .then(() => server.close())
      .finally(() => process.exit(0));
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);

  await server.connect(transport);
}

async function cmdUi(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  marshai ui [--port <n>] [--host <127.0.0.1|localhost|::1>] [--interactive] [--open]

Options:
  --port <n>     Port to listen on (default: 4318, use 0 for auto)
  --host <host>  Loopback host to bind (default: 127.0.0.1)
  --interactive  Enable local legion creation, posting, worker dispatch, and model switching
  --open         Open the dashboard URL in your default browser`);
    return;
  }

  const rawPort = parseFlagValue(args, "--port");
  let port = 4318;
  if (rawPort !== undefined) {
    if (!/^\d+$/.test(rawPort)) {
      console.error(`Invalid --port value: "${rawPort}".`);
      process.exitCode = 1;
      return;
    }
    port = Number.parseInt(rawPort, 10);
  }
  const host = parseFlagValue(args, "--host") ?? "127.0.0.1";
  const shouldOpen = args.includes("--open");
  const interactive = args.includes("--interactive");

  const runner = interactive ? new TaskRunner() : undefined;
  const legionEngine = interactive && runner ? new LegionEngine({ runner }) : undefined;

  const hostRegistry = createDefaultHostRegistry();
  const service = new MarshaiDashboardService({
    mode: "http",
    runner,
    legionEngine,
    allowMutations: interactive,
    runtimeInfoFn: () => inspectServerRuntime(),
    editorSchemeFn: () => {
      const signals = { explicitHost: process.env.MARSHAI_HOST, env: process.env };
      return hostRegistry.resolve(signals).getEditorScheme(signals);
    },
  });
  const unsubQuotaCache = runner?.addTerminalListener(() => {
    service.invalidateQuotaCache();
  });
  const running = await startDashboardHttpServer({ service, host, port });
  console.log(`MarshAI Dashboard listening at ${running.url}`);
  console.log(
    interactive
      ? "Mode: interactive local console (legion actions enabled; loopback-only)."
      : "Mode: read-only live monitor (pass --interactive for legion actions; use marshai_cancel in your Commander host to stop tasks)."
  );

  if (shouldOpen) {
    const opener =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const openArgs = process.platform === "win32" ? ["/c", "start", "", running.url] : [running.url];
    const child = spawn(opener, openArgs, { stdio: "ignore", detached: true });
    child.unref();
  }

  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      unsubQuotaCache?.();
      void Promise.resolve(runner?.shutdownAll())
        .catch(() => undefined)
        .then(() => running.close())
        .finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function cmdTakeover(args: string[]): Promise<void> {
  const usage = `Usage:
  marshai takeover <task_id> [--reason <text>] [--json]
  marshai takeover status [task_id] [--json]
  marshai takeover resume <task_id> [instruction] [--no-continue] [--wait-ms <ms>] [--json]

Managed checkouts stay reserved until resume, even after this command exits.
Use --no-continue to release the checkout without launching an executor.`;
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: {
        reason: { type: "string" }, "no-continue": { type: "boolean" }, "wait-ms": { type: "string" },
        json: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      process.stdout.write(usage + "\n");
      return;
    }
    const [action, id, ...instruction] = positionals;
    const json = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + "\n");
    const show = (record: HumanTakeoverRecord) => {
      process.stdout.write(`${record.taskId} — ${record.status} (${record.tier})\n${record.cwd}\n${record.reason}\n`);
      if (record.status === "waiting_for_human") {
        if (record.reason !== record.remediation.message) process.stdout.write(record.remediation.message + "\n");
        if (record.remediation.command) process.stdout.write(record.remediation.command + "\n");
      }
    };
    if (!action || (action !== "resume" && (values["no-continue"] || values["wait-ms"] !== undefined))) {
      throw new Error(usage);
    }
    if (action === "status") {
      if (instruction.length || values.reason !== undefined) throw new Error(usage);
      const result = id ? getHumanTakeover(id) : listHumanTakeovers();
      if (values.json) json(result);
      else if (Array.isArray(result) && result.length) result.forEach(show);
      else if (result && !Array.isArray(result)) show(result);
      else process.stdout.write(id ? "No takeover recorded.\n" : "No active takeovers.\n");
      return;
    }
    const runner = new TaskRunner({ supervision: "dispatch" });
    const engine = new LegionEngine({ runner });
    if (action === "resume") {
      if (!id || values.reason !== undefined) throw new Error(usage);
      const rawWait = values["wait-ms"];
      if (rawWait !== undefined && !/^\d+$/.test(rawWait)) throw new Error("Invalid --wait-ms.");
      const resumeOptions = {
        taskId: id, runner: values["no-continue"] ? undefined : runner,
        instruction: instruction.length ? instruction.join(" ") : undefined,
        waitMs: rawWait === undefined ? undefined : Number(rawWait),
      };
      const result = await engine.resumeTaskTakeover(resumeOptions) ?? await resumeHumanTakeover(resumeOptions);
      if (values.json) json({ ...result, task: result.task && formatCompactTaskOutcome(result.task, 0, false) });
      else {
        process.stdout.write(`Resumed ${id}.\n${result.gitStatus || "Working tree clean."}\n`);
        if (result.warning) console.error(result.warning);
        if (result.task) process.stdout.write(`Task ${result.task.taskId} (${result.task.status})\n`);
        if (result.task?.error) console.error(result.task.error);
      }
      if (result.task && !["running", "completed"].includes(result.task.status)) process.exitCode = 1;
      return;
    }
    if (positionals.length !== 1) throw new Error(usage);
    const startOptions = { taskId: action, reason: values.reason, runner };
    const record = await engine.takeOverTask(startOptions) ?? await startHumanTakeover(startOptions);
    if (values.json) json(record);
    else show(record);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (args.includes("--json")) process.stdout.write(JSON.stringify({ ok: false, error }) + "\n");
    else console.error(error);
    process.exitCode = 1;
  }
}

async function cmdSteer(args: string[]): Promise<void> {
  const usage = "Usage: marshai steer <task_id> <instruction> [--wait-ms <ms>] [--timeout-ms <ms>] [--json]";
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: {
        "wait-ms": { type: "string" }, "timeout-ms": { type: "string" },
        json: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(`${usage}
Send new instructions to a running task. When native steering is unavailable, interrupt it
and resume its session or start a fresh run in the same checkout.

  --wait-ms <ms>     Wait for the continuation (0 returns immediately after launch)
  --timeout-ms <ms>  Stop the continuation after this time (0 disables the timeout)
  --json             Print a structured result`);
      return;
    }
    if (positionals.length < 2) throw new Error(usage);
    const milliseconds = (key: "wait-ms" | "timeout-ms") => {
      const raw = values[key];
      if (raw === undefined) return undefined;
      if (!/^\d+$/.test(raw)) throw new Error(`Invalid --${key}. Expected a non-negative integer.`);
      return Number(raw);
    };
    const runner = new TaskRunner({ supervision: "dispatch" });
    const result = await runner.steer({
      taskId: positionals[0], instruction: positionals.slice(1).join(" "),
      waitMs: milliseconds("wait-ms"), timeoutMs: milliseconds("timeout-ms"),
    });
    if (values.json) {
      console.log(JSON.stringify({
        ...result,
        task: formatCompactTaskOutcome(result.task, 0, false),
        previous_task: result.mode === "native" ? undefined : formatCompactTaskOutcome(result.previous_task, 0, false),
      }, null, 2));
    } else {
      console.log(`${result.mode} — task ${result.task.taskId} (${result.task.status})`);
      if (result.mode === "native" && result.message) console.log(result.message);
      if (result.mode === "interrupt_fallback_run") console.log(result.fallback_reason);
      if (result.warning) console.error(result.warning);
      if (result.task.error) console.error(result.task.error);
    }
    if (result.task.status !== "running" && result.task.status !== "completed") process.exitCode = 1;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (args.includes("--json")) console.log(JSON.stringify({ ok: false, error }, null, 2));
    else console.error(error);
    process.exitCode = 1;
  }
}

async function cmdWait(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  marshai wait <task_id...> [--any] [--timeout-ms <ms>] [--tail-lines <n>] [--include-raw]

Options:
  --any              Return as soon as any task_id reaches a terminal status (default: wait for all)
  --timeout-ms <ms>  Maximum milliseconds to wait before exiting with code 124 (default: 0 = unlimited)
  --tail-lines <n>   Log tail lines to include (default: omitted on clean structured completion, 20 otherwise)
  --include-raw      Include raw_last_message even on clean structured completion (omitted by default)`);
    return;
  }

  let any = false;
  let timeoutMs = 0;
  let tailLines: number | undefined;
  let includeRaw: boolean | undefined;
  const taskIds: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    if (arg === "--any") {
      any = true;
      continue;
    }
    if (arg === "--include-raw") {
      includeRaw = true;
      continue;
    }
    if (arg === "--timeout-ms" || arg.startsWith("--timeout-ms=")) {
      const raw =
        arg === "--timeout-ms" ? args[++i] : arg.slice("--timeout-ms=".length);
      const parsed = raw !== undefined ? Number(raw) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 0) {
        console.error("Invalid --timeout-ms value; expected non-negative integer.");
        process.exitCode = 1;
        return;
      }
      timeoutMs = parsed;
      continue;
    }
    if (arg === "--tail-lines" || arg.startsWith("--tail-lines=")) {
      const raw =
        arg === "--tail-lines" ? args[++i] : arg.slice("--tail-lines=".length);
      const parsed = raw !== undefined ? Number(raw) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 0) {
        console.error("Invalid --tail-lines value; expected non-negative integer.");
        process.exitCode = 1;
        return;
      }
      tailLines = parsed;
      continue;
    }
    if (arg.startsWith("-")) {
      console.error(`Unknown wait option: ${arg}`);
      process.exitCode = 1;
      return;
    }
    taskIds.push(arg);
  }

  if (taskIds.length === 0) {
    console.error(
      "Usage: marshai wait <task_id...> [--any] [--timeout-ms <ms>] [--tail-lines <n>] [--include-raw]"
    );
    process.exitCode = 1;
    return;
  }

  const res = await waitForTasks({
    taskIds,
    mode: any ? "any" : "all",
    timeoutMs,
    tailLines,
    includeRaw,
  });

  if (res.tasks.length === 1) {
    const single = res.timedOut
      ? { ...res.tasks[0], wait_timed_out: true }
      : res.tasks[0];
    console.log(JSON.stringify(single, null, 2));
  } else {
    console.log(
      JSON.stringify(
        {
          timed_out: res.timedOut,
          mode: res.mode,
          tasks: res.tasks,
        },
        null,
        2
      )
    );
  }

  if (res.timedOut) {
    process.exitCode = 124;
  }
}

async function cmdLegion(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(`Usage:
  marshai legion wait <legion_id> [--since <seq>] [--channel <name>] [--mentions-only] [--mention <member>] [--timeout-ms <ms>]

Zero-token event-driven wait (fs.watch) until new board messages arrive on a legion.
Exits 0 with JSON messages, or 124 on timeout.`);
    return;
  }
  if (sub !== "wait") {
    console.error(`Unknown legion subcommand: ${sub}. Expected: wait`);
    process.exitCode = 1;
    return;
  }

  let legionId: string | undefined;
  let sinceSeq: number | undefined;
  let channel: string | undefined;
  let mentionsOnly = false;
  let mentionTarget: string | undefined;
  let timeoutMs = 0;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--since") {
      const val = rest[i + 1];
      if (!val || !/^\d+$/.test(val)) {
        console.error("--since requires a non-negative integer.");
        process.exitCode = 1;
        return;
      }
      sinceSeq = Number.parseInt(val, 10);
      i += 1;
      continue;
    }
    if (arg.startsWith("--since=")) {
      const val = arg.slice("--since=".length);
      if (!/^\d+$/.test(val)) {
        console.error("--since requires a non-negative integer.");
        process.exitCode = 1;
        return;
      }
      sinceSeq = Number.parseInt(val, 10);
      continue;
    }
    if (arg === "--channel") {
      const val = rest[i + 1];
      if (!val || val.startsWith("-")) {
        console.error("--channel requires a channel name.");
        process.exitCode = 1;
        return;
      }
      channel = val;
      i += 1;
      continue;
    }
    if (arg.startsWith("--channel=")) {
      const val = arg.slice("--channel=".length);
      if (!val) {
        console.error("--channel requires a channel name.");
        process.exitCode = 1;
        return;
      }
      channel = val;
      continue;
    }
    if (arg === "--mentions-only") {
      mentionsOnly = true;
      continue;
    }
    if (arg === "--mention") {
      const val = rest[i + 1];
      if (!val || val.startsWith("-")) {
        console.error("--mention requires a member name.");
        process.exitCode = 1;
        return;
      }
      mentionTarget = val;
      i += 1;
      continue;
    }
    if (arg.startsWith("--mention=")) {
      const val = arg.slice("--mention=".length);
      if (!val) {
        console.error("--mention requires a member name.");
        process.exitCode = 1;
        return;
      }
      mentionTarget = val;
      continue;
    }
    if (arg === "--timeout-ms") {
      const val = rest[i + 1];
      if (!val || !/^\d+$/.test(val)) {
        console.error("--timeout-ms requires a non-negative integer.");
        process.exitCode = 1;
        return;
      }
      timeoutMs = Number.parseInt(val, 10);
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      const val = arg.slice("--timeout-ms=".length);
      if (!/^\d+$/.test(val)) {
        console.error("--timeout-ms requires a non-negative integer.");
        process.exitCode = 1;
        return;
      }
      timeoutMs = Number.parseInt(val, 10);
      continue;
    }
    if (!arg.startsWith("-") && !legionId) {
      legionId = arg;
      continue;
    }
    console.error(`Unknown argument: ${arg}`);
    process.exitCode = 1;
    return;
  }

  if (!legionId) {
    console.error("Usage: marshai legion wait <legion_id> [--since <seq>] [--channel <name>] [--mentions-only] [--mention <member>] [--timeout-ms <ms>]");
    process.exitCode = 1;
    return;
  }

  const res = await waitForLegionBoard({
    legionId,
    sinceSeq,
    channel,
    mentionsOnly,
    mentionTarget,
    timeoutMs,
  });
  console.log(
    JSON.stringify(
      {
        timed_out: res.timedOut,
        legion_id: legionId,
        latest_seq: res.latestSeq,
        messages: res.messages,
      },
      null,
      2
    )
  );
  if (res.timedOut) {
    process.exitCode = 124;
  }
}

const HOOK_STDIN_MAX_BYTES = 256 * 1024;
const HOOK_STDIN_TIMEOUT_MS = 1_500;

const ignoreHookStdinError = () => undefined;

async function readStdinText(): Promise<string | null> {
  if (process.stdin.isTTY) {
    return null;
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("close", onClose);
      process.stdin.removeListener("error", onErr);
      process.stdin.on("error", ignoreHookStdinError);
      try {
        process.stdin.pause();
        process.stdin.destroy();
      } catch {
        // Ignore stream teardown errors.
      }
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > HOOK_STDIN_MAX_BYTES) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf8"));
    const onClose = () => finish(null);
    const onErr = () => finish(null);
    const timer = setTimeout(() => finish(null), HOOK_STDIN_TIMEOUT_MS);
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("close", onClose);
    process.stdin.on("error", onErr);
  });
}

async function cmdHook(args: string[]): Promise<void> {
  const target = args[0]?.trim().toLowerCase();
  if (!target || target === "--help" || target === "-h") {
    console.log("Usage: marshai hook <antigravity|codex|claude|cursor>");
    return;
  }
  if (
    target === "antigravity" ||
    target === "codex" ||
    target === "claude" ||
    target === "cursor"
  ) {
    const fallbackOut = target === "cursor" ? '{"continue":true}' : "{}";
    try {
      const raw = await readStdinText();
      if (raw === null || !raw.trim()) {
        console.log(fallbackOut);
        return;
      }
      const out =
        target === "antigravity"
          ? evaluateAntigravityPreInvocationHook(raw, {
              marshaiHome: getMarshaiHome(),
            })
          : target === "codex"
            ? evaluateCodexHook(raw, {
                marshaiHome: getMarshaiHome(),
              })
            : target === "claude"
              ? evaluateClaudeHook(raw, {
                  marshaiHome: getMarshaiHome(),
                })
              : evaluateCursorHook(raw, {
                  marshaiHome: getMarshaiHome(),
                });
      console.log(JSON.stringify(out));
    } catch {
      console.log(fallbackOut);
    }
    return;
  }
  console.error(`Unknown hook host "${target}". Supported: antigravity, codex, claude, cursor`);
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;

  if (!command || command === "serve") {
    await cmdServe(command ? rest : []);
    return;
  }

  if (command === "ui") {
    await cmdUi(rest);
    return;
  }

  if (command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return;
  }

  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return;
  }

  if (command === "setup") {
    await cmdSetup(rest);
    return;
  }

  if (command === "init") {
    cmdInit(rest);
    return;
  }

  if (command === "doctor") {
    await cmdDoctor(rest);
    return;
  }

  if (command === "wait") {
    await cmdWait(rest);
    return;
  }

  if (command === "steer") {
    await cmdSteer(rest);
    return;
  }

  if (command === "takeover") {
    await cmdTakeover(rest);
    return;
  }

  if (command === "legion") {
    await cmdLegion(rest);
    return;
  }

  if (command === "hook") {
    await cmdHook(rest);
    return;
  }

  if (command === "config") {
    cmdConfig(rest);
    return;
  }

  if (command === "policy") {
    cmdPolicy(rest);
    return;
  }

  if (command === "strategy") {
    cmdStrategy(rest);
    return;
  }

  if (command === "trust") {
    cmdTrust(rest);
    return;
  }

  if (command === "worktree") {
    await cmdWorktree(rest);
    return;
  }

  if (command === "stats") {
    cmdStats(rest);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

function hasInlineEvalExecArg(): boolean {
  for (const arg of process.execArgv) {
    if (
      arg === "--eval" ||
      arg.startsWith("--eval=") ||
      arg === "--print" ||
      arg.startsWith("--print=") ||
      (/^-[epci]+$/.test(arg) && /[ep]/.test(arg))
    ) {
      return true;
    }
  }
  return false;
}

function isDirectExecution(): boolean {
  if (hasInlineEvalExecArg()) return false;
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    const selfPath = fs.realpathSync.native(fileURLToPath(import.meta.url));
    const resolvedArg = path.resolve(entryArg);
    const candidates = [
      resolvedArg,
      `${resolvedArg}.js`,
      `${resolvedArg}.mjs`,
      `${resolvedArg}.cjs`,
      `${resolvedArg}.ts`,
      `${resolvedArg}.mts`,
      path.join(resolvedArg, "index.js"),
      path.join(resolvedArg, "index.mjs"),
      path.join(resolvedArg, "index.cjs"),
      path.join(resolvedArg, "index.ts"),
    ];
    return candidates.some((candidate) => {
      try {
        return fs.realpathSync.native(candidate) === selfPath;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    console.error("[marshai] fatal:", err);
    process.exit(1);
  });
}
