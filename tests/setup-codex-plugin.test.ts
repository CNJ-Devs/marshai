import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSetup, type RunSetupOptions } from "../src/setup.js";
import { createFakeCliSpawnFn, createFakePackageRoot, createTempDirTracker } from "./setup-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempDirTracker();
afterEach(cleanupTempDirs);

function fixture() {
  const homeDir = makeTempDir();
  const marshaiHome = path.join(homeDir, "custom home");
  const { packageRoot, entrypoint } = createFakePackageRoot(homeDir);
  const source = path.join(packageRoot, "plugins", "codex");
  fs.cpSync(path.join(import.meta.dirname, "..", "plugins", "codex"), source, { recursive: true });
  const target = path.join(marshaiHome, "codex-marketplace");
  const plugin = path.join(target, "plugins", "marshai");
  const calls: string[][] = [];
  const cli = { market: false, failInstall: false, failRemove: false };
  const setup = (overrides?: RunSetupOptions) => runSetup({
    hosts: ["codex"], plugin: true, homeDir, packageRoot, entrypoint, nodePath: "/opt/node",
    skipDoctor: true, skipSkill: true, skipStrategy: true, env: { MARSHAI_HOME: marshaiHome },
    commandLookup: (name) => name === "codex" ? "/bin/codex" : null,
    spawnFn: createFakeCliSpawnFn((_command, args) => {
      calls.push(args);
      if (args[0] === "mcp" && args[1] === "get") {
        return { code: 0, stdout: JSON.stringify({
          transport: { command: "/opt/node", args: [entrypoint], env: { MARSHAI_HOST: "codex", MARSHAI_HOME: marshaiHome } },
        }) };
      }
      if (args[1] === "marketplace") {
        if (args[2] === "remove" && cli.failRemove) return { code: 1, stderr: "removal rejected" };
        const alreadyAdded = cli.market;
        cli.market = args[2] === "add";
        return { code: 0, stdout: JSON.stringify({ marketplaceName: "marshai-local", alreadyAdded }) };
      }
      if (args[0] === "plugin" && args[1] === "add") {
        return cli.failInstall
          ? { code: 1, stderr: "installation rejected" }
          : { code: 0, stdout: JSON.stringify({ pluginId: "marshai@marshai-local" }) };
      }
      return { code: 1, stderr: "unexpected command" };
    }),
    ...overrides,
  });
  return { marshaiHome, packageRoot, entrypoint, source, target, plugin, calls, cli, setup };
}

describe("Codex Desktop plugin installation", () => {
  it("previews and installs the local bundle even with an existing matching MCP server", async () => {
    const { setup, calls, marshaiHome, packageRoot, entrypoint, target, plugin } = fixture();
    expect((await setup({ dryRun: true })).hosts[0]).toMatchObject({ status: "would_create", target });
    expect(fs.existsSync(marshaiHome)).toBe(false);
    expect(calls.splice(0)).toEqual([["mcp", "get", "marshai", "--json"]]);
    const result = await setup();
    expect(result.ok).toBe(true);
    expect(result.hosts[0]).toMatchObject({ status: "created", target, restartRequired: true });
    expect(calls).toEqual([
      ["mcp", "get", "marshai", "--json"],
      ["plugin", "marketplace", "add", target, "--json"],
      ["plugin", "add", "marshai@marshai-local", "--json"],
    ]);
    const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
    expect(read(path.join(target, ".agents/plugins/marketplace.json"))).toMatchObject({
      name: "marshai-local",
      plugins: [{ name: "marshai", source: { source: "local", path: "./plugins/marshai" } }],
    });
    expect(read(path.join(plugin, ".mcp.json"))).toEqual({
      mcpServers: { marshai: {
        command: "/opt/node", args: [entrypoint], env: { MARSHAI_HOST: "codex", MARSHAI_HOME: marshaiHome },
      } },
    });
    expect(read(path.join(plugin, "runtime.json"))).toEqual({ packageRoot, marshaiHome });
    expect(read(path.join(plugin, ".codex-plugin/plugin.json")).hooks).toBe("./hooks.json");
    for (const file of ["hooks/codex-hook.mjs", "assets/logo.svg", "skills/marshai/SKILL.md"]) {
      expect(fs.statSync(path.join(plugin, file)).isFile()).toBe(true);
    }
    expect((await setup({ dryRun: true })).hosts[0]?.status).toBe("would_update");
    const nodePath = "/path with spaces/node";
    expect((await setup({ nodePath })).hosts[0]?.status).toBe("updated");
    expect(read(path.join(plugin, ".mcp.json")).mcpServers.marshai.command).toBe(nodePath);
    const hooks = read(path.join(plugin, "hooks.json")).hooks;
    const executable = process.platform === "win32" ? `"${nodePath}"` : `'${nodePath}'`;
    for (const event of ["UserPromptSubmit", "Stop"]) {
      expect(hooks[event][0].hooks[0].command).toBe(executable + ' "${PLUGIN_ROOT}/hooks/codex-hook.mjs"');
    }
  });

  it("restores the old marketplace even when Codex cannot unregister a new source", async () => {
    const { setup, cli, plugin } = fixture();
    expect((await setup()).ok).toBe(true);
    cli.market = false;
    cli.failInstall = true;
    cli.failRemove = true;
    const update = await setup({ nodePath: "/new/node" });
    expect(update.ok).toBe(false);
    expect(update.hosts[0]?.message).toMatch(/installation rejected.*removal rejected/);
    const config = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8"));
    expect(config.mcpServers.marshai.command).toBe("/opt/node");
  });

  it("keeps a successful install active when deleting the old backup fails", async () => {
    const { setup, cli, plugin } = fixture();
    expect((await setup()).ok).toBe(true);
    const remove = fs.rmSync;
    const cleanup = vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
      if (String(file).endsWith(".previous")) throw new Error("read-only backup");
      remove(file, options);
    });
    try {
      const update = await setup({ nodePath: "/new/node" });
      expect(update.ok).toBe(true);
      expect(update.hosts[0]).toMatchObject({ status: "updated", message: expect.stringContaining("backup") });
      expect(cli.market).toBe(true);
      const config = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8"));
      expect(config.mcpServers.marshai.command).toBe("/new/node");
    } finally {
      cleanup.mockRestore();
    }
  });

  it("unregisters only a newly added marketplace and restores previous sources on failed updates", async () => {
    const { setup, cli, calls, target, plugin } = fixture();
    cli.failInstall = true;
    expect((await setup()).hosts[0]).toMatchObject({ status: "error", message: expect.stringContaining("installation rejected") });
    expect(calls.at(-1)).toEqual(["plugin", "marketplace", "remove", "marshai-local", "--json"]);
    expect(fs.existsSync(target)).toBe(false);
    cli.failInstall = false;
    expect((await setup()).ok).toBe(true);
    const before = fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8");
    cli.failInstall = true;
    expect((await setup({ nodePath: "/new/node" })).ok).toBe(false);
    expect(calls.at(-1)).toEqual(["plugin", "add", "marshai@marshai-local", "--json"]);
    expect(cli.market).toBe(true);
    expect(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8")).toBe(before);
    expect(calls.filter(([cmd, action]) => cmd === "mcp" && action !== "get")).toEqual([]);
  });

  it("rejects symlinks, unrelated targets and missing bundles without changing Codex", async () => {
    const { setup, calls, source, marshaiHome, target } = fixture();
    fs.mkdirSync(marshaiHome, { recursive: true });
    const outside = makeTempDir();
    fs.symlinkSync(outside, target, "dir");
    expect((await setup()).hosts[0]?.message).toMatch(/symlink/);
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.unlinkSync(target);
    fs.mkdirSync(target);
    expect((await setup()).hosts[0]?.message).toMatch(/unrelated/);
    fs.rmdirSync(target);
    fs.symlinkSync(outside, path.join(source, "redirect"), "dir");
    expect((await setup()).hosts[0]?.message).toMatch(/non-regular plugin asset/);
    fs.renameSync(source, source + ".missing");
    expect((await setup()).ok).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
    expect(calls.every(([cmd, action]) => cmd === "mcp" && action === "get")).toBe(true);
  });
});
