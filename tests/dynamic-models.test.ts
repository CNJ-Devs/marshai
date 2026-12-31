import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverModelsForProfiles, type ListModelsFn } from "../src/adapters/index.js";
import { getDefaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { isolationKind, prepareIsolatedSignIn } from "../src/isolation.js";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import { classifyHumanIntervention } from "../src/takeover.js";
import type { ExecutorProfileConfig, TaskRecord } from "../src/types.js";
import { createTempTracker } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

describe("Dynamic model discovery, MCP wiring, and Grok Build aliases", () => {
  it("keeps marshai_list and marshai_mission(action='models') backward compatible with zero probes when include_models is omitted", async () => {
    const home = fs.realpathSync.native(makeTempDir());
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const listModelsFn = vi.fn<ListModelsFn>(async () => ({
      supported: true,
      models: [{ id: "unexpected-probe" }],
    }));

    const server = createMarshaiServer({ marshaiHome: home, configPath, listModelsFn });
    const client = new Client({ name: "test-models-compat", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);

      const listRes = await client.callTool({ name: "marshai_list", arguments: {} });
      const listPayload = JSON.parse((listRes.content as { text: string }[])[0]!.text);
      expect(listModelsFn).not.toHaveBeenCalled();
      expect(listPayload.discovered_models).toBeUndefined();
      expect(listPayload.executors.every((e: Record<string, unknown>) => !("models_key" in e))).toBe(true);

      const missionRes = await client.callTool({
        name: "marshai_mission",
        arguments: { action: "models" },
      });
      const missionPayload = JSON.parse((missionRes.content as { text: string }[])[0]!.text);
      expect(listModelsFn).not.toHaveBeenCalled();
      expect(missionPayload.discovered_models).toBeUndefined();
      expect(missionPayload.executors.every((e: Record<string, unknown>) => !("models_key" in e))).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("deduplicates live model probes across paired profiles and fails soft per adapter in marshai_list and marshai_mission", async () => {
    const home = fs.realpathSync.native(makeTempDir());
    const configPath = path.join(home, "config.json");
    const cfg = getDefaultConfig();
    cfg.executors["opencode-alt"] = {
      adapter: "opencode",
      enabled: true,
      command: "opencode",
      sandbox: "workspace-write",
      env: { OPENCODE_CONFIG: "/tmp/alt-opencode.json" },
    };
    cfg.executors["custom-cli"] = {
      adapter: "custom",
      enabled: true,
      command: "echo",
      runArgs: ["{{prompt}}"],
    };
    saveConfig(cfg, configPath);

    const calls: Array<{ adapter: string; command?: string; env?: Record<string, string | undefined> }> = [];
    const listModelsFn: ListModelsFn = async (adapter, profile) => {
      calls.push({ adapter, command: profile?.command, env: profile?.env });
      if (adapter === "codex" || adapter === "claude") {
        return { supported: false, models: [], reason: `${adapter} CLI does not provide a model listing command.` };
      }
      if (adapter === "antigravity") {
        return { supported: true, models: [{ id: "gemini-3-pro-high", label: "Gemini 3 Pro", efforts: ["high"] }] };
      }
      if (adapter === "cursor") {
        return { supported: true, models: [{ id: "auto", label: "Auto", default: true }, { id: "grok-code", label: "Grok Code" }] };
      }
      if (adapter === "opencode") {
        if (profile?.env?.OPENCODE_CONFIG) {
          throw new Error("Simulated alt OpenCode timeout");
        }
        return { supported: true, models: [{ id: "openai/gpt-5", provider: "openai" }] };
      }
      return { supported: false, models: [] };
    };

    const server = createMarshaiServer({ marshaiHome: home, configPath, listModelsFn });
    const client = new Client({ name: "test-models-dedupe", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);

      const listRes = await client.callTool({
        name: "marshai_list",
        arguments: { include_models: true },
      });
      const listPayload = JSON.parse((listRes.content as { text: string }[])[0]!.text);

      // Paired profiles (codex/codex-readonly, claude/claude-readonly, antigravity/antigravity-readonly,
      // opencode/opencode-readonly, cursor/cursor-readonly) share 1 probe each + 1 distinct probe for opencode-alt = 6 calls total.
      // custom-cli never invokes listModelsFn.
      expect(calls).toHaveLength(6);
      expect(calls.filter((c) => c.adapter === "cursor")).toHaveLength(1);
      expect(calls.filter((c) => c.adapter === "antigravity")).toHaveLength(1);
      expect(calls.filter((c) => c.adapter === "opencode")).toHaveLength(2);

      const byName = Object.fromEntries(
        listPayload.executors.map((e: { name: string; models_key?: string }) => [e.name, e.models_key])
      );
      expect(byName.cursor).toBe("cursor");
      expect(byName["cursor-readonly"]).toBe("cursor");
      expect(byName.antigravity).toBe("antigravity");
      expect(byName["antigravity-readonly"]).toBe("antigravity");
      expect(byName.opencode).toBe("opencode");
      expect(byName["opencode-readonly"]).toBe("opencode");
      expect(byName["opencode-alt"]).toBe("opencode:opencode-alt");
      expect(byName["custom-cli"]).toBe("custom");

      expect(listPayload.discovered_models.cursor.models).toHaveLength(2);
      expect(listPayload.discovered_models.antigravity.models).toHaveLength(1);
      expect(listPayload.discovered_models.opencode.models).toEqual([{ id: "openai/gpt-5", provider: "openai" }]);
      // Failing adapter fails soft without aborting the entire response.
      expect(listPayload.discovered_models["opencode:opencode-alt"]).toMatchObject({
        adapter: "opencode",
        supported: true,
        models: [],
        reason: "Simulated alt OpenCode timeout",
      });
      expect(listPayload.discovered_models.custom).toMatchObject({
        adapter: "custom",
        supported: false,
        models: [],
      });

      calls.length = 0;
      const missionRes = await client.callTool({
        name: "marshai_mission",
        arguments: { action: "models", include_models: true },
      });
      const missionPayload = JSON.parse((missionRes.content as { text: string }[])[0]!.text);
      expect(calls).toHaveLength(6);
      expect(missionPayload.discovered_models.cursor.models).toHaveLength(2);
      expect(
        missionPayload.executors.find((e: { name: string }) => e.name === "cursor-readonly")?.models_key
      ).toBe("cursor");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("skips disabled (enabled: false) profiles during dynamic model discovery", async () => {
    const calls: string[] = [];
    const listModelsFn: ListModelsFn = async (adapter) => {
      calls.push(adapter);
      return { supported: true, models: [{ id: `${adapter}-m1` }] };
    };

    const discovery = await discoverModelsForProfiles(
      {
        cursor: { adapter: "cursor", enabled: true, command: "cursor-agent" },
        "cursor-readonly": { adapter: "cursor", enabled: false, command: "cursor-agent" },
        opencode: { adapter: "opencode", enabled: false, command: "opencode" },
        antigravity: { adapter: "antigravity", enabled: false, command: "agy" },
      },
      { listModelsFn }
    );

    expect(calls).toEqual(["cursor"]);
    expect(discovery.byExecutor).toEqual({ cursor: "cursor" });
    expect(Object.keys(discovery.discovered)).toEqual(["cursor"]);
  });

  it("enforces isolated-app credential containment and pending sign-in guards during real Exogent listModels discovery", async () => {
    const home = fs.realpathSync.native(makeTempDir());
    vi.stubEnv("MARSHAI_HOME", home);
    vi.stubEnv("HOST_SECRET_TOKEN", "do-not-leak-host-token");

    const mockBin = path.join(home, "mock-opencode");
    fs.writeFileSync(
      mockBin,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (process.env.HOST_SECRET_TOKEN) {
  console.error("LEAKED HOST_SECRET_TOKEN");
  process.exit(2);
}
if (args[0] === "models" && args.includes("--help")) {
  console.log("opencode models --standalone");
} else if (args[0] === "models") {
  const acct = process.env.ACCOUNT_LABEL || "unknown";
  console.log(acct + "/model-1");
}
`,
      { mode: 0o700 }
    );

    const cfg = {
      ...getDefaultConfig(),
      defaultExecutor: "oc-a",
      executors: {
        "oc-a": {
          adapter: "opencode" as const,
          enabled: true,
          command: mockBin,
          trustProfile: "isolated-app" as const,
          env: { ACCOUNT_LABEL: "acct-alpha" },
        },
        "oc-b": {
          adapter: "opencode" as const,
          enabled: true,
          command: mockBin,
          trustProfile: "isolated-app" as const,
          env: { ACCOUNT_LABEL: "acct-beta" },
        },
      },
    };
    const configPath = path.join(home, "config.json");
    saveConfig(cfg, configPath);

    const loaded = loadConfig(configPath, home);
    const pendingLogin = prepareIsolatedSignIn(loaded.executors["oc-b"]!);
    try {
      const discovery = await discoverModelsForProfiles(loaded.executors);
      expect(discovery.byExecutor["oc-a"]).toBe("opencode:oc-a");
      expect(discovery.byExecutor["oc-b"]).toBe("opencode:oc-b");
      expect(discovery.discovered["opencode:oc-a"]).toMatchObject({
        adapter: "opencode",
        supported: true,
        models: [{ id: "acct-alpha/model-1", provider: "acct-alpha" }],
      });
      // Pending isolated sign-in fails soft instead of running under a half-authenticated account.
      expect(discovery.discovered["opencode:oc-b"]).toMatchObject({
        adapter: "opencode",
        supported: true,
        models: [],
        reason: expect.stringContaining("sign-in is pending"),
      });
      const serialized = JSON.stringify(discovery);
      expect(serialized).not.toContain("do-not-leak-host-token");
    } finally {
      pendingLogin.finish();
    }

    // After sign-in completes, oc-b discovers cleanly via LegionEngine.listModels too.
    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    try {
      const result = await engine.listModels({ includeModels: true });
      expect(result.discovered_models?.["opencode:oc-b"]?.models).toEqual([
        { id: "acct-beta/model-1", provider: "acct-beta" },
      ]);
    } finally {
      engine.dispose();
    }
  });

  it("maps ACP cursor/grok-build commands (and verified agent symlinks) to cursor isolation without misclassifying generic agent or non-ACP adapters and updates takeover hints", () => {
    const tmp = fs.realpathSync.native(makeTempDir());
    const unrelatedDir = path.join(tmp, "other-bin");
    const ngrokDir = path.join(tmp, "ngrok");
    const userGrokBinDir = path.join(tmp, "Users", "grok", "bin");
    const cursorBinDir = path.join(tmp, "cursor-bin");
    const cursorStoreDir = path.join(tmp, "share", "cursor-agent", "v1");
    const grokBinDir = path.join(tmp, "grok-bin");
    const grokStoreDir = path.join(tmp, ".grok", "bin");
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.mkdirSync(ngrokDir, { recursive: true });
    fs.mkdirSync(userGrokBinDir, { recursive: true });
    fs.mkdirSync(cursorBinDir, { recursive: true });
    fs.mkdirSync(cursorStoreDir, { recursive: true });
    fs.mkdirSync(grokBinDir, { recursive: true });
    fs.mkdirSync(grokStoreDir, { recursive: true });
    const unrelatedAgent = path.join(unrelatedDir, "agent");
    fs.writeFileSync(unrelatedAgent, "#!/bin/sh\n", { mode: 0o755 });
    const unrelatedAgentHost = path.join(unrelatedDir, "agent-host");
    fs.writeFileSync(unrelatedAgentHost, "#!/bin/sh\n", { mode: 0o755 });
    const ngrokAgent = path.join(ngrokDir, "agent");
    fs.writeFileSync(ngrokAgent, "#!/bin/sh\n", { mode: 0o755 });
    const userGrokAgent = path.join(userGrokBinDir, "agent");
    fs.writeFileSync(userGrokAgent, "#!/bin/sh\n", { mode: 0o755 });
    const realCursorAgent = path.join(cursorStoreDir, "cursor-agent");
    fs.writeFileSync(realCursorAgent, "#!/bin/sh\n", { mode: 0o755 });
    const symlinkedAgent = path.join(cursorBinDir, "agent");
    fs.symlinkSync(realCursorAgent, symlinkedAgent);
    const realGrokAgentHost = path.join(grokStoreDir, "agent-host");
    fs.writeFileSync(realGrokAgentHost, "#!/bin/sh\n", { mode: 0o755 });
    const symlinkedGrokAgent = path.join(grokBinDir, "agent");
    fs.symlinkSync(realGrokAgentHost, symlinkedGrokAgent);

    const mk = (
      adapter: ExecutorProfileConfig["adapter"],
      command: string,
      env?: Record<string, string>
    ): ExecutorProfileConfig => ({
      adapter,
      enabled: true,
      command,
      ...(env ? { env } : {}),
    });
    expect(isolationKind(mk("acp", "cursor-agent"))).toBe("cursor");
    expect(isolationKind(mk("acp", "grok"))).toBe("cursor");
    expect(isolationKind(mk("acp", "/usr/local/bin/grok"))).toBe("cursor");
    expect(isolationKind(mk("acp", "/usr/local/bin/grok-build"))).toBe("cursor");
    expect(isolationKind(mk("acp", "/opt/grok-build/bin/agent"))).toBe("cursor");
    expect(isolationKind(mk("acp", realGrokAgentHost))).toBe("cursor");
    expect(isolationKind(mk("acp", symlinkedGrokAgent))).toBe("cursor");
    expect(isolationKind(mk("acp", "agent", { PATH: grokBinDir }))).toBe("cursor");
    expect(isolationKind(mk("acp", symlinkedAgent))).toBe("cursor");
    expect(isolationKind(mk("acp", "agent", { PATH: cursorBinDir }))).toBe("cursor");
    // Unrelated generic `agent` / `agent-host` binaries (including arbitrary `/Users/grok/bin/agent`) must stay "custom".
    expect(isolationKind(mk("acp", unrelatedAgent))).toBe("custom");
    expect(isolationKind(mk("acp", unrelatedAgentHost))).toBe("custom");
    expect(isolationKind(mk("acp", ngrokAgent))).toBe("custom");
    expect(isolationKind(mk("acp", userGrokAgent))).toBe("custom");
    expect(isolationKind(mk("acp", "agent", { PATH: unrelatedDir }))).toBe("custom");
    expect(isolationKind(mk("acp", "agent", { PATH: ngrokDir }))).toBe("custom");
    expect(isolationKind(mk("acp", "agent", { PATH: userGrokBinDir }))).toBe("custom");
    expect(isolationKind(mk("acp", "other-acp-agent"))).toBe("custom");
    expect(isolationKind(mk("custom", symlinkedAgent))).toBe("custom");
    expect(isolationKind(mk("custom", symlinkedGrokAgent))).toBe("custom");

    const home = fs.realpathSync.native(makeTempDir());
    const baseTask: TaskRecord = {
      taskId: "t-takeover-1",
      kind: "run",
      status: "failed",
      executor: "cursor",
      adapter: "cursor",
      cwd: home,
      promptPreview: "Fix",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      logPath: path.join(home, "missing.log"),
      outputPath: path.join(home, "missing.out"),
      error: "HTTP 401 Unauthorized",
    };
    const cursorAuth = classifyHumanIntervention(baseTask, { marshaiHome: home });
    expect(cursorAuth.waitingForHuman).toBe(true);
    if (cursorAuth.waitingForHuman) {
      expect(cursorAuth.remediation.command).toBe("cursor-agent login");
      expect(cursorAuth.remediation.message).toContain("agent login");
      expect(cursorAuth.remediation.message).toContain("grok login");
      expect(cursorAuth.remediation.message).toContain("GROK_BUILD_API_KEY");
      expect(cursorAuth.remediation.message).toContain("XAI_API_KEY");
    }

    const opencodeV2Auth = classifyHumanIntervention(
      { ...baseTask, executor: "opencode", adapter: "opencode", error: "No authenticated integrations" },
      { marshaiHome: home }
    );
    expect(opencodeV2Auth).toMatchObject({
      waitingForHuman: true,
      reasonCode: "needs_auth",
      remediation: { command: "opencode auth login" },
    });
  });
});
