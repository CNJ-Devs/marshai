#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getAdapter } from "./adapters/index.js";
import {
  getConfigPath,
  initConfig,
  loadConfig,
  saveConfig,
} from "./config.js";
import { TaskRunner } from "./runner.js";
import { createMarshaiServer } from "./server.js";

const VERSION = "0.1.0";

function getEntrypointPath(): string {
  return path.resolve(fileURLToPath(import.meta.url));
}

function printHelp(): void {
  console.log(`marshai v${VERSION} — Command swappable CLI coding agents through one MCP server

Usage:
  marshai [serve]                  Start stdio MCP server (default)
  marshai init [--force]           Create default config at ~/.config/marshai/config.json
  marshai doctor                   Check runtime, config, and executor CLI availability
  marshai config show              Print active configuration
  marshai config set-default <p>   Set defaultExecutor profile
  marshai --help | -h              Show this help
  marshai --version | -v           Show version
`);
}

function cmdInit(args: string[]): void {
  const force = args.includes("--force");
  const { configPath, created } = initConfig(force);
  const entryPath = getEntrypointPath();

  console.log(
    created
      ? `Created MarshAI config at: ${configPath}`
      : `Config already exists at: ${configPath} (pass --force to overwrite)`
  );

  const snippet = {
    mcpServers: {
      marshai: {
        command: "node",
        args: [entryPath],
      },
    },
  };

  console.log("\nAdd this to your MCP client config (e.g. ~/.gemini/config/mcp_config.json):");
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
    const healthTag = health.available
      ? `ok (${health.version ?? "available"})`
      : `unavailable (${health.message ?? "not found"})`;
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

  console.error(`Unknown config subcommand: ${sub}`);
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

  if (command === "config") {
    cmdConfig(rest);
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
