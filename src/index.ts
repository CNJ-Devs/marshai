#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getAdapter } from "./adapters/index.js";
import {
  EffortLevelSchema,
  getConfigPath,
  initConfig,
  loadConfig,
  removeRoutingRule,
  saveConfig,
  upsertRoutingRule,
} from "./config.js";
import { TaskRunner } from "./runner.js";
import { MARSHAI_VERSION } from "./runtime.js";
import { createMarshaiServer } from "./server.js";
import { waitForTasks } from "./wait.js";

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
  marshai [serve]                           Start stdio MCP server (default)
  marshai init [--force] [--executor <p>]   Create ~/.config/marshai/config.json
  marshai doctor                            Check runtime, config, and executor CLIs
  marshai wait <task_id...> [--any]         Wait without polling until task(s) finish
  marshai config show                       Print active configuration
  marshai config set-default <profile>      Set defaultExecutor profile
  marshai config enable <profile>           Enable an executor profile
  marshai config disable <profile>          Disable an executor profile
  marshai policy [show]                     Print active routing policy
  marshai policy set-strategy <text>        Update routing policy strategy
  marshai policy self-delegation <on|off>   Toggle isolated self-delegation
  marshai policy set-rule <id> ...          Add/update a routing rule
  marshai policy remove-rule <id>           Remove a routing rule
  marshai --help | -h                       Show this help
  marshai --version | -v                    Show version
`);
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

async function cmdDoctor(): Promise<void> {
  const configPath = getConfigPath();
  const configExists = fs.existsSync(configPath);
  const cfg = loadConfig(configPath);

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
    const detailParts = [health.version, health.message].filter(Boolean);
    const healthTag = `${health.status}${
      detailParts.length > 0 ? ` (${detailParts.join(" — ")})` : ""
    }`;
    console.log(
      `  - ${name}: adapter=${profile.adapter} [${supportTag}], ${state}, cmd="${profile.command}", health=${healthTag}`
    );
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

async function cmdServe(): Promise<void> {
  const runner = new TaskRunner();
  const server = createMarshaiServer({ runner });
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    await runner.shutdownAll();
    await server.close();
  };

  process.on("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  await server.connect(transport);
}

async function cmdWait(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  marshai wait <task_id...> [--any] [--timeout-ms <ms>] [--tail-lines <n>] [--include-raw]

Options:
  --any              Return as soon as any task_id reaches a terminal status (default: wait for all)
  --timeout-ms <ms>  Maximum milliseconds to wait before exiting with code 124 (default: 600000)
  --tail-lines <n>   Log tail lines to include (default: omitted on clean structured completion, 20 otherwise)
  --include-raw      Include raw_last_message even on clean structured completion (omitted by default)`);
    return;
  }

  let any = false;
  let timeoutMs = 600_000;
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

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;

  if (!command || command === "serve") {
    await cmdServe();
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

  if (command === "init") {
    cmdInit(rest);
    return;
  }

  if (command === "doctor") {
    await cmdDoctor();
    return;
  }

  if (command === "wait") {
    await cmdWait(rest);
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

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error("[marshai] fatal:", err);
  process.exit(1);
});
