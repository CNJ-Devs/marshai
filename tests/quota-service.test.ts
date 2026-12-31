import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QuotaProbeResult } from "exogent/adapters";
import { probeQuotasForProfiles, type QuotaProbeFn } from "../src/adapters/index.js";
import { getDefaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { READ_ONLY_ANNOTATIONS } from "../src/hosts/primitives.js";
import { isGrokBuildCommand, prepareIsolatedSignIn } from "../src/isolation.js";
import { TaskRunner } from "../src/runner.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { createMarshaiServer } from "../src/server.js";
import type { ExecutorProfileConfig, SpawnFn } from "../src/types.js";
import { startDashboardHttpServer } from "../src/ui/http-server.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import { createTempTracker } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  cleanupTempDirs();
});

function httpGetJson(
  port: number,
  reqPath: string,
  extraHeaders?: Record<string, string>
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers: {
          Host: `127.0.0.1:${port}`,
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(text) as Record<string, unknown>,
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 515151;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(): boolean {
    this.stdout.end();
    this.stderr.end();
    this.emit("close", 0);
    return true;
  }
}

function makeQuotaResult(
  adapter: string,
  overrides: Partial<QuotaProbeResult> = {}
): QuotaProbeResult {
  return {
    adapter,
    status: "ok",
    kind: "quota",
    checkedAt: "2026-12-31T12:00:00.000Z",
    windows: [
      { id: "5h", label: "5-hour limit", usedPercent: 25, remainingPercent: 75 },
    ],
    ...overrides,
  };
}

describe("Backend Quota Probing (probeQuotasForProfiles)", () => {
  it("deduplicates paired profiles, skips disabled profiles, separates isolated accounts and env overrides, and derives Grok Build vs Cursor names", async () => {
    const home = fs.realpathSync.native(makeTempDir("marshai-quota-dedup-"));
    vi.stubEnv("MARSHAI_HOME", home);

    const cfg = getDefaultConfig();
    const executors: Record<string, ExecutorProfileConfig> = {
      codex: { ...cfg.executors.codex!, command: "/bin/codex" },
      "codex-readonly": { ...cfg.executors["codex-readonly"]!, command: "/bin/codex" },
      "codex-work": {
        adapter: "codex",
        enabled: true,
        command: "/bin/codex",
        trustProfile: "isolated-app",
        profileDir: path.join(home, "profiles", "codex-work"),
      },
      "codex-alt-env": {
        adapter: "codex",
        enabled: true,
        command: "/bin/codex",
        env: { CODEX_HOME: "/tmp/alt-codex-home", SECRET_TOKEN: "never-leak-me" },
      },
      cursor: {
        adapter: "cursor",
        enabled: true,
        command: "/usr/local/bin/cursor-agent",
      },
      "cursor-readonly": {
        adapter: "cursor",
        enabled: true,
        command: "/usr/local/bin/cursor-agent",
        sandbox: "read-only",
      },
      grok: {
        adapter: "cursor",
        enabled: true,
        command: "/usr/local/bin/grok-build.cmd",
      },
      "grok-short": {
        adapter: "cursor",
        enabled: true,
        command: "/opt/bin/grok.exe",
      },
      antigravity: {
        adapter: "antigravity",
        enabled: true,
        command: "/bin/agy",
      },
      "antigravity-readonly": {
        adapter: "antigravity",
        enabled: true,
        command: "/bin/agy",
        sandbox: "read-only",
      },
      claude: {
        adapter: "claude",
        enabled: true,
        command: "/bin/claude",
      },
      opencode: {
        adapter: "opencode",
        enabled: true,
        command: "/bin/opencode",
      },
      disabled: {
        adapter: "codex",
        enabled: false,
        command: "/bin/disabled-codex",
      },
      "my-custom": {
        adapter: "custom",
        enabled: true,
        command: "echo",
        runArgs: ["{{prompt}}"],
      },
      "my-acp": {
        adapter: "acp",
        enabled: true,
        command: "acp-agent",
      },
    };

    const calls: Array<{ adapter: string; command?: string; hasIsolation: boolean }> = [];
    const probeQuotaFn: QuotaProbeFn = async (adapter, profile, options) => {
      calls.push({
        adapter,
        command: profile?.command,
        hasIsolation: Boolean(options?.isolation),
      });
      if (adapter === "claude") {
        return makeQuotaResult("claude", {
          kind: "plan_only",
          plan: "Max",
          windows: [],
          note: "Claude CLI exposes subscription plan only.",
        });
      }
      if (adapter === "opencode") {
        return makeQuotaResult("opencode", {
          kind: "usage_stats",
          windows: [],
          usageStats: { periodDays: 7, sessions: 5, prompts: 42 },
        });
      }
      return makeQuotaResult(adapter, { plan: "Pro" });
    };

    const res = await probeQuotasForProfiles(executors, { probeQuotaFn, timeoutMs: 4000, days: 7 });

    // 9 builtin unique sources (codex, codex-work, codex-alt-env, cursor, grok, grok-short, antigravity, claude, opencode)
    // custom + acp do not invoke probeQuotaFn; disabled is skipped completely.
    expect(calls).toHaveLength(9);
    expect(calls.filter((c) => c.adapter === "codex")).toHaveLength(3);
    expect(calls.filter((c) => c.adapter === "cursor")).toHaveLength(3);
    expect(calls.filter((c) => c.adapter === "antigravity")).toHaveLength(1);

    const byKey = new Map(res.entries.map((e) => [e.key, e]));
    expect(byKey.get("codex")).toMatchObject({
      display_name: "Codex",
      isolated: false,
      executors: ["codex", "codex-readonly"],
    });
    expect(byKey.get("codex:codex-work")).toMatchObject({
      display_name: "Codex",
      isolated: true,
      executors: ["codex-work"],
    });
    expect(byKey.get("codex:codex-alt-env")).toMatchObject({
      display_name: "Codex",
      isolated: false,
      executors: ["codex-alt-env"],
    });
    expect(byKey.get("cursor")).toMatchObject({
      display_name: "Cursor",
      executors: ["cursor", "cursor-readonly"],
    });
    expect(byKey.get("cursor:grok")).toMatchObject({
      display_name: "Grok Build",
      executors: ["grok"],
    });
    expect(byKey.get("cursor:grok-short")).toMatchObject({
      display_name: "Grok Build",
      executors: ["grok-short"],
    });
    expect(byKey.get("antigravity")).toMatchObject({
      display_name: "Antigravity",
      executors: ["antigravity", "antigravity-readonly"],
    });
    expect(byKey.get("claude")).toMatchObject({ display_name: "Claude Code" });
    expect(byKey.get("opencode")).toMatchObject({ display_name: "OpenCode" });
    expect(byKey.get("custom")).toMatchObject({
      display_name: "my-custom",
      executors: ["my-custom"],
      result: { status: "unsupported", kind: "unsupported", windows: [] },
    });
    expect(byKey.get("acp")).toMatchObject({
      display_name: "my-acp",
      executors: ["my-acp"],
      result: { status: "unsupported", kind: "unsupported", windows: [] },
    });
    expect(res.entries.some((e) => e.executors.includes("disabled"))).toBe(false);

    // Secrets from profile.env must never be serialized into entries.
    expect(JSON.stringify(res)).not.toContain("never-leak-me");
  });

  it("detects isolated-app account scope shifts mid-probe and fails soft on throwing adapters", async () => {
    const home = fs.realpathSync.native(makeTempDir("marshai-quota-iso-"));
    vi.stubEnv("MARSHAI_HOME", home);

    const cfg = {
      ...getDefaultConfig(),
      defaultExecutor: "codex-iso",
      executors: {
        "codex-iso": {
          adapter: "codex" as const,
          enabled: true,
          command: "/bin/codex",
          trustProfile: "isolated-app" as const,
        },
        "codex-pending": {
          adapter: "codex" as const,
          enabled: true,
          command: "/bin/codex",
          trustProfile: "isolated-app" as const,
        },
        "opencode-boom": {
          adapter: "opencode" as const,
          enabled: true,
          command: "/bin/opencode",
        },
        "antigravity-ok": {
          adapter: "antigravity" as const,
          enabled: true,
          command: "/bin/agy",
        },
      },
    };
    const configPath = path.join(home, "config.json");
    saveConfig(cfg, configPath);
    const loaded = loadConfig(configPath, home);

    const pendingLogin = prepareIsolatedSignIn(loaded.executors["codex-pending"]!);
    const probeQuotaFn: QuotaProbeFn = async (adapter) => {
      if (adapter === "codex") {
        // Simulate account scope changing mid-probe (a sign-in completed concurrently).
        prepareIsolatedSignIn(loaded.executors["codex-iso"]!).finish();
        return makeQuotaResult("codex");
      }
      if (adapter === "opencode") {
        throw new Error("Simulated CLI crash");
      }
      return makeQuotaResult("antigravity");
    };

    try {
      const res = await probeQuotasForProfiles(loaded.executors, { probeQuotaFn });
      const byKey = new Map(res.entries.map((e) => [e.key, e]));
      expect(byKey.get("codex:codex-iso")?.result).toMatchObject({
        status: "error",
        error: "Account changed during quota probe.",
        windows: [],
      });
      expect(byKey.get("codex:codex-pending")?.result).toMatchObject({
        status: "error",
        error: expect.stringContaining("sign-in is pending"),
        windows: [],
      });
      expect(byKey.get("opencode")?.result).toMatchObject({
        status: "error",
        kind: "usage_stats",
        error: "Simulated CLI crash",
      });
      expect(byKey.get("antigravity")?.result).toMatchObject({
        status: "ok",
        kind: "quota",
      });
      expect(res.summary).toEqual({
        total: 4,
        ok: 1,
        exhausted: 0,
        warning: 0,
        needs_auth: 0,
        unavailable: 3,
        worst_used_percent: 25,
      });
    } finally {
      pendingLogin.finish();
    }
  });

  it("computes accurate QuotaSummary across ok, warning (>=80%), exhausted, needs_auth, unavailable, error, and unsupported", async () => {
    const executors: Record<string, ExecutorProfileConfig> = {
      a: { adapter: "codex", enabled: true, command: "/bin/codex-a" },
      b: { adapter: "codex", enabled: true, command: "/bin/codex-b" },
      c: { adapter: "antigravity", enabled: true, command: "/bin/agy-c" },
      d: { adapter: "cursor", enabled: true, command: "/bin/cursor-d" },
      e: { adapter: "claude", enabled: true, command: "/bin/claude-e" },
      f: { adapter: "opencode", enabled: true, command: "/bin/opencode-f" },
      g: { adapter: "codex", enabled: true, command: "/bin/codex-g" },
      h: { adapter: "custom", enabled: true, command: "echo" },
    };

    const probeQuotaFn: QuotaProbeFn = async (adapter, profile) => {
      switch (profile?.command) {
        case "/bin/codex-a":
          // Healthy (40% used)
          return makeQuotaResult(adapter, {
            windows: [{ id: "5h", label: "5h", remainingPercent: 60 }],
          });
        case "/bin/codex-b":
          // Warning (>= 80% used via remainingPercent=15 -> 85% used)
          return makeQuotaResult(adapter, {
            windows: [{ id: "wk", label: "Weekly", remainingPercent: 15 }],
          });
        case "/bin/agy-c":
          // Exhausted (remainingPercent === 0)
          return makeQuotaResult(adapter, {
            windows: [
              { id: "g1", label: "Gemini", remainingPercent: 50 },
              { id: "c1", label: "Claude", remainingPercent: 0 },
            ],
          });
        case "/bin/cursor-d":
          // Exhausted via explicit flag + usedPercent 100
          return makeQuotaResult(adapter, {
            exhausted: true,
            windows: [{ id: "m1", label: "Monthly", usedPercent: 100 }],
          });
        case "/bin/claude-e":
          return {
            adapter,
            status: "needs_auth",
            kind: "plan_only",
            checkedAt: "2026-12-31T12:00:00.000Z",
            windows: [],
            error: "Run claude login",
          };
        case "/bin/opencode-f":
          return {
            adapter,
            status: "unavailable",
            kind: "usage_stats",
            checkedAt: "2026-12-31T12:00:00.000Z",
            windows: [],
            error: "opencode not installed",
          };
        default:
          return {
            adapter,
            status: "error",
            kind: "quota",
            checkedAt: "2026-12-31T12:00:00.000Z",
            windows: [],
            error: "Malformed JSON",
          };
      }
    };

    const { summary } = await probeQuotasForProfiles(executors, { probeQuotaFn });
    expect(summary).toEqual({
      total: 8,
      ok: 4,
      exhausted: 2,
      warning: 1,
      needs_auth: 1,
      unavailable: 2,
      worst_used_percent: 100,
    });
  });

  it("isolates host-workspace preflight errors per profile without rejecting sibling providers (P2-1)", async () => {
    const brokenProfile: ExecutorProfileConfig = {
      adapter: "cursor",
      enabled: true,
      command: "/bin/cursor-agent",
    };
    Object.defineProperty(brokenProfile, "env", {
      enumerable: true,
      get() {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
    });

    const probeQuotaFn = vi.fn<QuotaProbeFn>(async (adapter) => makeQuotaResult(adapter));
    const res = await probeQuotasForProfiles(
      {
        broken: brokenProfile,
        codex: { adapter: "codex", enabled: true, command: "/bin/codex" },
      },
      { probeQuotaFn }
    );

    expect(probeQuotaFn).toHaveBeenCalledTimes(1);
    const byKey = new Map(res.entries.map((e) => [e.key, e]));
    expect(byKey.get("cursor")?.result).toMatchObject({
      status: "error",
      error: "EACCES: permission denied",
      windows: [],
    });
    expect(byKey.get("codex")?.result).toMatchObject({
      status: "ok",
      kind: "quota",
    });
    expect(res.summary).toMatchObject({ total: 2, ok: 1, unavailable: 1 });
  });

  it("detects Grok Build via symlink realpath and grokbuild binary while staying hermetic on custom PATH (P2-5)", async () => {
    const tmp = fs.realpathSync.native(makeTempDir("marshai-grok-realpath-"));
    const grokStoreDir = path.join(tmp, ".grok", "bin");
    const shimBinDir = path.join(tmp, "bin");
    const plainCursorDir = path.join(tmp, "cursor-bin");
    fs.mkdirSync(grokStoreDir, { recursive: true });
    fs.mkdirSync(shimBinDir, { recursive: true });
    fs.mkdirSync(plainCursorDir, { recursive: true });

    const realGrokHost = path.join(grokStoreDir, "agent-host");
    fs.writeFileSync(realGrokHost, "#!/bin/sh\n", { mode: 0o755 });
    const symlinkedCursorAgent = path.join(shimBinDir, "cursor-agent");
    fs.symlinkSync(realGrokHost, symlinkedCursorAgent);

    // Double-symlink chain matching real Grok Build installer layout:
    // ~/.local/bin/cursor-agent -> ~/.grok/bin/agent-host -> ../downloads/agent-host-2.0.31-macos-aarch64
    const grokDownloadsDir = path.join(tmp, ".grok", "downloads");
    fs.mkdirSync(grokDownloadsDir, { recursive: true });
    const versionedHost = path.join(grokDownloadsDir, "agent-host-2.0.31-macos-aarch64");
    fs.writeFileSync(versionedHost, "#!/bin/sh\n", { mode: 0o755 });
    const intermediateLink = path.join(grokStoreDir, "agent-host-v2");
    fs.symlinkSync(path.relative(grokStoreDir, versionedHost), intermediateLink);
    const doubleSymlinkCursor = path.join(shimBinDir, "cursor-agent-v2");
    fs.symlinkSync(intermediateLink, doubleSymlinkCursor);

    const realCursorAgent = path.join(plainCursorDir, "cursor-agent");
    fs.writeFileSync(realCursorAgent, "#!/bin/sh\n", { mode: 0o755 });

    expect(isGrokBuildCommand(symlinkedCursorAgent)).toBe(true);
    expect(isGrokBuildCommand(doubleSymlinkCursor)).toBe(true);
    expect(isGrokBuildCommand("cursor-agent", { PATH: shimBinDir })).toBe(true);
    expect(isGrokBuildCommand("grokbuild", { PATH: "" })).toBe(true);
    expect(isGrokBuildCommand("/Users/grok/bin/agent", { PATH: "" })).toBe(false);
    expect(isGrokBuildCommand(realCursorAgent, { PATH: plainCursorDir })).toBe(false);

    // P2-F: Bare command name with empty PATH must not call realpathSync against CWD.
    const realpathSpy = vi.spyOn(fs.realpathSync, "native");
    try {
      expect(isGrokBuildCommand("cursor-agent", { PATH: "" })).toBe(false);
      expect(realpathSpy).not.toHaveBeenCalledWith("cursor-agent");
    } finally {
      realpathSpy.mockRestore();
    }

    // P2-A: An EACCES error from PATH statSync on Cursor must not reject the quota batch.
    const lockedDir = path.join(tmp, "locked-path-dir");
    fs.mkdirSync(lockedDir, { mode: 0o755 });
    let eaccesEnforced = false;
    try {
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        fs.chmodSync(lockedDir, 0o000);
        try {
          fs.statSync(path.join(lockedDir, "cursor-agent"), { throwIfNoEntry: false });
        } catch (err) {
          eaccesEnforced = (err as NodeJS.ErrnoException)?.code === "EACCES";
        }
      }
      expect(isGrokBuildCommand("cursor-agent", { PATH: lockedDir })).toBe(false);
      const batchProbe = vi.fn<QuotaProbeFn>(async (adapter) => makeQuotaResult(adapter));
      const eaccesRes = await probeQuotasForProfiles(
        {
          cursor: {
            adapter: "cursor",
            enabled: true,
            command: "cursor-agent",
            env: { PATH: lockedDir },
          },
          codex: {
            adapter: "codex",
            enabled: true,
            command: "/bin/codex",
          },
        },
        { probeQuotaFn: batchProbe }
      );
      expect(eaccesRes.entries).toHaveLength(2);
      const cursorEntry = eaccesRes.entries.find((e) => e.adapter === "cursor");
      const codexEntry = eaccesRes.entries.find((e) => e.adapter === "codex");
      expect(codexEntry?.result.status).toBe("ok");
      if (eaccesEnforced) {
        expect(cursorEntry?.result.status).toBe("error");
        expect(cursorEntry?.result.error).toContain("EACCES");
      } else {
        expect(cursorEntry?.result.status).toBe("ok");
      }
    } finally {
      try {
        fs.chmodSync(lockedDir, 0o755);
      } catch {
        // Ignore cleanup chmod failures on non-POSIX filesystems.
      }
    }

    const probeQuotaFn: QuotaProbeFn = async (adapter) => makeQuotaResult(adapter);
    const res = await probeQuotasForProfiles(
      {
        "cursor-via-symlink": {
          adapter: "cursor",
          enabled: true,
          command: symlinkedCursorAgent,
        },
        "cursor-via-path": {
          adapter: "cursor",
          enabled: true,
          command: "cursor-agent",
          env: { PATH: shimBinDir },
        },
        grokbuild: {
          adapter: "cursor",
          enabled: true,
          command: "/opt/bin/grokbuild",
        },
        "plain-cursor": {
          adapter: "cursor",
          enabled: true,
          command: "cursor-agent",
          env: { PATH: plainCursorDir },
        },
      },
      { probeQuotaFn }
    );

    const byExec = new Map(res.entries.map((e) => [e.executors[0]!, e]));
    expect(byExec.get("cursor-via-symlink")?.display_name).toBe("Grok Build");
    expect(byExec.get("cursor-via-path")?.display_name).toBe("Grok Build");
    expect(byExec.get("grokbuild")?.display_name).toBe("Grok Build");
    expect(byExec.get("plain-cursor")?.display_name).toBe("Cursor");
  });

  it("keeps distinct custom and isolated ACP profiles separate without merging cards (P2-6)", async () => {
    const home = fs.realpathSync.native(makeTempDir("marshai-quota-custom-acp-"));
    vi.stubEnv("MARSHAI_HOME", home);

    const probeQuotaFn = vi.fn<QuotaProbeFn>(async (adapter) => makeQuotaResult(adapter));
    const res = await probeQuotasForProfiles(
      {
        "tool-alpha": {
          adapter: "custom",
          enabled: true,
          command: "npx",
          runArgs: ["tool-alpha", "{{prompt}}"],
        },
        "tool-beta": {
          adapter: "custom",
          enabled: true,
          command: "npx",
          runArgs: ["tool-beta", "{{prompt}}"],
        },
        "acp-work": {
          adapter: "acp",
          enabled: true,
          command: "acp-cli",
          trustProfile: "isolated-app",
          profileDir: path.join(home, "profiles", "acp-work"),
        },
        "acp-personal": {
          adapter: "acp",
          enabled: true,
          command: "acp-cli",
          trustProfile: "isolated-app",
          profileDir: path.join(home, "profiles", "acp-personal"),
        },
      },
      { probeQuotaFn }
    );

    expect(probeQuotaFn).not.toHaveBeenCalled();
    expect(res.entries).toHaveLength(4);
    expect(res.entries.map((e) => e.display_name)).toEqual([
      "tool-alpha",
      "tool-beta",
      "acp-work",
      "acp-personal",
    ]);
    expect(res.entries.every((e) => e.executors.length === 1)).toBe(true);
    expect(new Set(res.entries.map((e) => e.key)).size).toBe(4);
  });
});

describe("MarshaiDashboardService.getQuotas caching, coalescing, HTTP & MCP App wiring", () => {
  it("caches within TTL, supports force bypass, coalesces concurrent probes, guards stale sequences, and invalidates on cache clear or config change", async () => {
    const home = fs.realpathSync.native(makeTempDir("marshai-quota-svc-"));
    const configPath = path.join(home, "config.json");
    const cfg = getDefaultConfig();
    cfg.executors = {
      codex: { ...cfg.executors.codex!, command: "/bin/codex" },
    };
    saveConfig(cfg, configPath);

    let probeCount = 0;
    let usedPct = 20;
    const probeQuotaFn = vi.fn<QuotaProbeFn>(async (adapter) => {
      probeCount += 1;
      return makeQuotaResult(adapter, {
        windows: [{ id: "5h", label: "5h", usedPercent: usedPct, remainingPercent: 100 - usedPct }],
      });
    });

    const service = new MarshaiDashboardService({
      marshaiHome: home,
      configPath,
      mode: "mcp",
      runtimeInfoFn: inspectServerRuntime,
      probeQuotaFn,
      quotaCacheTtlMs: 60_000,
    });

    // 1. Initial call misses cache, second call hits cache
    const first = await service.getQuotas();
    expect(first.cached).toBe(false);
    expect(first.ttl_ms).toBe(60_000);
    expect(first.summary.worst_used_percent).toBe(20);
    expect(probeCount).toBe(1);

    const second = await service.getQuotas();
    expect(second.cached).toBe(true);
    expect(second.checked_at).toBe(first.checked_at);
    expect(probeCount).toBe(1);

    // 2. force: true bypasses cache
    usedPct = 45;
    const forced = await service.getQuotas({ force: true });
    expect(forced.cached).toBe(false);
    expect(forced.summary.worst_used_percent).toBe(45);
    expect(probeCount).toBe(2);

    // 3. invalidateQuotaCache() forces next non-forced call to re-probe
    usedPct = 50;
    service.invalidateQuotaCache();
    const afterInv = await service.getQuotas();
    expect(afterInv.cached).toBe(false);
    expect(afterInv.summary.worst_used_percent).toBe(50);
    expect(probeCount).toBe(3);

    // 4. Editing config.json invalidates cache automatically via configSignature
    cfg.executors["cursor"] = {
      adapter: "cursor",
      enabled: true,
      command: "/bin/cursor-agent",
    };
    saveConfig(cfg, configPath);
    const afterCfgChange = await service.getQuotas();
    expect(afterCfgChange.cached).toBe(false);
    expect(afterCfgChange.entries).toHaveLength(2);

    // 5. Concurrent in-flight coalescing (2 simultaneous callers -> only 1 probe batch)
    service.invalidateQuotaCache();
    let releaseCoalesce!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCoalesce = resolve;
    });
    let coalesceCalls = 0;
    probeQuotaFn.mockImplementation(async (adapter) => {
      coalesceCalls += 1;
      await gate;
      return makeQuotaResult(adapter, {
        windows: [{ id: "5h", label: "5h", usedPercent: 60, remainingPercent: 40 }],
      });
    });

    const p1 = service.getQuotas();
    const p2 = service.getQuotas();
    releaseCoalesce();
    const [r1, r2] = await Promise.all([p1, p2]);
    // 2 enabled adapters (codex + cursor), probed ONCE across both simultaneous callers.
    expect(coalesceCalls).toBe(2);
    expect(r1.summary.worst_used_percent).toBe(60);
    expect(r2.summary.worst_used_percent).toBe(60);

    // 6. Stale-sequence guard: slower non-forced probe must NOT overwrite faster forced probe
    service.invalidateQuotaCache();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let batchNum = 0;
    cfg.executors = { codex: { ...cfg.executors.codex!, command: "/bin/codex" } };
    saveConfig(cfg, configPath);
    probeQuotaFn.mockImplementation(async (adapter) => {
      const currentBatch = ++batchNum;
      if (currentBatch === 1) {
        await slowGate;
        return makeQuotaResult(adapter, {
          windows: [{ id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90 }],
        });
      }
      return makeQuotaResult(adapter, {
        windows: [{ id: "5h", label: "5h", usedPercent: 85, remainingPercent: 15 }],
      });
    });

    const slowReq = service.getQuotas();
    const fastForcedReq = service.getQuotas({ force: true });
    const fastRes = await fastForcedReq;
    expect(fastRes.summary.worst_used_percent).toBe(85);
    releaseSlow();
    await slowReq;

    // Cache must still hold the forced probe's newer 85%, NOT the stale 10%.
    const cachedAfter = await service.getQuotas();
    expect(cachedAfter.cached).toBe(true);
    expect(cachedAfter.summary.worst_used_percent).toBe(85);

    // 7. Pre-invalidation in-flight probe must NOT repopulate cache after invalidateQuotaCache()
    service.invalidateQuotaCache();
    let releasePreInv!: () => void;
    const preInvGate = new Promise<void>((resolve) => {
      releasePreInv = resolve;
    });
    let postInvCount = 0;
    probeQuotaFn.mockImplementation(async (adapter) => {
      postInvCount += 1;
      if (postInvCount === 1) {
        await preInvGate;
        return makeQuotaResult(adapter, {
          windows: [{ id: "5h", label: "5h", usedPercent: 11, remainingPercent: 89 }],
        });
      }
      return makeQuotaResult(adapter, {
        windows: [{ id: "5h", label: "5h", usedPercent: 33, remainingPercent: 67 }],
      });
    });

    const preInvReq = service.getQuotas();
    service.invalidateQuotaCache();
    releasePreInv();
    await preInvReq;

    const freshAfterInv = await service.getQuotas();
    expect(freshAfterInv.cached).toBe(false);
    expect(freshAfterInv.summary.worst_used_percent).toBe(33);
  });

  it("exposes read-only GET /api/quotas and ?force=true / ?force=1 over HTTP server and Antigravity sidecar routes", async () => {
    const home = fs.realpathSync.native(makeTempDir("marshai-quota-http-"));
    const configPath = path.join(home, "config.json");
    const cfg = getDefaultConfig();
    cfg.executors = {
      codex: { ...cfg.executors.codex!, command: "/bin/codex" },
    };
    saveConfig(cfg, configPath);

    let callNum = 0;
    const probeQuotaFn: QuotaProbeFn = async (adapter) => {
      callNum += 1;
      return makeQuotaResult(adapter, {
        windows: [{ id: "5h", label: "5h", usedPercent: callNum * 10, remainingPercent: 100 - callNum * 10 }],
      });
    };

    // Read-only mode (allowMutations: false) — default `marshai ui`!
    const service = new MarshaiDashboardService({
      marshaiHome: home,
      configPath,
      mode: "http",
      allowMutations: false,
      runtimeInfoFn: inspectServerRuntime,
      probeQuotaFn,
    });
    const running = await startDashboardHttpServer({
      service,
      host: "127.0.0.1",
      port: 0,
      htmlLoader: () => "<html></html>",
    });

    try {
      const r1 = await httpGetJson(running.port, "/api/quotas");
      expect(r1.status).toBe(200);
      expect(r1.body.cached).toBe(false);
      expect((r1.body.summary as { worst_used_percent: number }).worst_used_percent).toBe(10);

      const r2 = await httpGetJson(running.port, "/api/quotas");
      expect(r2.status).toBe(200);
      expect(r2.body.cached).toBe(true);
      expect((r2.body.summary as { worst_used_percent: number }).worst_used_percent).toBe(10);

      const r3 = await httpGetJson(running.port, "/api/quotas?force=true");
      expect(r3.status).toBe(200);
      expect(r3.body.cached).toBe(false);
      expect((r3.body.summary as { worst_used_percent: number }).worst_used_percent).toBe(20);

      const r4 = await httpGetJson(running.port, "/api/quotas?force=1");
      expect(r4.status).toBe(200);
      expect(r4.body.cached).toBe(false);
      expect((r4.body.summary as { worst_used_percent: number }).worst_used_percent).toBe(30);

      // P2-7: Block cross-site GET /api/quotas?force=true without invoking probeQuotaFn
      const callsBeforeCrossSite = callNum;
      const crossSiteFetch = await httpGetJson(running.port, "/api/quotas?force=true", {
        "Sec-Fetch-Site": "cross-site",
      });
      expect(crossSiteFetch.status).toBe(403);
      expect(crossSiteFetch.body.error).toBe("Forbidden cross-origin quota request.");

      const evilOrigin = await httpGetJson(running.port, "/api/quotas?force=true", {
        Origin: "https://evil.example",
      });
      expect(evilOrigin.status).toBe(403);

      const wrongPortOrigin = await httpGetJson(running.port, "/api/quotas?force=true", {
        Origin: `http://localhost:${running.port + 1}`,
      });
      expect(wrongPortOrigin.status).toBe(403);

      // P2-B: Block Sec-Fetch-Site: same-site (e.g. another port on localhost) and foreign Referer
      const sameSiteOtherPort = await httpGetJson(running.port, "/api/quotas?force=true", {
        "Sec-Fetch-Site": "same-site",
      });
      expect(sameSiteOtherPort.status).toBe(403);

      const evilReferer = await httpGetJson(running.port, "/api/quotas?force=true", {
        Referer: "https://evil.example/page",
      });
      expect(evilReferer.status).toBe(403);
      expect(callNum).toBe(callsBeforeCrossSite);

      // Same-origin browser request still succeeds
      const sameOrigin = await httpGetJson(running.port, "/api/quotas", {
        Origin: `http://127.0.0.1:${running.port}`,
        "Sec-Fetch-Site": "same-origin",
      });
      expect(sameOrigin.status).toBe(200);
      expect(sameOrigin.body.cached).toBe(true);

      // Antigravity Sidecar route handler also exposes /api/quotas
      const sidecarMod = await import("../plugins/antigravity/sidecars/dashboard/main.mjs");
      const routes = sidecarMod.buildRouteHandlers(service);
      const quotasRoute = routes.find((r: { path: string }) => r.path === "/api/quotas");
      expect(quotasRoute).toBeDefined();
      const sidecarCached = await quotasRoute.handler({});
      expect(sidecarCached.cached).toBe(true);
      const sidecarForced = await quotasRoute.handler({ force: "true" });
      expect(sidecarForced.cached).toBe(false);
      expect(sidecarForced.summary.worst_used_percent).toBe(40);
    } finally {
      await running.close();
    }
  });

  it("registers app-only marshai_app_quotas MCP tool with READ_ONLY_ANNOTATIONS, propagates force, and invalidates quota cache on task completion", async () => {
    const home = fs.realpathSync.native(makeTempDir("marshai-quota-mcp-"));
    const repo = fs.realpathSync.native(makeTempDir("marshai-quota-repo-"));
    const configPath = path.join(home, "config.json");
    const cfg = getDefaultConfig();
    cfg.executors = {
      codex: { ...cfg.executors.codex!, command: "/bin/codex" },
    };
    saveConfig(cfg, configPath);

    let probeCalls = 0;
    const probeQuotaFn = vi.fn<QuotaProbeFn>(async (adapter) => {
      probeCalls += 1;
      return makeQuotaResult(adapter, {
        windows: [{ id: "5h", label: "5h", usedPercent: probeCalls * 15, remainingPercent: 100 - probeCalls * 15 }],
      });
    });

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const child = new FakeChildProcess();
      const outIdx = args.indexOf("-o");
      const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
      child.stdin.resume();
      child.stdin.on("end", () => {
        if (outPath) fs.writeFileSync(outPath, "done", "utf8");
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const unsubSpies: Array<ReturnType<typeof vi.fn>> = [];
    const origAddListener = runner.addTerminalListener.bind(runner);
    vi.spyOn(runner, "addTerminalListener").mockImplementation((listener) => {
      const realUnsub = origAddListener(listener);
      const wrappedUnsub = vi.fn(() => realUnsub());
      unsubSpies.push(wrappedUnsub);
      return wrappedUnsub;
    });

    const server = createMarshaiServer({
      marshaiHome: home,
      configPath,
      runner,
      probeQuotaFn,
    });
    const client = new Client({ name: "quota-mcp-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([server.connect(st), client.connect(ct)]);

      const { tools } = await client.listTools();
      const quotaTool = tools.find((t) => t.name === "marshai_app_quotas");
      expect(quotaTool).toBeDefined();
      expect(quotaTool?.title).toBe("Dashboard: Executor Quotas");
      expect(quotaTool?.annotations).toMatchObject(READ_ONLY_ANNOTATIONS);
      expect(quotaTool?._meta).toMatchObject({ ui: { visibility: ["app"] } });

      const r1 = await client.callTool({ name: "marshai_app_quotas", arguments: {} });
      expect(r1.isError).toBeUndefined();
      expect(r1.structuredContent).toMatchObject({
        cached: false,
        summary: { total: 1, ok: 1, worst_used_percent: 15 },
      });

      const r2 = await client.callTool({ name: "marshai_app_quotas", arguments: {} });
      expect(r2.structuredContent).toMatchObject({
        cached: true,
        summary: { worst_used_percent: 15 },
      });

      const r3 = await client.callTool({ name: "marshai_app_quotas", arguments: { force: true } });
      expect(r3.structuredContent).toMatchObject({
        cached: false,
        summary: { worst_used_percent: 30 },
      });

      // Completing a task via runner invalidates dashboardService's quota cache automatically.
      await runner.run({
        cwd: repo,
        prompt: "Quick task",
        skipGitRepoCheck: true,
        useOutputSchema: false,
        waitMs: 5000,
      });

      const r4 = await client.callTool({ name: "marshai_app_quotas", arguments: {} });
      expect(r4.structuredContent).toMatchObject({
        cached: false,
        summary: { worst_used_percent: 45 },
      });
    } finally {
      await client.close();
      await server.close();
    }

    // P2-12: Closing the server cleanly unsubscribes all TaskRunner terminal listeners (including quota invalidation).
    expect(unsubSpies.length).toBeGreaterThanOrEqual(2);
    for (const unsub of unsubSpies) {
      expect(unsub).toHaveBeenCalledTimes(1);
    }
  });
});
