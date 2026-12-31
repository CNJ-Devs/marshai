import { createHash } from "node:crypto";
import {
  getBuiltinAdapter,
  listModels as exogentListModels,
  type AdapterProfile,
  type DiscoveredModel,
  type ListModelsOptions,
  type ListModelsResult,
} from "exogent/adapters";
import { isolationConfig } from "../config.js";
import { accountScope, prepareAccount } from "../isolation.js";
import type { AdapterKind, ExecutorProfileConfig } from "../types.js";
import { buildEnv, resolveAdapterCommand } from "./cli.js";

export const DEFAULT_DISCOVER_MODELS_TIMEOUT_MS = 12_000;

export interface DiscoveredModelsEntry {
  adapter: AdapterKind;
  command: string;
  supported: boolean;
  models: readonly DiscoveredModel[];
  reason?: string;
}

export interface DiscoverModelsBatchResult {
  byExecutor: Record<string, string>;
  discovered: Record<string, DiscoveredModelsEntry>;
}

export type ListModelsFn = (
  adapterOrKind: string,
  profile?: AdapterProfile,
  options?: ListModelsOptions
) => Promise<ListModelsResult>;

export interface DiscoverModelsOptions {
  timeoutMs?: number;
  listModelsFn?: ListModelsFn;
}

type BuiltinDiscoverableKind = Exclude<AdapterKind, "custom" | "acp">;

function isBuiltinDiscoverable(kind: AdapterKind): kind is BuiltinDiscoverableKind {
  return kind !== "custom" && kind !== "acp";
}

function sortedEnvEntries(env?: Record<string, string>): Array<[string, string]> {
  if (!env) return [];
  return Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function allocateModelsKey(
  usedKeys: Set<string>,
  adapter: AdapterKind,
  executorName: string,
  preferScoped: boolean
): string {
  const base = preferScoped ? `${adapter}:${executorName}` : adapter;
  if (!usedKeys.has(base)) {
    usedKeys.add(base);
    return base;
  }
  const scoped = `${adapter}:${executorName}`;
  if (!usedKeys.has(scoped)) {
    usedKeys.add(scoped);
    return scoped;
  }
  let idx = 2;
  while (usedKeys.has(`${scoped}#${idx}`)) {
    idx += 1;
  }
  const unique = `${scoped}#${idx}`;
  usedKeys.add(unique);
  return unique;
}

interface DiscoveryTask {
  key: string;
  adapter: AdapterKind;
  profile: ExecutorProfileConfig;
  resolvedCommand: string;
  skipCommandOverride: boolean;
  isolated: boolean;
  preflightError?: string;
}

async function runSingleDiscovery(
  task: DiscoveryTask,
  timeoutMs: number,
  listModelsFn: ListModelsFn
): Promise<DiscoveredModelsEntry> {
  if (!isBuiltinDiscoverable(task.adapter)) {
    return {
      adapter: task.adapter,
      command: task.resolvedCommand,
      supported: false,
      models: [],
      reason: `Adapter "${task.adapter}" does not support dynamic model discovery.`,
    };
  }
  if (task.preflightError) {
    return {
      adapter: task.adapter,
      command: task.resolvedCommand,
      supported: true,
      models: [],
      reason: task.preflightError,
    };
  }

  let command = task.resolvedCommand;
  try {
    let options: ListModelsOptions = { timeoutMs };
    let preScope: string | undefined;

    if (task.isolated) {
      const prepared = prepareAccount(task.profile);
      preScope = accountScope(task.profile);
      command = resolveAdapterCommand(task.adapter, task.profile, prepared.env, false);
      options = { timeoutMs, isolation: isolationConfig(task.profile) };
    }

    const adapterProfile: AdapterProfile = {
      ...(task.skipCommandOverride ? {} : { command }),
      ...(task.profile.env ? { env: task.profile.env } : {}),
    };

    const result = await listModelsFn(task.adapter, adapterProfile, options);

    if (task.isolated && preScope !== accountScope(task.profile)) {
      return {
        adapter: task.adapter,
        command,
        supported: true,
        models: [],
        reason: "Account changed during model discovery.",
      };
    }

    return {
      adapter: task.adapter,
      command,
      supported: result.supported,
      models: result.models,
      ...(result.reason ? { reason: result.reason } : {}),
    };
  } catch (error) {
    return {
      adapter: task.adapter,
      command,
      supported: true,
      models: [],
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Discovers live CLI model catalogs for configured executor profiles via Exogent,
 * deduplicating probes within a call by adapter, resolved command, trust profile,
 * and isolated-account / env fingerprint so paired profiles (e.g. cursor + cursor-readonly)
 * only invoke the underlying CLI once. Always fails soft per unique source.
 */
export async function discoverModelsForProfiles(
  executors: Record<string, ExecutorProfileConfig>,
  options?: DiscoverModelsOptions
): Promise<DiscoverModelsBatchResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DISCOVER_MODELS_TIMEOUT_MS;
  const listModelsFn = options?.listModelsFn ?? exogentListModels;

  const byExecutor: Record<string, string> = {};
  const fingerprintToKey = new Map<string, string>();
  const usedKeys = new Set<string>();
  const tasks: DiscoveryTask[] = [];

  for (const [name, profile] of Object.entries(executors)) {
    if (profile.enabled === false) {
      continue;
    }
    const isolated = profile.trustProfile === "isolated-app";
    let resolvedCommand = profile.command;
    let skipCommandOverride = false;
    let fingerprint: string;
    let preflightError: string | undefined;

    if (!isBuiltinDiscoverable(profile.adapter)) {
      fingerprint = sha256([profile.adapter, profile.command, isolated ? "isolated-app" : "host-workspace"]);
    } else if (isolated) {
      const builtin = getBuiltinAdapter(profile.adapter);
      skipCommandOverride = profile.command === builtin.command && Boolean(builtin.resolveCommand);
      let isolationKey: unknown = profile.profileDir ?? name;
      try {
        isolationKey = isolationConfig(profile);
      } catch (error) {
        preflightError = error instanceof Error ? error.message : String(error);
      }
      fingerprint = sha256([
        profile.adapter,
        profile.command,
        "isolated-app",
        isolationKey,
        sortedEnvEntries(profile.env),
      ]);
    } else {
      const env = buildEnv(profile);
      const builtin = getBuiltinAdapter(profile.adapter);
      resolvedCommand = resolveAdapterCommand(profile.adapter, profile, env, false);
      skipCommandOverride = profile.command === builtin.command && Boolean(builtin.resolveCommand);
      fingerprint = sha256([
        profile.adapter,
        resolvedCommand,
        "host-workspace",
        sortedEnvEntries(profile.env),
      ]);
    }

    const existingKey = fingerprintToKey.get(fingerprint);
    if (existingKey) {
      byExecutor[name] = existingKey;
      continue;
    }

    const key = allocateModelsKey(usedKeys, profile.adapter, name, isolated);
    fingerprintToKey.set(fingerprint, key);
    byExecutor[name] = key;
    tasks.push({
      key,
      adapter: profile.adapter,
      profile,
      resolvedCommand,
      skipCommandOverride,
      isolated,
      preflightError,
    });
  }

  const results = await Promise.all(
    tasks.map(async (task) => [task.key, await runSingleDiscovery(task, timeoutMs, listModelsFn)] as const)
  );

  const discovered: Record<string, DiscoveredModelsEntry> = {};
  for (const [key, entry] of results) {
    discovered[key] = entry;
  }

  return { byExecutor, discovered };
}
