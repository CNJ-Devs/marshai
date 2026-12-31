import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { IsolatedAppConfig } from "exogent/isolation";
import type {
  ExecutorProfileConfig,
  MarshaiConfig,
  RoutingPolicyConfig,
  RoutingRule,
} from "./types.js";
import {
  assertValidStrategyName,
  DEFAULT_STRATEGY_NAME,
  isValidStrategyName,
} from "./strategy.js";

export const AdapterKindSchema = z.enum([
  "codex",
  "claude",
  "antigravity",
  "opencode",
  "cursor",
  "custom",
  "acp",
]);
const CustomOutputFormatSchema = z.enum(["text", "json-envelope", "jsonl"]);
const SandboxModeSchema = z.enum([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export const EffortLevelSchema = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

export const ExecutorProfileConfigSchema = z.object({
  adapter: AdapterKindSchema,
  trustProfile: z.enum(["host-workspace", "isolated-app"]).optional(),
  profileDir: z.string().min(1).optional(),
  envAllowlist: z.array(z.string().min(1)).optional(),
  mcpServers: z.array(z.discriminatedUnion("type", [
    z.object({
      name: z.string().min(1), type: z.literal("stdio"), command: z.string().min(1),
      args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional(),
    }).strict(),
    z.object({
      name: z.string().min(1), type: z.literal("http"), url: z.string().url(),
      headers: z.record(z.string(), z.string()).optional(),
    }).strict(),
  ])).optional(),
  executionMode: z.enum(["oneshot", "session"]).optional(),
  enabled: z.boolean(),
  command: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  role: z.string().min(1).optional(),
  tags: z.array(z.string().min(1)).optional(),
  sandbox: SandboxModeSchema.optional(),
  useOutputSchema: z.boolean().optional(),
  skipGitRepoCheck: z.boolean().optional(),
  extraArgs: z.array(z.string()).optional(),
  acpReadOnlyArgs: z.array(z.string()).min(1).optional(),
  runArgs: z.array(z.string()).optional(),
  resumeArgs: z.array(z.string()).optional(),
  reviewArgs: z.array(z.string()).optional(),
  healthcheckArgs: z.array(z.string()).optional(),
  stdinPrompt: z.boolean().optional(),
  outputFormat: CustomOutputFormatSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  description: z.string().optional(),
});

const ValidatedProfile = ExecutorProfileConfigSchema.refine(profile => {
  if (profile.adapter === "acp") return profile.executionMode !== "oneshot";
  return profile.executionMode !== "session" || profile.adapter === "claude" || profile.adapter === "codex";
}, { message: "Session mode requires acp, claude or codex. ACP requires session mode.", path: ["executionMode"] });

export const RoutingRuleSchema = z.object({
  id: z.string().min(1),
  when: z.string().min(1),
  executor: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: EffortLevelSchema.optional(),
  worktree: z.boolean().optional(),
  notes: z.string().optional(),
});

export const RoutingPolicyConfigSchema = z.object({
  allowSelfDelegation: z.boolean(),
  strategy: z.string().optional(),
  rules: z.array(RoutingRuleSchema),
});

export const StrategyNameSchema = z
  .string()
  .refine((val) => isValidStrategyName(val), {
    message:
      'Invalid strategy name. Expected "none" or lowercase alphanumeric characters with "-" or "_".',
  });

export const HostFeatureFlagsSchema = z.object({
  openaiWidgetMeta: z.boolean().optional(),
  claudeChannels: z.boolean().optional(),
  mcpTasks: z.boolean().optional(),
  antigravitySidecar: z.boolean().optional(),
  elicitations: z.boolean().optional(),
});

export const MarshaiConfigSchema = z.object({
  version: z.literal(1),
  defaultExecutor: z.string().min(1),
  defaultWaitMs: z.number().int().min(0),
  defaultTimeoutMs: z
    .number()
    .int()
    .refine((v) => v === 0 || v >= 1000, {
      message: "defaultTimeoutMs must be 0 (unlimited) or >= 1000",
    }),
  strategy: StrategyNameSchema.optional(),
  executors: z.record(z.string(), ValidatedProfile),
  policy: RoutingPolicyConfigSchema.optional(),
  hostFeatures: HostFeatureFlagsSchema.optional(),
});

export function getMarshaiHome(): string {
  return process.env.MARSHAI_HOME || path.join(os.homedir(), ".config", "marshai");
}

export function getConfigPath(): string {
  return path.join(getMarshaiHome(), "config.json");
}

export function getDefaultPolicy(): RoutingPolicyConfig {
  return {
    allowSelfDelegation: true,
    strategy:
      "Match each task to the best ready specialist profile, model, and effort level. When the Commander's own backing engine is the right fit and allowSelfDelegation is true, still dispatch through marshai_run to spawn a fresh isolated execution session instead of editing directly in the planning session.",
    rules: [
      {
        id: "deep-implementation",
        when: "Multi-file feature implementation, refactors, or tricky bug fixes",
        executor: "codex",
        effort: "high",
        worktree: true,
        notes: "Use isolated git worktree when changes span multiple files.",
      },
      {
        id: "quick-edit",
        when: "Small targeted edits or low-risk follow-up fixes",
        executor: "codex",
        effort: "medium",
      },
      {
        id: "exploration-and-audit",
        when: "Read-only codebase exploration, diagnostics, or architecture second opinions",
        executor: "antigravity-readonly",
        effort: "high",
        notes:
          "agy --mode plan is file-read/search-only (no Bash/shell); use codex-readonly when read-only shell commands (git, rg, tests) are required.",
      },
      {
        id: "independent-review",
        when: "Independent diff review before committing or opening a PR",
        executor: "codex-readonly",
        effort: "high",
      },
    ],
  };
}

export function getDefaultConfig(): MarshaiConfig {
  return {
    version: 1,
    defaultExecutor: "codex",
    defaultWaitMs: 30_000,
    defaultTimeoutMs: 0,
    strategy: DEFAULT_STRATEGY_NAME,
    executors: {
      codex: {
        adapter: "codex",
        enabled: true,
        command: "codex",
        role: "Deterministic implementation & test runner",
        tags: ["implementation", "refactor", "tests", "worktree"],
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
        role: "Read-only reviewer & diagnostics",
        tags: ["review", "audit", "readonly"],
        sandbox: "read-only",
        useOutputSchema: true,
        skipGitRepoCheck: false,
        description:
          "Read-only Codex CLI profile for inspection, audits, and reviews (supports read-only shell commands like git/rg/tests)",
      },
      claude: {
        adapter: "claude",
        enabled: true,
        command: "claude",
        role: "Structured reasoning & codebase edits",
        tags: ["implementation", "architecture", "worktree"],
        sandbox: "workspace-write",
        useOutputSchema: true,
        description:
          "Claude Code CLI executor (--permission-mode auto, structured JSON result)",
      },
      "claude-readonly": {
        adapter: "claude",
        enabled: true,
        command: "claude",
        role: "Read-only architecture & diff reviewer (file-read/search only)",
        tags: ["review", "audit", "readonly"],
        sandbox: "read-only",
        useOutputSchema: true,
        description:
          "Read-only Claude Code CLI profile (plan mode: file-read/search only in headless runs, no unapproved Bash/shell; use codex-readonly when shell commands are needed)",
      },
      antigravity: {
        adapter: "antigravity",
        enabled: true,
        command: "agy",
        role: "Multimodal & fast repository execution",
        tags: ["implementation", "ui", "fast"],
        sandbox: "workspace-write",
        useOutputSchema: true,
        description:
          "Antigravity CLI executor (--mode auto --sandbox, structured JSON result)",
      },
      "antigravity-readonly": {
        adapter: "antigravity",
        enabled: true,
        command: "agy",
        role: "Read-only large-context explorer & auditor (file-read/search only)",
        tags: ["audit", "research", "readonly"],
        sandbox: "read-only",
        useOutputSchema: true,
        description:
          "Read-only Antigravity CLI profile (agy --mode plan: file-read/search only, no Bash/shell commands; use codex-readonly when shell commands are needed)",
      },
      opencode: {
        adapter: "opencode",
        enabled: true,
        command: "opencode",
        role: "Open-provider coding agent executor",
        tags: ["implementation", "open-models", "multi-provider"],
        sandbox: "workspace-write",
        useOutputSchema: true,
        description:
          "OpenCode CLI executor (build agent, --auto on v2, JSONL event stream)",
      },
      "opencode-readonly": {
        adapter: "opencode",
        enabled: true,
        command: "opencode",
        role: "Read-only OpenCode planner & reviewer",
        tags: ["review", "audit", "readonly"],
        sandbox: "read-only",
        useOutputSchema: true,
        description:
          "Read-only OpenCode CLI profile (plan agent: no file edits; shell commands may be restricted in headless mode)",
      },
      cursor: {
        adapter: "cursor",
        enabled: true,
        command: "cursor-agent",
        role: "Cursor / Grok Build Agent workspace executor",
        tags: ["implementation", "refactor", "cursor"],
        sandbox: "workspace-write",
        useOutputSchema: true,
        description:
          "Cursor / Grok Build Agent CLI executor (sandboxed workspace-write, --permission-mode auto on grok 2.0 / --force --trust on legacy cursor-agent, stream-json)",
      },
      "cursor-readonly": {
        adapter: "cursor",
        enabled: true,
        command: "cursor-agent",
        role: "Read-only Cursor / Grok Build Agent planner & reviewer",
        tags: ["review", "audit", "readonly"],
        sandbox: "read-only",
        useOutputSchema: true,
        description:
          "Read-only Cursor / Grok Build Agent CLI profile (plan mode, stream-json: no file edits; shell commands restricted)",
      },
    },
    policy: getDefaultPolicy(),
  };
}

// The embedding API can supply a home different from process.env. Never accept that root from config.json.
const homes = new WeakMap<ExecutorProfileConfig, string>();

function confinedDirectory(home: string, requested: string): string {
  const root = path.resolve(home);
  const target = path.resolve(root, requested);
  const rel = path.relative(root, target);
  if (!requested.trim() || requested.includes("\0") || requested.split(/[/\\]/).includes("..") ||
      !rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) {
    throw new Error("profileDir must be a dedicated directory under MARSHAI_HOME without traversal.");
  }
  let dir = root;
  for (const part of ["", ...rel.split(path.sep)]) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) break;
    if (!stat.isDirectory() || fs.realpathSync.native(dir) !== dir) {
      throw new Error("Unsafe profileDir directory or symlink under MARSHAI_HOME.");
    }
  }
  return target;
}

function bindProfiles(config: MarshaiConfig, home: string): MarshaiConfig {
  const roots: string[] = [];
  for (const [name, profile] of Object.entries(config.executors)) {
    if (profile.trustProfile !== "isolated-app") {
      if (profile.profileDir !== undefined || profile.envAllowlist || profile.mcpServers) {
        throw new Error("profileDir, envAllowlist and mcpServers require trustProfile=isolated-app.");
      }
      continue;
    }
    if (!name.trim() || /[/\\\0]/.test(name) || name === "." || name === "..") {
      throw new Error("Unsafe isolated executor name.");
    }
    // Only MarshAI can authorize a native continuation. Operator-supplied flags apply to fresh runs too.
    if (profile.adapter !== "custom" && [profile.extraArgs, profile.acpReadOnlyArgs].some(args => args?.some(arg =>
      /^--(?:continue|resume|session|session-id|conversation|fork-session|last)(?:=|$)/.test(arg) ||
      (profile.adapter !== "codex" && /^-[cr]/.test(arg)) ||
      (profile.adapter === "opencode" && arg.startsWith("-s")) ||
      (profile.adapter === "codex" && arg === "resume")
    ))) throw new Error("Isolated profiles cannot specify native session selectors in arguments.");
    profile.profileDir = confinedDirectory(home, profile.profileDir ?? path.join("profiles", name));
    const root = profile.profileDir.normalize("NFC").toLowerCase() + path.sep;
    if (roots.some(previous => root.startsWith(previous) || previous.startsWith(root))) {
      throw new Error("Isolated executor profileDir directories must not overlap.");
    }
    roots.push(root);
    homes.set(profile, home);
  }
  return config;
}

export function isolationConfig(profile: ExecutorProfileConfig): IsolatedAppConfig {
  if (profile.trustProfile !== "isolated-app" || !profile.profileDir) throw new Error("Missing isolated profileDir.");
  return {
    profileDir: confinedDirectory(homes.get(profile) ?? getMarshaiHome(), profile.profileDir),
    envAllowlist: profile.envAllowlist, disableGlobalMcp: true, allowHostAuthFallback: false,
  };
}

export function loadConfig(configPath = getConfigPath(), home = getMarshaiHome()): MarshaiConfig {
  if (!fs.existsSync(configPath)) {
    return getDefaultConfig();
  }
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  return bindProfiles(MarshaiConfigSchema.parse(parsed), home);
}

export function saveConfig(
  config: MarshaiConfig,
  configPath = getConfigPath()
): void {
  const validated = MarshaiConfigSchema.parse(config);
  bindProfiles(structuredClone(validated), getMarshaiHome());
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
}

/** Resolves the configured active strategy name, defaulting to "edd" for legacy configs. */
export function resolveActiveStrategy(config: MarshaiConfig): string {
  return config.strategy ?? DEFAULT_STRATEGY_NAME;
}

/** Initializes the default config file if missing or when force is true. */
export function initConfig(
  force = false,
  configPath = getConfigPath(),
  defaultExecutor?: string,
  strategy?: string
): { configPath: string; created: boolean; config: MarshaiConfig } {
  if (strategy !== undefined) {
    assertValidStrategyName(strategy);
  }
  if (fs.existsSync(configPath) && !force) {
    const existing = loadConfig(configPath);
    let dirty = false;
    if (defaultExecutor) {
      resolveExecutorProfile(existing, defaultExecutor);
      if (existing.defaultExecutor !== defaultExecutor) {
        existing.defaultExecutor = defaultExecutor;
        dirty = true;
      }
    }
    if (strategy !== undefined && existing.strategy !== strategy) {
      existing.strategy = strategy;
      dirty = true;
    }
    if (dirty) {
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
  if (strategy !== undefined) {
    config.strategy = strategy;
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

/** Inserts or updates a routing rule after validating its target executor exists. */
export function upsertRoutingRule(
  config: MarshaiConfig,
  rule: RoutingRule
): MarshaiConfig {
  if (!config.executors[rule.executor]) {
    const available = Object.keys(config.executors).join(", ");
    throw new Error(
      `Routing rule "${rule.id}" targets unknown executor "${rule.executor}". Configured: ${available || "none"}`
    );
  }
  const validatedRule = RoutingRuleSchema.parse(rule);
  const currentPolicy: RoutingPolicyConfig = config.policy ?? {
    allowSelfDelegation: true,
    rules: [],
  };
  const nextRules = [...currentPolicy.rules];
  const idx = nextRules.findIndex((r) => r.id === validatedRule.id);
  if (idx >= 0) {
    nextRules[idx] = validatedRule;
  } else {
    nextRules.push(validatedRule);
  }
  return {
    ...config,
    policy: {
      ...currentPolicy,
      rules: nextRules,
    },
  };
}

export function removeRoutingRule(
  config: MarshaiConfig,
  id: string
): { config: MarshaiConfig; removed: boolean } {
  const currentPolicy = config.policy;
  if (!currentPolicy) {
    return { config, removed: false };
  }
  const nextRules = currentPolicy.rules.filter((r) => r.id !== id);
  return {
    config: {
      ...config,
      policy: {
        ...currentPolicy,
        rules: nextRules,
      },
    },
    removed: nextRules.length !== currentPolicy.rules.length,
  };
}
