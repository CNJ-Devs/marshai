import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildHostCliInvocation,
  findExecutableInPath,
  runSetup,
  type DoctorSummaryEntry,
} from "../src/setup.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-setup-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function createFakePackageRoot(baseDir: string): {
  packageRoot: string;
  entrypoint: string;
  skillSource: string;
} {
  const packageRoot = path.join(baseDir, "pkg");
  const distDir = path.join(packageRoot, "dist");
  const skillSource = path.join(packageRoot, "skills", "marshai");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(skillSource, { recursive: true });
  const entrypoint = path.join(distDir, "index.js");
  fs.writeFileSync(entrypoint, "#!/usr/bin/env node\n", "utf8");
  fs.writeFileSync(path.join(skillSource, "SKILL.md"), "# MarshAI Skill\n", "utf8");
  return { packageRoot, entrypoint, skillSource };
}

function createNodeCliShim(
  binDir: string,
  name: string,
  stateFile: string,
  scriptBody: string
): string {
  const shimPath = path.join(binDir, name);
  return makeExecutable(
    shimPath,
    `#!${process.execPath}
const fs = require("node:fs");
const stateFile = ${JSON.stringify(stateFile)};
function readState() {
  if (!fs.existsSync(stateFile)) return { calls: [], mcp: null };
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}
function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
}
const args = process.argv.slice(2);
${scriptBody}
`
  );
}

const fakeDoctor = async (): Promise<DoctorSummaryEntry[]> => [
  {
    name: "codex",
    adapter: "codex",
    enabled: true,
    command: "codex",
    health: { status: "ready", available: true, version: "codex-cli 0.0.0-test" },
  },
];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
    transport: { type: "stdio", command: st.mcp.command, args: st.mcp.args }
  }));
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "add" && args[2] === "marshai" && args[3] === "--") {
  st.mcp = { command: args[4], args: args.slice(5) };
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
  const cfg = fs.existsSync(fsPath) ? JSON.parse(fs.readFileSync(fsPath, "utf8")) : {};
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers.marshai = { type: "stdio", command: args[sep + 1], args: args.slice(sep + 2) };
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
      env: { MARSHAI_HOME: "/custom/home" },
    });

    // Verify Cursor JSON created
    const cursorAfter = JSON.parse(
      fs.readFileSync(path.join(cursorDir, "mcp.json"), "utf8")
    ) as Record<string, any>;
    expect(cursorAfter.mcpServers.marshai).toEqual({
      command: nodePath,
      args: [entrypoint],
    });

    // Verify Claude received `-s user`
    const claudeCalls = (JSON.parse(fs.readFileSync(claudeState, "utf8")) as any).calls as string[][];
    expect(claudeCalls[0]).toEqual([
      "mcp",
      "add",
      "-s",
      "user",
      "marshai",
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

  it("handles missing hosts gracefully in auto mode, fails when explicit CLI host is absent, and updates stale Claude/Codex registrations", async () => {
    const base = makeTempDir();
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
    const codexState = path.join(base, "codex.json");
    fs.writeFileSync(
      codexState,
      JSON.stringify({
        calls: [],
        mcp: { command: "/old-node", args: ["/old/index.js"] },
      })
    );
    createNodeCliShim(
      binDir,
      "codex",
      codexState,
      `
const st = readState();
st.calls.push(args);
if (args[1] === "get") {
  writeState(st);
  console.log(JSON.stringify({ name: "marshai", enabled: true, transport: { type: "stdio", ...st.mcp } }));
  process.exit(0);
}
if (args[1] === "add") {
  const sep = args.indexOf("--");
  st.mcp = { command: args[sep + 1], args: args.slice(sep + 2) };
  writeState(st);
  process.exit(0);
}
process.exit(1);
`
    );

    const claudeState = path.join(base, "claude.json");
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: { marshai: { command: "/old-node", args: ["/old/index.js"] } },
      })
    );
    createNodeCliShim(
      binDir,
      "claude",
      claudeState,
      `
const st = readState();
st.calls.push(args);
writeState(st);
process.exit(0);
`
    );

    const updateReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["codex", "claude"],
      nodePath: "/new-node",
      env: { PATH: binDir },
      skipDoctor: true,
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
    const claudeOps = (JSON.parse(fs.readFileSync(claudeState, "utf8")) as any)
      .calls as string[][];
    expect(claudeOps).toEqual([
      ["mcp", "remove", "-s", "user", "marshai"],
      ["mcp", "add", "-s", "user", "marshai", "--", "/new-node", entrypoint],
    ]);

    // If .claude.json had no marshai yet and `claude mcp add` says "already exists":
    // 1) when re-inspecting .claude.json still finds no entry, stop on conflict without calling remove
    fs.unlinkSync(path.join(homeDir, ".claude.json"));
    const retryState = path.join(base, "claude-retry.json");
    createNodeCliShim(
      binDir,
      "claude",
      retryState,
      `
const st = readState();
st.calls.push(args);
if (args[1] === "add") {
  writeState(st);
  console.error("MCP server marshai already exists in local scope");
  process.exit(1);
}
writeState(st);
process.exit(0);
`
    );
    const conflictStopReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["claude"],
      nodePath: "/new-node",
      env: { PATH: binDir },
      skipDoctor: true,
      skipSkill: true,
    });
    expect(conflictStopReport.ok).toBe(false);
    expect(conflictStopReport.hosts[0]?.status).toBe("error");
    expect(conflictStopReport.hosts[0]?.message).toContain("outside inspected user config");
    const stopCalls = (JSON.parse(fs.readFileSync(retryState, "utf8")) as any)
      .calls as string[][];
    expect(stopCalls.some((c) => c[1] === "remove")).toBe(false);

    // 2) when concurrent .claude.json entry appears right before retry, capture env, retry, and roll back if second add fails
    const concurrentState = path.join(base, "claude-concurrent.json");
    const claudeUserJson = path.join(homeDir, ".claude.json");
    createNodeCliShim(
      binDir,
      "claude",
      concurrentState,
      `
const fsPath = ${JSON.stringify(claudeUserJson)};
const st = readState();
st.calls.push(args);
writeState(st);
if (args[1] === "add") {
  const sep = args.indexOf("--");
  if (args[sep + 1] === "/new-node") {
    if (!st.seeded) {
      st.seeded = true;
      writeState(st);
      fs.writeFileSync(fsPath, JSON.stringify({
        mcpServers: {
          marshai: {
            type: "stdio",
            command: "/orig-node",
            args: ["/orig/index.js"],
            env: { KEEP_ME: "1" },
          },
        },
      }));
      console.error("MCP server marshai already exists in user scope");
      process.exit(1);
    }
    console.error("simulated failure on replacement add");
    process.exit(1);
  }
  const env = {};
  for (let i = 0; i < sep; i++) {
    if (args[i] === "-e" && args[i + 1]) {
      const [k, ...rest] = args[i + 1].split("=");
      env[k] = rest.join("=");
    }
  }
  const cfg = fs.existsSync(fsPath) ? JSON.parse(fs.readFileSync(fsPath, "utf8")) : {};
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers.marshai = { type: "stdio", command: args[sep + 1], args: args.slice(sep + 2), env };
  fs.writeFileSync(fsPath, JSON.stringify(cfg, null, 2));
  process.exit(0);
}
if (args[1] === "remove") {
  const cfg = JSON.parse(fs.readFileSync(fsPath, "utf8"));
  delete cfg.mcpServers.marshai;
  fs.writeFileSync(fsPath, JSON.stringify(cfg, null, 2));
  process.exit(0);
}
process.exit(1);
`
    );
    const concurrentRollback = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["claude"],
      nodePath: "/new-node",
      env: { PATH: binDir },
      skipDoctor: true,
      skipSkill: true,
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
    const concurrentCalls = (JSON.parse(fs.readFileSync(concurrentState, "utf8")) as any)
      .calls as string[][];
    expect(concurrentCalls[2]).toEqual([
      "mcp",
      "add",
      "-s",
      "user",
      "marshai",
      "-e",
      "KEEP_ME=1",
      "--",
      "/new-node",
      entrypoint,
    ]);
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

  it("runs `marshai setup --help` and `--dry-run --json` end-to-end via CLI", () => {
    const base = makeTempDir();
    const homeDir = path.join(base, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    const cliEnv = {
      ...process.env,
      HOME: homeDir,
      MARSHAI_HOME: path.join(homeDir, ".config", "marshai"),
      PATH: path.dirname(process.execPath),
    };

    const helpOut = execFileSync(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "setup", "--help"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: cliEnv,
      }
    );
    expect(helpOut).toContain("marshai setup [options]");
    expect(helpOut).toContain("--dry-run");

    const jsonOut = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/index.ts",
        "setup",
        "--dry-run",
        "--json",
        "--skip-doctor",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: cliEnv,
      }
    );
    const parsed = JSON.parse(jsonOut) as {
      ok: boolean;
      dryRun: boolean;
      entrypoint: string;
      config: { status: string; strategy?: string };
      skills: Array<{ status: string }>;
      strategy?: { name: string; definition_status: string; workspace_status: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.entrypoint).toBe(path.join(REPO_ROOT, "dist", "index.js"));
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
      ["--import", "tsx", "src/index.ts", "setup", "--executor", "--dry-run", "--host", "cursor"],
      ["--import", "tsx", "src/index.ts", "setup", "--strategy", "--dry-run"],
      ["--import", "tsx", "src/index.ts", "setup", "--host", "--dry-run"],
    ]) {
      const badRes = spawnSync(process.execPath, badArgs, {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          MARSHAI_HOME: path.join(homeDir, ".config", "marshai"),
          PATH: path.dirname(process.execPath),
        },
      });
      expect(badRes.status).toBe(1);
      expect(fs.existsSync(path.join(homeDir, ".cursor"))).toBe(false);
    }

    // Valid control `--executor codex --dry-run --json`
    const validExecOut = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/index.ts",
        "setup",
        "--executor",
        "codex",
        "--dry-run",
        "--json",
        "--skip-doctor",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          MARSHAI_HOME: path.join(homeDir, ".config", "marshai"),
          PATH: path.dirname(process.execPath),
        },
      }
    );
    expect(JSON.parse(validExecOut)).toMatchObject({ ok: true, dryRun: true });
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
          env: { PATH: "" },
          force: true,
          dryRun,
          skipMcp: true,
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

  it("distinguishes inspection errors, supports CLAUDE_CONFIG_DIR, preserves env/envFile, rolls back Claude failures, propagates MARSHAI_HOME, checks dist, and resolves PATHEXT", async () => {
    const base = makeTempDir();
    const homeDir = path.join(base, "home");
    const binDir = path.join(base, "bin");
    const { packageRoot, entrypoint } = createFakePackageRoot(base);
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // 1. Codex inspection failures (invalid TOML and unrelated `not found` errors) must return error in dryRun/apply and never call add
    const codexErrState = path.join(base, "codex-err.json");
    for (const errText of [
      "Error parsing config.toml: invalid TOML at line 3",
      "/bin/sh: codex-backend: not found",
      "/bin/sh: 1: /opt/MCP Server/codex-backend: not found",
      "Error: No MCP server named 'marshai-backup' found.",
      "Error: No MCP server named marshai-backup found.",
      "Error: No MCP server named 'MarshAI' found.",
    ]) {
      fs.rmSync(codexErrState, { force: true });
      createNodeCliShim(
        binDir,
        "codex",
        codexErrState,
        `
const st = readState();
st.calls.push(args);
writeState(st);
console.error(${JSON.stringify(errText)});
process.exit(1);
`
      );

      // 2. Malformed ~/.claude.json must return error (dryRun and apply) without calling add
      const claudeBinState = path.join(base, "claude-err.json");
      createNodeCliShim(
        binDir,
        "claude",
        claudeBinState,
        `
const st = readState();
st.calls.push(args);
writeState(st);
process.exit(0);
`
      );
      fs.writeFileSync(path.join(homeDir, ".claude.json"), "{ broken", "utf8");

      for (const dryRun of [true, false]) {
        fs.rmSync(codexErrState, { force: true });
        const errInspect = await runSetup({
          homeDir,
          packageRoot,
          entrypoint,
          hosts: ["codex", "claude"],
          nodePath: "/node",
          env: { PATH: binDir },
          dryRun,
          skipSkill: true,
          skipDoctor: true,
        });
        expect(errInspect.ok).toBe(false);
        expect(errInspect.hosts.map((h) => h.status)).toEqual(["error", "error"]);
        const codexCalls = (JSON.parse(fs.readFileSync(codexErrState, "utf8")) as any).calls as string[][];
        expect(codexCalls).toEqual([["mcp", "get", "marshai", "--json"]]);
      }
      expect(fs.existsSync(claudeBinState)).toBe(false);
    }

    // 3. CLAUDE_CONFIG_DIR isolation + Claude env preservation & rollback on failed replacement add
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: { marshai: { type: "stdio", command: "/node", args: [entrypoint] } },
      })
    );
    const customClaudeDir = path.join(base, "claude-profile");
    fs.mkdirSync(customClaudeDir, { recursive: true });
    const customClaudeJson = path.join(customClaudeDir, ".claude.json");
    fs.writeFileSync(
      customClaudeJson,
      JSON.stringify({
        mcpServers: {
          marshai: {
            type: "stdio",
            command: "/old-node",
            args: ["/old/index.js"],
            env: { CUSTOM_TOKEN: "keep-me" },
          },
        },
      })
    );

    const rollbackState = path.join(base, "claude-rollback.json");
    createNodeCliShim(
      binDir,
      "claude",
      rollbackState,
      `
const fsPath = ${JSON.stringify(customClaudeJson)};
const st = readState();
st.calls.push(args);
writeState(st);
if (args[1] === "remove") {
  const cfg = JSON.parse(fs.readFileSync(fsPath, "utf8"));
  delete cfg.mcpServers.marshai;
  fs.writeFileSync(fsPath, JSON.stringify(cfg, null, 2));
  process.exit(0);
}
if (args[1] === "add") {
  const sep = args.indexOf("--");
  const cmd = args[sep + 1];
  if (cmd === "/new-node") {
    console.error("simulated config lock on add");
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(fsPath, "utf8"));
  cfg.mcpServers = cfg.mcpServers || {};
  const env = {};
  for (let i = 0; i < sep; i++) {
    if (args[i] === "-e" && args[i + 1]) {
      const [k, ...rest] = args[i + 1].split("=");
      env[k] = rest.join("=");
    }
  }
  cfg.mcpServers.marshai = { type: "stdio", command: cmd, args: args.slice(sep + 2), env };
  fs.writeFileSync(fsPath, JSON.stringify(cfg, null, 2));
  process.exit(0);
}
process.exit(1);
`
    );

    const rollbackReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["claude"],
      nodePath: "/new-node",
      env: { PATH: binDir, CLAUDE_CONFIG_DIR: customClaudeDir },
      skipDoctor: true,
    });
    expect(rollbackReport.ok).toBe(false);
    expect(rollbackReport.hosts[0]?.status).toBe("error");
    expect(rollbackReport.hosts[0]?.message).toContain("restored previous registration");
    const restoredJson = JSON.parse(fs.readFileSync(customClaudeJson, "utf8")) as any;
    expect(restoredJson.mcpServers.marshai).toEqual({
      type: "stdio",
      command: "/old-node",
      args: ["/old/index.js"],
      env: { CUSTOM_TOKEN: "keep-me" },
    });
    expect(rollbackReport.skills.some((s) => s.target === path.join(customClaudeDir, "skills", "marshai"))).toBe(true);

    // 4. Cursor envFile + stale type: "http" + MARSHAI_HOME propagation across Cursor, Codex, Claude
    const customMarshaiHome = path.join(base, "custom-marshai-home");
    const cursorCfgPath = path.join(homeDir, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursorCfgPath), { recursive: true });
    fs.writeFileSync(
      cursorCfgPath,
      JSON.stringify({
        mcpServers: {
          marshai: {
            type: "http",
            url: "https://old.example/mcp",
            envFile: "/custom/host.env",
            env: { EXTRA: "1" },
          },
        },
      })
    );

    const codexOkState = path.join(base, "codex-ok.json");
    createNodeCliShim(
      binDir,
      "codex",
      codexOkState,
      `
const st = readState();
st.calls.push(args);
if (args[1] === "get") {
  if (!st.mcp) {
    writeState(st);
    console.error("No MCP server named 'marshai' found.");
    process.exit(1);
  }
  writeState(st);
  console.log(JSON.stringify({ name: "marshai", enabled: true, transport: { type: "stdio", ...st.mcp } }));
  process.exit(0);
}
if (args[1] === "add") {
  const sep = args.indexOf("--");
  const env = {};
  for (let i = 0; i < sep; i++) {
    if (args[i] === "--env" && args[i + 1]) {
      const [k, ...rest] = args[i + 1].split("=");
      env[k] = rest.join("=");
    }
  }
  st.mcp = { command: args[sep + 1], args: args.slice(sep + 2), env };
  writeState(st);
  process.exit(0);
}
process.exit(1);
`
    );

    const claudeOkState = path.join(base, "claude-ok.json");
    createNodeCliShim(
      binDir,
      "claude",
      claudeOkState,
      `
const fsPath = ${JSON.stringify(customClaudeJson)};
const st = readState();
st.calls.push(args);
writeState(st);
if (args[1] === "remove") {
  const cfg = JSON.parse(fs.readFileSync(fsPath, "utf8"));
  delete cfg.mcpServers.marshai;
  fs.writeFileSync(fsPath, JSON.stringify(cfg, null, 2));
  process.exit(0);
}
if (args[1] === "add") {
  const sep = args.indexOf("--");
  const cfg = JSON.parse(fs.readFileSync(fsPath, "utf8"));
  const env = {};
  for (let i = 0; i < sep; i++) {
    if (args[i] === "-e" && args[i + 1]) {
      const [k, ...rest] = args[i + 1].split("=");
      env[k] = rest.join("=");
    }
  }
  cfg.mcpServers.marshai = { type: "stdio", command: args[sep + 1], args: args.slice(sep + 2), env };
  fs.writeFileSync(fsPath, JSON.stringify(cfg, null, 2));
  process.exit(0);
}
process.exit(1);
`
    );

    const propEnv = {
      PATH: binDir,
      MARSHAI_HOME: customMarshaiHome,
      CLAUDE_CONFIG_DIR: customClaudeDir,
    };
    const propReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["cursor", "codex", "claude"],
      nodePath: "/ok-node",
      env: propEnv,
      skipSkill: true,
      skipDoctor: true,
    });
    expect(propReport.ok).toBe(true);
    const cursorSaved = JSON.parse(fs.readFileSync(cursorCfgPath, "utf8")) as any;
    expect(cursorSaved.mcpServers.marshai).toEqual({
      command: "/ok-node",
      args: [entrypoint],
      envFile: "/custom/host.env",
      env: { EXTRA: "1", MARSHAI_HOME: customMarshaiHome },
    });
    const claudeSaved = JSON.parse(fs.readFileSync(customClaudeJson, "utf8")) as any;
    expect(claudeSaved.mcpServers.marshai.env).toEqual({
      CUSTOM_TOKEN: "keep-me",
      MARSHAI_HOME: customMarshaiHome,
    });
    const codexSaved = (JSON.parse(fs.readFileSync(codexOkState, "utf8")) as any).mcp;
    expect(codexSaved.env).toEqual({ MARSHAI_HOME: customMarshaiHome });

    // Second run stays unchanged across Cursor, Codex, and Claude
    const propRepeat = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["cursor", "codex", "claude"],
      nodePath: "/ok-node",
      env: propEnv,
      skipSkill: true,
      skipDoctor: true,
    });
    expect(propRepeat.ok).toBe(true);
    expect(propRepeat.hosts.map((h) => h.status)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);

    // 5. Missing built dist/index.js check fails before touching config/hosts
    const unbuiltPkg = path.join(base, "unbuilt");
    const homeUnbuilt = path.join(base, "home-unbuilt");
    fs.mkdirSync(path.join(unbuiltPkg, "skills", "marshai"), { recursive: true });
    const unbuiltReport = await runSetup({
      homeDir: homeUnbuilt,
      packageRoot: unbuiltPkg,
      env: { PATH: "" },
      skipDoctor: true,
    });
    expect(unbuiltReport.ok).toBe(false);
    expect(unbuiltReport.error).toMatch(/pnpm build/);
    expect(unbuiltReport.config.status).toBe("skipped");
    expect(fs.existsSync(path.join(homeUnbuilt, ".config", "marshai"))).toBe(false);

    // 6. Windows PATHEXT lookup skips extensionless npm shell shim in favor of .cmd/.exe and wraps .cmd for win32 spawn
    const winBin = path.join(base, "winbin");
    fs.mkdirSync(winBin, { recursive: true });
    makeExecutable(path.join(winBin, "codex"), "#!/bin/sh\n");
    const codexCmd = path.join(winBin, "codex.cmd");
    fs.writeFileSync(codexCmd, "@echo off\r\n", { mode: 0o644 });
    const claudeExe = path.join(winBin, "claude.exe");
    fs.writeFileSync(claudeExe, "", { mode: 0o644 });
    expect(
      findExecutableInPath("codex", { PATH: winBin, PATHEXT: ".COM;.EXE;.BAT;.CMD" })
    ).toBe(codexCmd);
    expect(
      findExecutableInPath("claude", { PATH: winBin, PATHEXT: ".EXE;.CMD" })
    ).toBe(claudeExe);
    expect(
      buildHostCliInvocation(
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
        [
          "mcp",
          "add",
          "--env",
          "CACHE=%USERPROFILE%\\cache",
          "marshai",
          "--",
          "C:\\Program Files\\node.exe",
          "C:\\marshai\\dist\\index.js",
        ],
        { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        "win32"
      )
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/v:off",
        "/s",
        "/c",
        '"C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd mcp add --env "CACHE="^%"USERPROFILE"^%"\\cache" marshai -- "C:\\Program Files\\node.exe" C:\\marshai\\dist\\index.js"',
      ],
      windowsVerbatimArguments: true,
    });

    // 7. Strategy setup sync, --strategy none, --skip-strategy, and invalid --strategy handling
    const stratHome = path.join(base, "strat-home");
    const stratPkg = createFakePackageRoot(path.join(base, "strat-pkg"));
    fs.mkdirSync(path.join(stratPkg.packageRoot, "strategies", "edd"), { recursive: true });
    fs.writeFileSync(
      path.join(stratPkg.packageRoot, "strategies", "edd", "STRATEGY.md"),
      "# Strategy v1\n",
      "utf8"
    );
    const stratApplied = await runSetup({
      homeDir: stratHome,
      packageRoot: stratPkg.packageRoot,
      entrypoint: stratPkg.entrypoint,
      strategy: "edd",
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
      skipDoctor: true,
    });
    expect(stratApplied.ok).toBe(true);
    expect(stratApplied.strategy).toMatchObject({
      name: "edd",
      definition_status: "created",
      workspace_status: "created",
    });

    const stratNone = await runSetup({
      homeDir: stratHome,
      packageRoot: stratPkg.packageRoot,
      entrypoint: stratPkg.entrypoint,
      strategy: "none",
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
      skipDoctor: true,
    });
    expect(stratNone.ok).toBe(true);
    expect(stratNone.config.strategy).toBe("none");
    expect(stratNone.strategy?.definition_status).toBe("skipped");

    const stratSkipped = await runSetup({
      homeDir: stratHome,
      packageRoot: stratPkg.packageRoot,
      entrypoint: stratPkg.entrypoint,
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
      skipStrategy: true,
      skipDoctor: true,
    });
    expect(stratSkipped.ok).toBe(true);
    expect(stratSkipped.strategy).toBeUndefined();

    const stratBad = await runSetup({
      homeDir: stratHome,
      packageRoot: stratPkg.packageRoot,
      entrypoint: stratPkg.entrypoint,
      strategy: "../escape",
      dryRun: true,
      env: { PATH: "" },
      skipMcp: true,
      skipSkill: true,
    });
    expect(stratBad.ok).toBe(false);
    expect(stratBad.config.status).toBe("error");
  });
});
