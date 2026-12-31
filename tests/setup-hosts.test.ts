import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runSetup } from "../src/setup.js";
import {
  createFakeCliSpawnFn,
  createFakePackageRoot,
  makeExecutable,
} from "./setup-fixture.js";

describe("setup host detection, upgrades, and rollbacks", () => {
  it("handles missing hosts gracefully in auto mode, fails when explicit CLI host is absent, and updates stale Claude/Codex registrations", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-setup-hosts-"));
    try {
    const homeDir = path.join(base, "home");
    const binDir = path.join(base, "bin");
    const { packageRoot, entrypoint } = createFakePackageRoot(base);
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Auto-detect with nothing installed succeeds with not_detected and no .claude skill
    const emptyReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath: "/node",
      env: { PATH: binDir },
      skipDoctor: true,
    });
    expect(emptyReport.ok).toBe(true);
    expect(emptyReport.hosts.every((h) => h.status === "not_detected")).toBe(true);
    expect(emptyReport.skills).toHaveLength(1);
    expect(emptyReport.skills[0]?.target).toBe(path.join(homeDir, ".agents", "skills", "marshai"));

    // Unrelated generic `agent` binary on PATH must NOT falsely trigger Cursor host detection.
    const unrelatedAgentBin = path.join(base, "bin-unrelated-agent");
    fs.mkdirSync(unrelatedAgentBin, { recursive: true });
    makeExecutable(path.join(unrelatedAgentBin, "agent"), "#!/bin/sh\n");
    const unrelatedAgentReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath: "/node",
      env: { PATH: unrelatedAgentBin },
      dryRun: true,
      skipDoctor: true,
      skipSkill: true,
    });
    expect(unrelatedAgentReport.ok).toBe(true);
    expect(unrelatedAgentReport.hosts.find((h) => h.host === "cursor")).toMatchObject({
      host: "cursor",
      detected: false,
      status: "not_detected",
    });

    // Auto-detect recognizes Grok Build / Cursor `agent` symlink resolving into cursor-agent even when `cursor` / `cursor-agent` aren't directly on PATH.
    const agentSymlinkBin = path.join(base, "bin-agent-symlink");
    const cursorAgentStore = path.join(base, "share", "cursor-agent", "versions", "2026.12.29");
    fs.mkdirSync(agentSymlinkBin, { recursive: true });
    fs.mkdirSync(cursorAgentStore, { recursive: true });
    const realCursorAgent = path.join(cursorAgentStore, "cursor-agent");
    makeExecutable(realCursorAgent, "#!/bin/sh\n");
    fs.symlinkSync(realCursorAgent, path.join(agentSymlinkBin, "agent"));
    const agentOnlyReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath: "/node",
      env: { PATH: agentSymlinkBin },
      dryRun: true,
      skipDoctor: true,
      skipSkill: true,
    });
    expect(agentOnlyReport.ok).toBe(true);
    expect(agentOnlyReport.hosts.find((h) => h.host === "cursor")).toMatchObject({
      host: "cursor",
      detected: true,
      status: "would_create",
    });

    // Direct `grok-build` binary on PATH also triggers Cursor host detection.
    const grokBuildBin = path.join(base, "bin-grok-build");
    fs.mkdirSync(grokBuildBin, { recursive: true });
    makeExecutable(path.join(grokBuildBin, "grok-build"), "#!/bin/sh\n");
    const grokBuildReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath: "/node",
      env: { PATH: grokBuildBin },
      dryRun: true,
      skipDoctor: true,
      skipSkill: true,
    });
    expect(grokBuildReport.ok).toBe(true);
    expect(grokBuildReport.hosts.find((h) => h.host === "cursor")).toMatchObject({
      host: "cursor",
      detected: true,
      status: "would_create",
    });

    // Unified `grok` binary on PATH and `agent` symlink resolving into `~/.grok/bin/agent-host` trigger Cursor host detection.
    const grokBin = path.join(base, "bin-grok");
    fs.mkdirSync(grokBin, { recursive: true });
    makeExecutable(path.join(grokBin, "grok"), "#!/bin/sh\n");
    const grokReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath: "/node",
      env: { PATH: grokBin },
      dryRun: true,
      skipDoctor: true,
      skipSkill: true,
    });
    expect(grokReport.ok).toBe(true);
    expect(grokReport.hosts.find((h) => h.host === "cursor")).toMatchObject({
      host: "cursor",
      detected: true,
      status: "would_create",
    });

    const grokAgentSymlinkBin = path.join(base, "bin-grok-agent-symlink");
    const grokStore = path.join(base, ".grok", "bin");
    fs.mkdirSync(grokAgentSymlinkBin, { recursive: true });
    fs.mkdirSync(grokStore, { recursive: true });
    const realGrokAgentHost = path.join(grokStore, "agent-host");
    makeExecutable(realGrokAgentHost, "#!/bin/sh\n");
    fs.symlinkSync(realGrokAgentHost, path.join(grokAgentSymlinkBin, "agent"));
    const grokAgentReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath: "/node",
      env: { PATH: grokAgentSymlinkBin },
      dryRun: true,
      skipDoctor: true,
      skipSkill: true,
    });
    expect(grokAgentReport.ok).toBe(true);
    expect(grokAgentReport.hosts.find((h) => h.host === "cursor")).toMatchObject({
      host: "cursor",
      detected: true,
      status: "would_create",
    });

    // Unrelated substring path (`ngrok/agent`) and arbitrary user home (`/Users/grok/bin/agent`) must NOT falsely trigger Cursor host detection.
    const ngrokBin = path.join(base, "ngrok");
    fs.mkdirSync(ngrokBin, { recursive: true });
    makeExecutable(path.join(ngrokBin, "agent"), "#!/bin/sh\n");
    const ngrokReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath: "/node",
      env: { PATH: ngrokBin },
      dryRun: true,
      skipDoctor: true,
      skipSkill: true,
    });
    expect(ngrokReport.ok).toBe(true);
    expect(ngrokReport.hosts.find((h) => h.host === "cursor")).toMatchObject({
      host: "cursor",
      detected: false,
      status: "not_detected",
    });

    const userGrokBin = path.join(base, "Users", "grok", "bin");
    fs.mkdirSync(userGrokBin, { recursive: true });
    makeExecutable(path.join(userGrokBin, "agent"), "#!/bin/sh\n");
    const userGrokReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath: "/node",
      env: { PATH: userGrokBin },
      dryRun: true,
      skipDoctor: true,
      skipSkill: true,
    });
    expect(userGrokReport.ok).toBe(true);
    expect(userGrokReport.hosts.find((h) => h.host === "cursor")).toMatchObject({
      host: "cursor",
      detected: false,
      status: "not_detected",
    });

    // Explicit --host codex fails when codex is missing
    const explicitMissing = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["codex"],
      nodePath: "/node",
      env: { PATH: binDir },
      skipDoctor: true,
      skipSkill: true,
    });
    expect(explicitMissing.ok).toBe(false);
    expect(explicitMissing.hosts).toEqual([
      { host: "codex", detected: false, status: "not_detected" },
    ]);

    // Stale Codex & stale Claude registrations get updated cleanly
    makeExecutable(path.join(binDir, "codex"), "#!/bin/sh\n");
    makeExecutable(path.join(binDir, "claude"), "#!/bin/sh\n");
    let codexMcp: { command: string; args: string[] } | null = {
      command: "/old-node",
      args: ["/old/index.js"],
    };
    const codexCalls: string[][] = [];
    const claudeOps: string[][] = [];
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: { marshai: { command: "/old-node", args: ["/old/index.js"] } },
      })
    );
    const updateSpawn = createFakeCliSpawnFn((cmd, args) => {
      const tool = path.basename(cmd);
      if (tool === "codex") {
        codexCalls.push(args);
        if (args[1] === "get") {
          return {
            code: 0,
            stdout: `${JSON.stringify({ name: "marshai", enabled: true, transport: { type: "stdio", ...codexMcp } })}\n`,
          };
        }
        if (args[1] === "add") {
          const sep = args.indexOf("--");
          codexMcp = { command: args[sep + 1], args: args.slice(sep + 2) };
          return { code: 0 };
        }
        return { code: 1 };
      }
      if (tool === "claude") {
        claudeOps.push(args);
        return { code: 0 };
      }
      return { code: 1 };
    });

    const updateReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["codex", "claude"],
      nodePath: "/new-node",
      env: { PATH: binDir },
      skipDoctor: true,
      spawnFn: updateSpawn,
    });
    expect(updateReport.ok).toBe(true);
    expect(updateReport.hosts).toEqual([
      { host: "codex", detected: true, status: "updated", target: "codex mcp" },
      {
        host: "claude",
        detected: true,
        status: "updated",
        target: path.join(homeDir, ".claude.json"),
      },
    ]);
    expect(claudeOps).toEqual([
      ["mcp", "remove", "-s", "user", "marshai"],
      ["mcp", "add", "-s", "user", "marshai", "-e", "MARSHAI_HOST=claude", "--", "/new-node", entrypoint],
    ]);

    // If .claude.json had no marshai yet and `claude mcp add` says "already exists":
    // 1) when re-inspecting .claude.json still finds no entry, stop on conflict without calling remove
    fs.unlinkSync(path.join(homeDir, ".claude.json"));
    const stopCalls: string[][] = [];
    const conflictStopReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["claude"],
      nodePath: "/new-node",
      env: { PATH: binDir },
      skipDoctor: true,
      skipSkill: true,
      spawnFn: createFakeCliSpawnFn((_cmd, args) => {
        stopCalls.push(args);
        if (args[1] === "add") {
          return {
            code: 1,
            stderr: "MCP server marshai already exists in local scope\n",
          };
        }
        return { code: 0 };
      }),
    });
    expect(conflictStopReport.ok).toBe(false);
    expect(conflictStopReport.hosts[0]?.status).toBe("error");
    expect(conflictStopReport.hosts[0]?.message).toContain("outside inspected user config");
    expect(stopCalls.some((c) => c[1] === "remove")).toBe(false);

    // 2) when concurrent .claude.json entry appears right before retry, capture env, retry, and roll back if second add fails
    const claudeUserJson = path.join(homeDir, ".claude.json");
    const concurrentCalls: string[][] = [];
    let seeded = false;
    const concurrentRollback = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["claude"],
      nodePath: "/new-node",
      env: { PATH: binDir },
      skipDoctor: true,
      skipSkill: true,
      spawnFn: createFakeCliSpawnFn((_cmd, args) => {
        concurrentCalls.push(args);
        if (args[1] === "add") {
          const sep = args.indexOf("--");
          if (args[sep + 1] === "/new-node") {
            if (!seeded) {
              seeded = true;
              fs.writeFileSync(
                claudeUserJson,
                JSON.stringify({
                  mcpServers: {
                    marshai: {
                      type: "stdio",
                      command: "/orig-node",
                      args: ["/orig/index.js"],
                      env: { KEEP_ME: "1" },
                    },
                  },
                })
              );
              return {
                code: 1,
                stderr: "MCP server marshai already exists in user scope\n",
              };
            }
            return {
              code: 1,
              stderr: "simulated failure on replacement add\n",
            };
          }
          const env: Record<string, string> = {};
          for (let i = 0; i < sep; i++) {
            if (args[i] === "-e" && args[i + 1]) {
              const [k, ...rest] = args[i + 1].split("=");
              env[k] = rest.join("=");
            }
          }
          const cfg = fs.existsSync(claudeUserJson)
            ? JSON.parse(fs.readFileSync(claudeUserJson, "utf8"))
            : {};
          cfg.mcpServers = cfg.mcpServers || {};
          cfg.mcpServers.marshai = {
            type: "stdio",
            command: args[sep + 1],
            args: args.slice(sep + 2),
            env,
          };
          fs.writeFileSync(claudeUserJson, JSON.stringify(cfg, null, 2));
          return { code: 0 };
        }
        if (args[1] === "remove") {
          const cfg = JSON.parse(fs.readFileSync(claudeUserJson, "utf8"));
          delete cfg.mcpServers.marshai;
          fs.writeFileSync(claudeUserJson, JSON.stringify(cfg, null, 2));
          return { code: 0 };
        }
        return { code: 1 };
      }),
    });
    expect(concurrentRollback.ok).toBe(false);
    expect(concurrentRollback.hosts[0]?.status).toBe("error");
    expect(concurrentRollback.hosts[0]?.message).toContain("restored previous registration");
    const restoredConcurrent = JSON.parse(fs.readFileSync(claudeUserJson, "utf8")) as any;
    expect(restoredConcurrent.mcpServers.marshai).toEqual({
      type: "stdio",
      command: "/orig-node",
      args: ["/orig/index.js"],
      env: { KEEP_ME: "1" },
    });
    expect(concurrentCalls[2]).toEqual([
      "mcp",
      "add",
      "-s",
      "user",
      "marshai",
      "-e",
      "KEEP_ME=1",
      "-e",
      "MARSHAI_HOST=claude",
      "--",
      "/new-node",
      entrypoint,
    ]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
