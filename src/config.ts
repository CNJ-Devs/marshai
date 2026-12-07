import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ExecutorProfileConfig, MarshaiConfig } from "./types.js";

const AdapterKindSchema = z.enum(["codex", "claude", "antigravity"]);
const SandboxModeSchema = z.enum([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

export const ExecutorProfileConfigSchema = z.object({
  adapter: AdapterKindSchema,
  enabled: z.boolean(),
  command: z.string().min(1),
  model: z.string().min(1).optional(),
  sandbox: SandboxModeSchema.optional(),
  useOutputSchema: z.boolean().optional(),
  skipGitRepoCheck: z.boolean().optional(),
  extraArgs: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  description: z.string().optional(),
});

export const MarshaiConfigSchema = z.object({
  version: z.literal(1),
  defaultExecutor: z.string().min(1),
  defaultWaitMs: z.number().int().min(0),
  defaultTimeoutMs: z.number().int().min(1000),
  executors: z.record(z.string(), ExecutorProfileConfigSchema),
});

/** Returns the MarshAI state and configuration root directory. */
export function getMarshaiHome(): string {
  return process.env.MARSHAI_HOME || path.join(os.homedir(), ".config", "marshai");
}

/** Returns the path to the MarshAI config.json file. */
export function getConfigPath(): string {
  return path.join(getMarshaiHome(), "config.json");
}

/** Builds the default MarshAI configuration. */
export function getDefaultConfig(): MarshaiConfig {
  return {
    version: 1,
    defaultExecutor: "codex",
    defaultWaitMs: 30_000,
    defaultTimeoutMs: 600_000,
    executors: {
      codex: {
        adapter: "codex",
        enabled: true,
        command: "codex",
        sandbox: "workspace-write",
        useOutputSchema: true,
        skipGitRepoCheck: false,
        description:
          "Default Codex CLI executor (workspace-write, structured JSON result)",
      },
      "codex-readonly": {
        adapter: "codex",
        enabled: true,
        command: "codex",
        sandbox: "read-only",
        useOutputSchema: true,
        skipGitRepoCheck: false,
        description:
          "Read-only Codex CLI profile for inspection, audits, and dry runs",
      },
      claude: {
        adapter: "claude",
        enabled: true,
        command: "claude",
        sandbox: "workspace-write",
        useOutputSchema: true,
        description:
          "Claude Code CLI executor (acceptEdits, structured JSON result)",
      },
      "claude-readonly": {
        adapter: "claude",
        enabled: true,
        command: "claude",
        sandbox: "read-only",
        useOutputSchema: true,
        description:
          "Read-only Claude Code CLI profile for planning, audits, and reviews",
      },
      antigravity: {
        adapter: "antigravity",
        enabled: true,
        command: "agy",
        model: "gemini-4-neon-high",
        sandbox: "workspace-write",
        useOutputSchema: true,
        description:
          "Antigravity CLI executor (accept-edits, structured JSON result)",
      },
      "antigravity-readonly": {
        adapter: "antigravity",
        enabled: true,
        command: "agy",
        model: "gemini-4-neon-high",
        sandbox: "read-only",
        useOutputSchema: true,
        description:
          "Read-only Antigravity CLI profile for planning, audits, and reviews",
      },
    },
  };
}

/** Loads and validates MarshAI configuration, falling back to defaults if absent. */
export function loadConfig(configPath = getConfigPath()): MarshaiConfig {
  if (!fs.existsSync(configPath)) {
    return getDefaultConfig();
  }
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  return MarshaiConfigSchema.parse(parsed);
}

/** Persists a validated MarshAI configuration to disk. */
export function saveConfig(
  config: MarshaiConfig,
  configPath = getConfigPath()
): void {
  const validated = MarshaiConfigSchema.parse(config);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
}

/** Initializes the default config file if missing or when force is true. */
export function initConfig(
  force = false,
  configPath = getConfigPath(),
  defaultExecutor?: string
): { configPath: string; created: boolean; config: MarshaiConfig } {
  if (fs.existsSync(configPath) && !force) {
    const existing = loadConfig(configPath);
    if (defaultExecutor) {
      resolveExecutorProfile(existing, defaultExecutor);
      existing.defaultExecutor = defaultExecutor;
      saveConfig(existing, configPath);
    }
    return {
      configPath,
      created: false,
      config: existing,
    };
  }
  const config = getDefaultConfig();
  if (defaultExecutor) {
    resolveExecutorProfile(config, defaultExecutor);
    config.defaultExecutor = defaultExecutor;
  }
  saveConfig(config, configPath);
  return {
    configPath,
    created: true,
    config,
  };
}

/** Resolves a named or default executor profile and verifies it is enabled. */
export function resolveExecutorProfile(
  config: MarshaiConfig,
  name?: string
): { name: string; profile: ExecutorProfileConfig } {
  const targetName = name || config.defaultExecutor;
  const profile = config.executors[targetName];
  if (!profile) {
    const available = Object.keys(config.executors).join(", ");
    throw new Error(
      `Unknown executor "${targetName}". Configured executors: ${available || "none"}`
    );
  }
  if (!profile.enabled) {
    throw new Error(
      `Executor "${targetName}" (adapter: ${profile.adapter}) is disabled in config.`
    );
  }
  return { name: targetName, profile };
}
