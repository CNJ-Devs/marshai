import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findExecutableInPath, runSetup, type DoctorSummaryEntry } from "../src/setup.js";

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

    // If .claude.json was absent and `claude mcp add` says "already exists", recover via remove+add
    fs.unlinkSync(path.join(homeDir, ".claude.json"));
    const retryState = path.join(base, "claude-retry.json");
    createNodeCliShim(
      binDir,
      "claude",
      retryState,
      `
const st = readState();
st.calls.push(args);
if (args[1] === "add" && !st.removed) {
  writeState(st);
  console.error("MCP server marshai already exists in user scope");
  process.exit(1);
}
if (args[1] === "remove") {
  st.removed = true;
  writeState(st);
  process.exit(0);
}
writeState(st);
process.exit(0);
`
    );
    const retryReport = await runSetup({
      homeDir,
      packageRoot,
      entrypoint,
      hosts: ["claude"],
      nodePath: "/new-node",
      env: { PATH: binDir },
      skipDoctor: true,
      skipSkill: true,
    });
    expect(retryReport.ok).toBe(true);
    expect(retryReport.hosts[0]?.status).toBe("updated");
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

    const helpOut = execFileSync(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "setup", "--help"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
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
        env: {
          ...process.env,
          HOME: homeDir,
          MARSHAI_HOME: path.join(homeDir, ".config", "marshai"),
          PATH: path.dirname(process.execPath),
        },
      }
    );
    const parsed = JSON.parse(jsonOut) as {
      ok: boolean;
      dryRun: boolean;
      config: { status: string };
      skills: Array<{ status: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.config.status).toBe("would_create");
    expect(parsed.skills[0]?.status).toBe("would_create");
  });
});
