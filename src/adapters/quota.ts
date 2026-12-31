import { createHash } from "node:crypto";
import {
  getBuiltinAdapter,
  probeQuota as exogentProbeQuota,
  type AdapterProfile,
  type QuotaProbeKind,
  type QuotaProbeOptions,
  type QuotaProbeResult,
} from "exogent/adapters";
import { isolationConfig } from "../config.js";
import { accountScope, isGrokBuildCommand, prepareAccount } from "../isolation.js";
import type { AdapterKind, ExecutorProfileConfig } from "../types.js";
import { buildEnv, resolveAdapterCommand } from "./cli.js";

export const DEFAULT_QUOTA_PROBE_TIMEOUT_MS = 10_000;

export type QuotaProbeFn = (
  adapterOrKind: string,
  profile?: AdapterProfile,
  options?: QuotaProbeOptions
) => Promise<QuotaProbeResult>;

export interface ExecutorQuotaEntry {
  key: string;
  adapter: AdapterKind;
  display_name: string;
  command: string;
  isolated: boolean;
  executors: string[];
  result: QuotaProbeResult;
}

export interface QuotaSummary {
  total: number;
  ok: number;
  exhausted: number;
  warning: number;
  needs_auth: number;
  unavailable: number;
  worst_used_percent: number | null;
}

export interface ProbeQuotasOptions {
  timeoutMs?: number;
  probeQuotaFn?: QuotaProbeFn;
  days?: number;
}

export interface ProbeQuotasResult {
  entries: ExecutorQuotaEntry[];
  summary: QuotaSummary;
}

type BuiltinQuotaKind = Exclude<AdapterKind, "custom" | "acp">;

function isBuiltinQuotaKind(kind: AdapterKind): kind is BuiltinQuotaKind {
  return kind !== "custom" && kind !== "acp";
}

function defaultQuotaKind(adapter: AdapterKind): QuotaProbeKind {
  switch (adapter) {
    case "claude":
      return "plan_only";
    case "opencode":
      return "usage_stats";
    case "custom":
    case "acp":
      return "unsupported";
    default:
      return "quota";
  }
}

function sortedEnvEntries(env?: Record<string, string>): Array<[string, string]> {
  if (!env) return [];
  return Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function allocateQuotaKey(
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

function deriveDisplayName(
  adapter: AdapterKind,
  resolvedCommand: string,
  executors: readonly string[],
  env?: NodeJS.ProcessEnv
): string {
  switch (adapter) {
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "claude":
      return "Claude Code";
    case "opencode":
      return "OpenCode";
    case "cursor":
      return isGrokBuildCommand(resolvedCommand, env) ? "Grok Build" : "Cursor";
    case "custom":
      return executors[0] ?? "Custom";
    case "acp":
      return executors[0] ?? "ACP";
  }
}

function clampRoundPercent(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  const rounded = Math.round(clamped * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function computeQuotaSummary(entries: readonly ExecutorQuotaEntry[]): QuotaSummary {
  let ok = 0;
  let exhausted = 0;
  let warning = 0;
  let needsAuth = 0;
  let unavailable = 0;
  let worstUsed: number | null = null;

  for (const entry of entries) {
    const { result } = entry;
    if (result.status === "ok") {
      ok += 1;
      if (result.kind === "quota") {
        let maxUsed: number | undefined;
        let windowExhausted = false;
        let windowNonExhausted = false;
        for (const win of result.windows) {
          const hasRem =
            typeof win.remainingPercent === "number" && Number.isFinite(win.remainingPercent);
          const hasUsed =
            typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent);

          let usedPct: number | undefined;
          if (hasUsed) {
            usedPct = clampRoundPercent(win.usedPercent!);
          } else if (hasRem) {
            usedPct = clampRoundPercent(100 - win.remainingPercent!);
          }

          let thisWindowExhausted = false;
          if (hasRem && win.remainingPercent! <= 0) {
            thisWindowExhausted = true;
            usedPct = usedPct === undefined ? 100 : Math.max(usedPct, 100);
          }
          if (usedPct !== undefined) {
            if (usedPct >= 100) {
              thisWindowExhausted = true;
            }
            maxUsed = maxUsed === undefined ? usedPct : Math.max(maxUsed, usedPct);
          }
          if (thisWindowExhausted) {
            windowExhausted = true;
          } else if (usedPct !== undefined) {
            windowNonExhausted = true;
          }
        }

        if (maxUsed !== undefined) {
          worstUsed = worstUsed === null ? maxUsed : Math.max(worstUsed, maxUsed);
        }

        const isExhausted =
          result.exhausted === true ||
          (result.exhausted === undefined && windowExhausted) ||
          (result.exhausted === false && windowExhausted && windowNonExhausted);
        if (isExhausted) {
          exhausted += 1;
        } else if (maxUsed !== undefined && maxUsed >= 80) {
          warning += 1;
        }
      }
    } else if (result.status === "needs_auth") {
      needsAuth += 1;
    } else if (result.status === "unavailable" || result.status === "error") {
      unavailable += 1;
    }
  }

  return {
    total: entries.length,
    ok,
    exhausted,
    warning,
    needs_auth: needsAuth,
    unavailable,
    worst_used_percent: worstUsed,
  };
}

interface QuotaProbeTask {
  key: string;
  adapter: AdapterKind;
  profile: ExecutorProfileConfig;
  resolvedCommand: string;
  resolvedEnv?: NodeJS.ProcessEnv;
  skipCommandOverride: boolean;
  isolated: boolean;
  executors: string[];
  preflightError?: string;
}

async function runSingleQuotaProbe(
  task: QuotaProbeTask,
  timeoutMs: number,
  probeQuotaFn: QuotaProbeFn,
  days?: number
): Promise<ExecutorQuotaEntry> {
  const checkedAt = new Date().toISOString();

  if (!isBuiltinQuotaKind(task.adapter)) {
    return {
      key: task.key,
      adapter: task.adapter,
      display_name: deriveDisplayName(task.adapter, task.resolvedCommand, task.executors, task.resolvedEnv),
      command: task.resolvedCommand,
      isolated: task.isolated,
      executors: [...task.executors],
      result: {
        adapter: task.adapter,
        status: "unsupported",
        kind: "unsupported",
        checkedAt,
        windows: [],
        note: `Adapter "${task.adapter}" does not support quota probing.`,
      },
    };
  }

  if (task.preflightError) {
    return {
      key: task.key,
      adapter: task.adapter,
      display_name: deriveDisplayName(task.adapter, task.resolvedCommand, task.executors, task.resolvedEnv),
      command: task.resolvedCommand,
      isolated: task.isolated,
      executors: [...task.executors],
      result: {
        adapter: task.adapter,
        status: "error",
        kind: defaultQuotaKind(task.adapter),
        checkedAt,
        windows: [],
        error: task.preflightError,
      },
    };
  }

  let command = task.resolvedCommand;
  let effectiveEnv = task.resolvedEnv;
  try {
    let probeOptions: QuotaProbeOptions = {
      timeoutMs,
      ...(days !== undefined ? { days } : {}),
    };
    let preScope: string | undefined;

    if (task.isolated) {
      const prepared = prepareAccount(task.profile);
      effectiveEnv = prepared.env;
      preScope = accountScope(task.profile);
      command = resolveAdapterCommand(task.adapter, task.profile, prepared.env, false);
      probeOptions = {
        timeoutMs,
        ...(days !== undefined ? { days } : {}),
        isolation: isolationConfig(task.profile),
      };
    }

    const adapterProfile: AdapterProfile = {
      ...(task.skipCommandOverride ? {} : { command }),
      ...(task.profile.env ? { env: task.profile.env } : {}),
    };

    const result = await probeQuotaFn(task.adapter, adapterProfile, probeOptions);

    if (task.isolated && preScope !== accountScope(task.profile)) {
      return {
        key: task.key,
        adapter: task.adapter,
        display_name: deriveDisplayName(task.adapter, command, task.executors, effectiveEnv),
        command,
        isolated: task.isolated,
        executors: [...task.executors],
        result: {
          adapter: task.adapter,
          status: "error",
          kind: defaultQuotaKind(task.adapter),
          checkedAt: new Date().toISOString(),
          windows: [],
          error: "Account changed during quota probe.",
        },
      };
    }

    return {
      key: task.key,
      adapter: task.adapter,
      display_name: deriveDisplayName(task.adapter, command, task.executors, effectiveEnv),
      command,
      isolated: task.isolated,
      executors: [...task.executors],
      result,
    };
  } catch (error) {
    return {
      key: task.key,
      adapter: task.adapter,
      display_name: deriveDisplayName(task.adapter, command, task.executors, effectiveEnv),
      command,
      isolated: task.isolated,
      executors: [...task.executors],
      result: {
        adapter: task.adapter,
        status: "error",
        kind: defaultQuotaKind(task.adapter),
        checkedAt: new Date().toISOString(),
        windows: [],
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Probes live subscription quota and usage telemetry across configured executor
 * profiles via Exogent, deduplicating paired profiles (e.g. codex + codex-readonly)
 * by adapter, resolved command, trust profile, and isolated-account / env fingerprint.
 * Always fails soft per unique account so one failing provider never rejects the batch.
 */
export async function probeQuotasForProfiles(
  executors: Record<string, ExecutorProfileConfig>,
  options?: ProbeQuotasOptions
): Promise<ProbeQuotasResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_QUOTA_PROBE_TIMEOUT_MS;
  const probeQuotaFn = options?.probeQuotaFn ?? exogentProbeQuota;
  const days = options?.days;

  const fingerprintToTask = new Map<string, QuotaProbeTask>();
  const usedKeys = new Set<string>();
  const tasks: QuotaProbeTask[] = [];

  for (const [name, profile] of Object.entries(executors)) {
    if (profile.enabled === false) {
      continue;
    }
    const isolated = profile.trustProfile === "isolated-app";
    let resolvedCommand = profile.command;
    let resolvedEnv: NodeJS.ProcessEnv | undefined;
    let skipCommandOverride = false;
    let fingerprint: string;
    let preflightError: string | undefined;

    let envEntries: Array<[string, string]> = [];
    if (!isBuiltinQuotaKind(profile.adapter)) {
      let isolationKey: unknown = null;
      try {
        envEntries = sortedEnvEntries(profile.env);
        if (isolated) {
          isolationKey = profile.profileDir ?? name;
          isolationKey = isolationConfig(profile);
        }
      } catch (error) {
        preflightError = error instanceof Error ? error.message : String(error);
      }
      fingerprint = sha256([
        profile.adapter,
        name,
        profile.command,
        profile.runArgs ?? null,
        isolated ? "isolated-app" : "host-workspace",
        isolationKey,
        envEntries,
        preflightError ? ["preflightError", name] : null,
      ]);
    } else if (isolated) {
      let isolationKey: unknown = profile.profileDir ?? name;
      try {
        envEntries = sortedEnvEntries(profile.env);
        const builtin = getBuiltinAdapter(profile.adapter);
        skipCommandOverride = profile.command === builtin.command && Boolean(builtin.resolveCommand);
        isolationKey = isolationConfig(profile);
      } catch (error) {
        preflightError = error instanceof Error ? error.message : String(error);
      }
      fingerprint = sha256([
        profile.adapter,
        profile.command,
        "isolated-app",
        isolationKey,
        envEntries,
        preflightError ? ["preflightError", name] : null,
      ]);
    } else {
      try {
        envEntries = sortedEnvEntries(profile.env);
        const env = buildEnv(profile);
        resolvedEnv = env;
        const builtin = getBuiltinAdapter(profile.adapter);
        resolvedCommand = resolveAdapterCommand(profile.adapter, profile, env, false);
        skipCommandOverride = profile.command === builtin.command && Boolean(builtin.resolveCommand);
      } catch (error) {
        preflightError = error instanceof Error ? error.message : String(error);
      }
      fingerprint = sha256([
        profile.adapter,
        resolvedCommand,
        "host-workspace",
        envEntries,
        preflightError ? ["preflightError", name] : null,
      ]);
    }

    const existing = fingerprintToTask.get(fingerprint);
    if (existing) {
      existing.executors.push(name);
      continue;
    }

    const key = allocateQuotaKey(usedKeys, profile.adapter, name, isolated);
    const task: QuotaProbeTask = {
      key,
      adapter: profile.adapter,
      profile,
      resolvedCommand,
      resolvedEnv,
      skipCommandOverride,
      isolated,
      executors: [name],
      preflightError,
    };
    fingerprintToTask.set(fingerprint, task);
    tasks.push(task);
  }

  const entries = await Promise.all(
    tasks.map((task) => runSingleQuotaProbe(task, timeoutMs, probeQuotaFn, days))
  );

  return {
    entries,
    summary: computeQuotaSummary(entries),
  };
}
