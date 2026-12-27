import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cmdSetup } from "../src/index.js";
import {
  findExecutableInPath,
  runSetup,
} from "../src/setup.js";
import {
  createFakePackageRoot,
  createNodeCliShim,
  createTempDirTracker,
  fakeDoctor,
  makeExecutable,
} from "./setup-fixture.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

const { makeTempDir, cleanupTempDirs } = createTempDirTracker("marshai-setup-");

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  cleanupTempDirs();
});

describe("setup", () => {
  it("finds executable binaries on PATH without spawning a shell", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    const nonExec = path.join(binDir, "not-exec");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(nonExec, "echo hi\n", { mode: 0o644 });
    const execPath = makeExecutable(path.join(binDir, "my-cli"), "#!/bin/sh\n");

    expect(findExecutableInPath("not-exec", { PATH: binDir })).toBeNull();
    expect(findExecutableInPath("my-cli", { PATH: binDir })).toBe(execPath);
    expect(findExecutableInPath("missing-cli", { PATH: binDir })).toBeNull();
  });

  it("auto-detects installed hosts, merges JSON safely, links skills, and stays idempotent", async () => {
    const base = makeTempDir();
    const homeDir = path.join(base, "home");
    const binDir = path.join(base, "bin");
    const { packageRoot, entrypoint, skillSource } = createFakePackageRoot(base);
    fs.mkdirSync(homeDir, { recursive: true });

    // Pre-populate Antigravity and Cursor with existing sibling entries and preserved env
    const agyConfigPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
    fs.mkdirSync(path.dirname(agyConfigPath), { recursive: true });
    fs.writeFileSync(
      agyConfigPath,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            otherTool: { command: "npx", args: ["-y", "other"] },
            marshai: {
              command: "node",
              args: ["/old/path/dist/index.js"],
              env: { MARSHAI_HOME: "/custom/home" },
              url: "https://stale.example/mcp",
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const cursorDir = path.join(homeDir, ".cursor");
    fs.mkdirSync(cursorDir, { recursive: true });

    const opencodeConfigPath = path.join(homeDir, ".config", "opencode", "opencode.json");
    fs.mkdirSync(path.dirname(opencodeConfigPath), { recursive: true });
    fs.writeFileSync(
      opencodeConfigPath,
      JSON.stringify(
        {
          mcp: {
            otherLocal: { type: "local", command: ["echo", "hi"], enabled: true },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const codexState = path.join(base, "codex-state.json");
    createNodeCliShim(
      binDir,
      "codex",
      codexState,
      `
const st = readState();
st.calls.push(args);
if (args[0] === "mcp" && args[1] === "get" && args[2] === "marshai") {
  if (!st.mcp) {
    writeState(st);
    console.error("No MCP server named 'marshai' found");
    process.exit(1);
  }
  writeState(st);
  console.log(JSON.stringify({
    name: "marshai",
    enabled: true,
    transport: { type: "stdio", command: st.mcp.command, args: st.mcp.args, ...(st.mcp.env ? { env: st.mcp.env } : {}) }
  }));
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "add") {
  const sep = args.indexOf("--");
  const envObj = {};
  for (let i = 2; i < sep; i++) {
    if (args[i] === "--env" && args[i + 1]) {
      const idx = args[i + 1].indexOf("=");
      if (idx > 0) envObj[args[i + 1].slice(0, idx)] = args[i + 1].slice(idx + 1);
      i++;
    }
  }
  st.mcp = { command: args[sep + 1], args: args.slice(sep + 2), ...(Object.keys(envObj).length ? { env: envObj } : {}) };
  writeState(st);
  process.exit(0);
}
process.exit(2);
`
    );

    const claudeState = path.join(base, "claude-state.json");
    createNodeCliShim(
      binDir,
      "claude",
      claudeState,
      `
const st = readState();
st.calls.push(args);
const fsPath = ${JSON.stringify(path.join(homeDir, ".claude.json"))};
if (args[0] === "mcp" && args[1] === "add") {
  const sep = args.indexOf("--");
  const envObj = {};
  for (let i = 2; i < sep; i++) {
    if (args[i] === "-e" && args[i + 1]) {
      const idx = args[i + 1].indexOf("=");
      if (idx > 0) envObj[args[i + 1].slice(0, idx)] = args[i + 1].slice(idx + 1);
      i++;
    }
  }
  const cfg = fs.existsSync(fsPath) ? JSON.parse(fs.readFileSync(fsPath, "utf8")) : {};
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers.marshai = { type: "stdio", command: args[sep + 1], args: args.slice(sep + 2), ...(Object.keys(envObj).length ? { env: envObj } : {}) };
  fs.writeFileSync(fsPath, JSON.stringify(cfg, null, 2));
  writeState(st);
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "remove") {
  const cfg = fs.existsSync(fsPath) ? JSON.parse(fs.readFileSync(fsPath, "utf8")) : {};
  if (cfg.mcpServers) delete cfg.mcpServers.marshai;
  fs.writeFileSync(fsPath, JSON.stringify(cfg, null, 2));
  writeState(st);
  process.exit(0);
}
process.exit(2);
`
    );

    const env = { PATH: binDir };
    const nodePath = "/custom/node22";

    // Dry-run first: should report planned changes and touch nothing on disk
    const dryReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath,
      env,
      dryRun: true,
      doctorFn: fakeDoctor,
    });
    expect(dryReport.ok).toBe(true);
    expect(dryReport.config.status).toBe("would_create");
    expect(dryReport.hosts.find((h) => h.host === "antigravity")?.status).toBe("would_update");
    expect(dryReport.hosts.find((h) => h.host === "cursor")?.status).toBe("would_create");
    expect(dryReport.hosts.find((h) => h.host === "opencode")?.status).toBe("would_create");
    expect(dryReport.hosts.find((h) => h.host === "codex")?.status).toBe("would_create");
    expect(dryReport.hosts.find((h) => h.host === "claude")?.status).toBe("would_create");
    expect(dryReport.skills.map((s) => s.status)).toEqual(["would_create", "would_create"]);
    expect(dryReport.doctor).toBeUndefined();
    expect(fs.existsSync(path.join(homeDir, ".config", "marshai", "config.json"))).toBe(false);
    const codexDryState = JSON.parse(fs.readFileSync(codexState, "utf8")) as {
      calls: string[][];
      mcp: unknown;
    };
    expect(codexDryState.calls).toEqual([["mcp", "get", "marshai", "--json"]]);
    expect(codexDryState.mcp).toBeNull();
    expect(fs.existsSync(claudeState)).toBe(false);

    // Real run
    const report = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath,
      env,
      doctorFn: fakeDoctor,
    });
    expect(report.ok).toBe(true);
    expect(report.config.status).toBe("created");
    expect(report.hosts.find((h) => h.host === "antigravity")).toMatchObject({
      status: "updated",
      detected: true,
      restartRequired: true,
    });
    expect(report.hosts.find((h) => h.host === "cursor")).toMatchObject({
      status: "created",
      detected: true,
      restartRequired: true,
    });
    expect(report.hosts.find((h) => h.host === "opencode")).toMatchObject({
      status: "created",
      detected: true,
      restartRequired: true,
    });
    expect(report.hosts.find((h) => h.host === "codex")?.status).toBe("created");
    expect(report.hosts.find((h) => h.host === "claude")?.status).toBe("created");
    expect(report.skills.map((s) => s.status)).toEqual(["created", "created"]);
    expect(report.doctor).toHaveLength(1);

    // Verify Antigravity merge kept sibling keys & marshai.env while stripping stale url
    const agyAfter = JSON.parse(fs.readFileSync(agyConfigPath, "utf8")) as Record<string, any>;
    expect(agyAfter.theme).toBe("dark");
    expect(agyAfter.mcpServers.otherTool).toEqual({ command: "npx", args: ["-y", "other"] });
    expect(agyAfter.mcpServers.marshai).toEqual({
      command: nodePath,
      args: [entrypoint],
      env: { MARSHAI_HOME: "/custom/home", MARSHAI_HOST: "antigravity" },
    });

    // Verify Cursor JSON created
    const cursorAfter = JSON.parse(
      fs.readFileSync(path.join(cursorDir, "mcp.json"), "utf8")
    ) as Record<string, any>;
    expect(cursorAfter.mcpServers.marshai).toEqual({
      command: nodePath,
      args: [entrypoint],
      env: { MARSHAI_HOST: "cursor" },
    });

    // Verify OpenCode JSON merged safely preserving sibling MCP entries
    const opencodeAfter = JSON.parse(
      fs.readFileSync(opencodeConfigPath, "utf8")
    ) as Record<string, any>;
    expect(opencodeAfter.$schema).toBe("https://opencode.ai/config.json");
    expect(opencodeAfter.mcp.otherLocal).toEqual({
      type: "local",
      command: ["echo", "hi"],
      enabled: true,
    });
    expect(opencodeAfter.mcp.marshai).toEqual({
      type: "local",
      command: [nodePath, entrypoint],
      enabled: true,
      environment: { MARSHAI_HOST: "opencode" },
    });

    // Verify Claude received `-s user` and `-e MARSHAI_HOST=claude`
    const claudeCalls = (JSON.parse(fs.readFileSync(claudeState, "utf8")) as any).calls as string[][];
    expect(claudeCalls[0]).toEqual([
      "mcp",
      "add",
      "-s",
      "user",
      "marshai",
      "-e",
      "MARSHAI_HOST=claude",
      "--",
      nodePath,
      entrypoint,
    ]);

    // Verify symlinks point to canonical skill source
    const canonicalSkill = fs.realpathSync.native(skillSource);
    expect(fs.realpathSync.native(path.join(homeDir, ".agents", "skills", "marshai"))).toBe(
      canonicalSkill
    );
    expect(fs.realpathSync.native(path.join(homeDir, ".claude", "skills", "marshai"))).toBe(
      canonicalSkill
    );

    // Second run must be completely idempotent (`unchanged`) and not re-invoke add
    const repeat = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      nodePath,
      env,
      doctorFn: fakeDoctor,
    });
    expect(repeat.ok).toBe(true);
    expect(repeat.config.status).toBe("unchanged");
    expect(repeat.hosts.every((h) => h.status === "unchanged")).toBe(true);
    expect(repeat.skills.every((s) => s.status === "unchanged")).toBe(true);
    const claudeCallsAfter = (JSON.parse(fs.readFileSync(claudeState, "utf8")) as any)
      .calls as string[][];
    expect(claudeCallsAfter).toHaveLength(1);
  });

  it("refuses corrupt host JSON without overwriting and enforces conflict protection on skill dirs", async () => {
    const base = makeTempDir();
    const homeDir = path.join(base, "home");
    const { packageRoot, entrypoint, skillSource } = createFakePackageRoot(base);
    const cursorConfig = path.join(homeDir, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursorConfig), { recursive: true });
    fs.writeFileSync(cursorConfig, "{ invalid json", "utf8");

    // Non-symlink directory blocking ~/.agents/skills/marshai
    const skillTarget = path.join(homeDir, ".agents", "skills", "marshai");
    fs.mkdirSync(skillTarget, { recursive: true });
    fs.writeFileSync(path.join(skillTarget, "custom.txt"), "keep", "utf8");

    const blocked = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["cursor"],
      nodePath: "/node",
      env: { PATH: "" },
      skipDoctor: true,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.hosts[0]?.status).toBe("error");
    expect(fs.readFileSync(cursorConfig, "utf8")).toBe("{ invalid json");
    expect(blocked.skills[0]?.status).toBe("conflict");
    expect(fs.lstatSync(skillTarget).isDirectory()).toBe(true);

    // Passing --force replaces the conflicting directory with symlink
    const forced = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      skipMcp: true,
      force: true,
      env: { PATH: "" },
      skipDoctor: true,
    });
    expect(forced.ok).toBe(true);
    expect(forced.skills[0]?.status).toBe("updated");
    expect(fs.lstatSync(skillTarget).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync.native(skillTarget)).toBe(fs.realpathSync.native(skillSource));

    // Broken symlink is also repaired automatically without --force
    fs.unlinkSync(skillTarget);
    fs.symlinkSync(path.join(base, "missing-target"), skillTarget, "dir");
    const repaired = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      skipMcp: true,
      env: { PATH: "" },
      skipDoctor: true,
    });
    expect(repaired.ok).toBe(true);
    expect(repaired.skills[0]?.status).toBe("updated");
    expect(fs.realpathSync.native(skillTarget)).toBe(fs.realpathSync.native(skillSource));
  });

  it("validates --executor even on --dry-run and supports skip flags", async () => {
    const base = makeTempDir();
    const homeDir = path.join(base, "home");
    const { packageRoot, entrypoint } = createFakePackageRoot(base);

    const invalidExec = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      executor: "nonexistent",
      env: { PATH: "" },
      dryRun: true,
      skipMcp: true,
      skipSkill: true,
    });
    expect(invalidExec.ok).toBe(false);
    expect(invalidExec.config.status).toBe("error");
    expect(invalidExec.config.message).toMatch(/Unknown executor/);

    const validExec = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      executor: "antigravity",
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
      skipDoctor: true,
    });
    expect(validExec.ok).toBe(true);
    expect(validExec.config.status).toBe("created");
    expect(validExec.config.defaultExecutor).toBe("antigravity");
    expect(validExec.hosts).toEqual([]);
    expect(validExec.skills).toEqual([]);
    expect(validExec.doctor).toBeUndefined();
  });

  it("runs `marshai setup --help` and `--dry-run --json` in-process via cmdSetup", async () => {
    const base = makeTempDir();
    const homeDir = path.join(base, "home");
    const emptyBin = path.join(base, "empty-bin");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(emptyBin, { recursive: true });
    const cliEnv = {
      ...process.env,
      HOME: homeDir,
      MARSHAI_HOME: path.join(homeDir, ".config", "marshai"),
      CODEX_HOME: path.join(homeDir, ".codex"),
      CLAUDE_CONFIG_DIR: path.join(homeDir, ".claude"),
      PATH: emptyBin,
    };
    const entrypoint = path.join(REPO_ROOT, "dist", "index.js");
    const invokeSetup = async (args: string[]) => {
      const logs: string[] = [];
      const errors: string[] = [];
      const logSpy = vi
        .spyOn(console, "log")
        .mockImplementation((...parts: unknown[]) => {
          logs.push(parts.map(String).join(" "));
        });
      const errSpy = vi
        .spyOn(console, "error")
        .mockImplementation((...parts: unknown[]) => {
          errors.push(parts.map(String).join(" "));
        });
      process.exitCode = undefined;
      try {
        await cmdSetup(args, {
          homeDir,
          env: cliEnv,
          packageRoot: REPO_ROOT,
          entrypoint,
        });
        return {
          exitCode: process.exitCode ?? 0,
          stdout: logs.join("\n"),
          stderr: errors.join("\n"),
        };
      } finally {
        process.exitCode = undefined;
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
    };

    const helpRes = await invokeSetup(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("marshai setup [options]");
    expect(helpRes.stdout).toContain("--dry-run");

    const jsonRes = await invokeSetup(["--dry-run", "--json", "--skip-doctor"]);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      ok: boolean;
      dryRun: boolean;
      entrypoint: string;
      config: { status: string; strategy?: string };
      skills: Array<{ status: string }>;
      strategy?: { name: string; definition_status: string; workspace_status: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.entrypoint).toBe(entrypoint);
    expect(parsed.config.status).toBe("would_create");
    expect(parsed.config.strategy).toBe("edd");
    expect(parsed.skills[0]?.status).toBe("would_create");
    const bundledEddExists = fs.existsSync(
      path.join(REPO_ROOT, "strategies", "edd")
    );
    expect(parsed.strategy).toMatchObject({
      name: "edd",
      definition_status: bundledEddExists ? "would_create" : "not_bundled",
      workspace_status: "would_create",
    });

    // Reject missing option values before --dry-run / --host (no files written)
    for (const badArgs of [
      ["--executor", "--dry-run", "--host", "cursor"],
      ["--strategy", "--dry-run"],
      ["--host", "--dry-run"],
    ]) {
      const badRes = await invokeSetup(badArgs);
      expect(badRes.exitCode).toBe(1);
      expect(fs.existsSync(path.join(homeDir, ".cursor"))).toBe(false);
    }

    // Valid control `--executor codex --dry-run --json`
    const validExecRes = await invokeSetup([
      "--executor",
      "codex",
      "--dry-run",
      "--json",
      "--skip-doctor",
    ]);
    expect(validExecRes.exitCode).toBe(0);
    expect(JSON.parse(validExecRes.stdout)).toMatchObject({ ok: true, dryRun: true });
  });

  it("guards running checkout from --force skill deletion, preserves file modes, and handles read-only unchanged configs", async () => {
    const base = makeTempDir();
    const homeDir = path.join(base, "home");

    // Clone residing directly at ~/.agents/skills/marshai must never be deleted by --force
    const nestedRoot = path.join(homeDir, ".agents", "skills", "marshai");
    fs.mkdirSync(path.join(nestedRoot, "dist"), { recursive: true });
    fs.mkdirSync(path.join(nestedRoot, "skills", "marshai"), { recursive: true });
    const nestedEntry = path.join(nestedRoot, "dist", "index.js");
    fs.writeFileSync(nestedEntry, "#!/usr/bin/env node\n", "utf8");
    fs.writeFileSync(path.join(nestedRoot, "skills", "marshai", "SKILL.md"), "# MarshAI\n", "utf8");

    // Sentinel MARSHAI_HOME in caller environment must stay untouched when isolated `env` is passed
    const sentinelHome = path.join(base, "sentinel-marshai-home");
    fs.mkdirSync(sentinelHome, { recursive: true });
    const sentinelCfg = path.join(sentinelHome, "config.json");
    const sentinelBytes = '{"sentinel":true}\n';
    fs.writeFileSync(sentinelCfg, sentinelBytes, "utf8");
    const prevEnvMarshaiHome = process.env.MARSHAI_HOME;
    process.env.MARSHAI_HOME = sentinelHome;
    try {
      for (const dryRun of [true, false]) {
        const selfGuard = await runSetup({
          homeDir,
          packageRoot: nestedRoot,
          entrypoint: nestedEntry,
          skipMcp: true,
          force: true,
          dryRun,
          env: { PATH: "" },
          skipDoctor: true,
        });
        expect(selfGuard.ok).toBe(false);
        expect(selfGuard.skills[0]?.status).toBe("conflict");
        expect(fs.existsSync(nestedEntry)).toBe(true);
      }
      expect(fs.readFileSync(sentinelCfg, "utf8")).toBe(sentinelBytes);
    } finally {
      if (prevEnvMarshaiHome === undefined) {
        delete process.env.MARSHAI_HOME;
      } else {
        process.env.MARSHAI_HOME = prevEnvMarshaiHome;
      }
    }

    // File mode preservation (0600 existing stays 0600; newly created Cursor MCP gets 0600)
    const home2 = path.join(base, "home2");
    const { packageRoot, entrypoint } = createFakePackageRoot(base);
    const agyConfig = path.join(home2, ".gemini", "config", "mcp_config.json");
    fs.mkdirSync(path.dirname(agyConfig), { recursive: true });
    fs.writeFileSync(
      agyConfig,
      JSON.stringify({ mcpServers: { marshai: { command: "old", args: ["old"] } } }),
      { mode: 0o600 }
    );
    fs.chmodSync(agyConfig, 0o600);

    const cursorDir = path.join(home2, ".cursor");
    fs.mkdirSync(cursorDir, { recursive: true });
    const cursorConfig = path.join(cursorDir, "mcp.json");

    const modeReport = await runSetup({
      homeDir: home2,
      packageRoot,
      entrypoint,
      hosts: ["antigravity", "cursor"],
      nodePath: "/node",
      env: { PATH: "" },
      skipSkill: true,
      skipDoctor: true,
    });
    expect(modeReport.ok).toBe(true);
    expect(fs.statSync(agyConfig).mode & 0o777).toBe(0o600);
    expect(fs.statSync(cursorConfig).mode & 0o777).toBe(0o600);

    // Repeating setup with same --executor does not write read-only config.json
    const configPath = path.join(home2, ".config", "marshai", "config.json");
    fs.chmodSync(configPath, 0o444);
    try {
      const roReport = await runSetup({
        homeDir: home2,
        packageRoot,
        entrypoint,
        executor: "codex",
        env: { PATH: "" },
        skipMcp: true,
        skipSkill: true,
        skipDoctor: true,
      });
      expect(roReport.ok).toBe(true);
      expect(roReport.config.status).toBe("unchanged");
    } finally {
      fs.chmodSync(configPath, 0o644);
    }
  });
});
