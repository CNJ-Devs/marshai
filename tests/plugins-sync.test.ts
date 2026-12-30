import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { parseSyncCliArgs, PLUGIN_SHELLS, syncPluginShells } from "../scripts/sync-plugins.js";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { createMarshaiServer } from "../src/server.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-plugins-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePluginRepo(): string {
  const sandbox = makeTempDir();
  for (const entry of ["package.json", "assets", "skills", "plugins"]) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(sandbox, entry), { recursive: true });
  }
  return sandbox;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Platform plugin thin shells & SSOT sync (PR #25)", () => {
  it("passes SSOT sync --check with zero drift across all 5 platform shells", () => {
    const result = syncPluginShells(REPO_ROOT, { checkOnly: true });
    expect(result.issues).toEqual([]);
  });

  it("validates manifests, manifest-declared relative paths, MCP configs, and package.json inclusion", () => {
    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")
    ) as { version: string; files: string[] };
    expect(rootPkg.files).toContain("plugins");

    for (const shell of PLUGIN_SHELLS) {
      const shellAbs = path.join(REPO_ROOT, shell.dir);
      const manifestPath = path.join(REPO_ROOT, shell.manifestRelPath);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      expect(manifest.version).toBe(rootPkg.version);

      // Verify manifest-declared relative paths resolve on disk relative to shell.dir
      const declaredPaths: string[] = [];
      if (typeof manifest.logo === "string") declaredPaths.push(manifest.logo);
      if (typeof manifest.mcpServers === "string") declaredPaths.push(manifest.mcpServers);
      if (typeof manifest.skills === "string") declaredPaths.push(manifest.skills);
      if (Array.isArray(manifest.skills)) {
        for (const item of manifest.skills) {
          if (typeof item === "string") declaredPaths.push(item);
        }
      }
      const iface = manifest.interface as Record<string, unknown> | undefined;
      if (iface && typeof iface.logo === "string") declaredPaths.push(iface.logo);
      if (iface && typeof iface.composerIcon === "string") declaredPaths.push(iface.composerIcon);

      for (const rel of declaredPaths) {
        expect(path.isAbsolute(rel), `${shell.id} declared absolute path ${rel}`).toBe(false);
        expect(
          fs.existsSync(path.resolve(shellAbs, rel)),
          `${shell.id} manifest path "${rel}" does not exist`
        ).toBe(true);
      }

      const mcpPath = path.join(REPO_ROOT, shell.mcpConfigRelPath);
      const mcp = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as Record<string, unknown>;

      if (shell.host === "opencode") {
        expect(manifest.name).toBe("@marshai/opencode-plugin");
        expect(mcp.$schema).toBe("https://opencode.ai/config.json");
        const entry = (
          mcp.mcp as Record<
            string,
            {
              type?: string;
              command?: string[];
              enabled?: boolean;
              environment?: Record<string, string>;
            }
          >
        ).marshai;
        expect(entry).toEqual({
          type: "local",
          command: ["npx", "-y", "marshai"],
          enabled: true,
          environment: { MARSHAI_HOST: "opencode" },
        });
      } else {
        expect(manifest.name).toBe("marshai");
        const servers = mcp.mcpServers as Record<
          string,
          { command?: string; args?: string[]; env?: Record<string, string> }
        >;
        expect(servers[shell.mcpServerKey]?.command).toBe("npx");
        expect(servers[shell.mcpServerKey]?.args).toEqual(["-y", "marshai"]);
        expect(servers[shell.mcpServerKey]?.env?.MARSHAI_HOST).toBe(shell.host);
      }

      if (shell.logoRelPath) {
        expect(fs.existsSync(path.join(REPO_ROOT, shell.logoRelPath))).toBe(true);
      }
      expect(fs.existsSync(path.join(REPO_ROOT, shell.skillDirRelPath, "SKILL.md"))).toBe(true);
      expect(fs.existsSync(path.join(REPO_ROOT, shell.skillDirRelPath, "logo.svg"))).toBe(true);
    }
  });

  it("checks launcher links and restores all five compiled MCP configs without rewriting manifests", () => {
    const sandbox = makePluginRepo();
    const diagnostics = {
      antigravity: /MARSHAI_ANTIGRAVITY_SIDECAR/,
      codex: /Codex stdio type/,
      claude: /arguments mismatch/i,
      opencode: /not enabled/i,
      cursor: /command mismatch/i,
    };
    for (const shell of PLUGIN_SHELLS) {
      const file = path.join(sandbox, shell.mcpConfigRelPath);
      const config = JSON.parse(fs.readFileSync(file, "utf8"));
      switch (shell.host) {
        case "antigravity":
          delete config.mcpServers.core.env.MARSHAI_ANTIGRAVITY_SIDECAR;
          break;
        case "codex":
          config.mcpServers.marshai.type = "stdio";
          break;
        case "claude":
          config.mcpServers.marshai.args = ["-y", "another-package"];
          break;
        case "opencode":
          config.mcp.marshai.enabled = false;
          break;
        case "cursor":
          config.mcpServers.marshai.command = "other";
          break;
      }
      fs.writeFileSync(file, JSON.stringify(config));
    }

    const checked = syncPluginShells(sandbox, { checkOnly: true });
    expect(checked.updatedFiles).toEqual([]);
    expect(checked.issues).toHaveLength(PLUGIN_SHELLS.length);
    for (const shell of PLUGIN_SHELLS) {
      const issue = checked.issues.find((item) => item.shell === shell.id);
      expect(issue?.reason).toMatch(diagnostics[shell.host]);
    }

    expect(syncPluginShells(sandbox)).toEqual({
      issues: [],
      updatedFiles: PLUGIN_SHELLS.map((shell) => shell.mcpConfigRelPath),
    });
    for (const shell of PLUGIN_SHELLS) {
      const readConfig = (root: string) =>
        JSON.parse(fs.readFileSync(path.join(root, shell.mcpConfigRelPath), "utf8"));
      expect(readConfig(sandbox)).toEqual(readConfig(REPO_ROOT));
      expect(fs.readFileSync(path.join(sandbox, shell.manifestRelPath), "utf8")).toBe(
        fs.readFileSync(path.join(REPO_ROOT, shell.manifestRelPath), "utf8")
      );
    }
    expect(syncPluginShells(sandbox)).toEqual({ issues: [], updatedFiles: [] });
  });

  it("detects OpenCode bundle drift even when the server link is valid", () => {
    const sandbox = makePluginRepo();
    const rel = "plugins/opencode/opencode.json";
    const file = path.join(sandbox, rel);
    const original = fs.readFileSync(file, "utf8");
    const { mcp } = JSON.parse(original);
    fs.writeFileSync(file, JSON.stringify({ mcp }));
    expect(syncPluginShells(sandbox, { checkOnly: true }).issues).toEqual([
      expect.objectContaining({ path: rel, reason: expect.stringMatching(/compiled plugin bundle/) }),
    ]);
    expect(syncPluginShells(sandbox)).toEqual({ issues: [], updatedFiles: [rel] });
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });

  it("refuses to overwrite corrupt or linked MCP configs during compilation", () => {
    const sandbox = makePluginRepo();
    const corrupt = path.join(sandbox, "plugins/claude/.mcp.json");
    const linked = path.join(sandbox, "plugins/codex/.mcp.json");
    const outside = path.join(makeTempDir(), "outside.json");
    fs.writeFileSync(corrupt, "{");
    fs.writeFileSync(outside, "{}");
    fs.unlinkSync(linked);
    fs.symlinkSync(outside, linked);
    const result = syncPluginShells(sandbox);
    expect(result.updatedFiles).toEqual([]);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ shell: "claude", reason: expect.stringMatching(/invalid JSON/) }),
      expect.objectContaining({ shell: "codex", reason: expect.stringMatching(/symlink/) }),
    ]));
    expect(fs.readFileSync(corrupt, "utf8")).toBe("{");
    expect(fs.readFileSync(outside, "utf8")).toBe("{}");
  });

  it("keeps every live Antigravity plugin-namespaced MCP tool name <= 64 chars and schema-valid", async () => {
    const agyManifest = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "plugins/antigravity/plugin.json"), "utf8")
    ) as { name: string };
    const agyMcp = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "plugins/antigravity/mcp_config.json"), "utf8")
    ) as { mcpServers: Record<string, unknown> };
    const serverKeys = Object.keys(agyMcp.mcpServers);
    expect(serverKeys.length).toBeGreaterThanOrEqual(1);

    const home = makeTempDir("marshai-agy-budget-");
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);
    const server = createMarshaiServer({ marshaiHome: home, configPath });
    const client = new Client({ name: "budget-checker", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(21);

    for (const serverKey of serverKeys) {
      for (const tool of tools) {
        const qualified = `mcp_${agyManifest.name}_${serverKey}_${tool.name}`;
        expect(qualified.length, `${qualified} exceeds 64 chars`).toBeLessThanOrEqual(64);
        expect(qualified).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      }
    }

    await client.close();
    await server.close();
  });

  it("contains GitHub/npm-safe HTTPS Cursor and VS Code one-click MCP install links in README.md", () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");

    const cursorMatch = readme.match(
      /https:\/\/cursor\.com\/en\/install-mcp\?name=marshai&config=([A-Za-z0-9%+/=_-]+)/
    );
    expect(cursorMatch?.[1]).toBeTruthy();
    const cursorJson = JSON.parse(
      Buffer.from(decodeURIComponent(cursorMatch![1]!), "base64").toString("utf8")
    ) as { command: string; args: string[]; env: Record<string, string> };
    expect(cursorJson).toEqual({
      command: "npx",
      args: ["-y", "marshai"],
      env: { MARSHAI_HOST: "cursor" },
    });

    const vscodeMatch = readme.match(
      /https:\/\/vscode\.dev\/redirect\?url=([^\s)]+)/
    );
    expect(vscodeMatch?.[1]).toBeTruthy();
    const vscodeTarget = decodeURIComponent(vscodeMatch![1]!);
    expect(vscodeTarget.startsWith("vscode:mcp/install?")).toBe(true);
    const vscodeJson = JSON.parse(
      decodeURIComponent(vscodeTarget.slice("vscode:mcp/install?".length))
    ) as {
      name: string;
      type: string;
      command: string;
      args: string[];
      env: Record<string, string>;
    };
    expect(vscodeJson).toEqual({
      name: "marshai",
      type: "stdio",
      command: "npx",
      args: ["-y", "marshai"],
      env: { MARSHAI_HOST: "vscode" },
    });
  });

  it("detects drift, nested stale directories, symlinks, missing/corrupt configs, and rejects unknown CLI flags", () => {
    const sandbox = makePluginRepo();

    // 1. Repairable drift: version mismatch (root + nested sidecar package.json), drifted logo, modified skill, missing skill, nested stale file + dir
    const agyManifestPath = path.join(sandbox, "plugins/antigravity/plugin.json");
    const agyManifest = JSON.parse(fs.readFileSync(agyManifestPath, "utf8")) as Record<string, unknown>;
    agyManifest.version = "0.0.1";
    fs.writeFileSync(agyManifestPath, JSON.stringify(agyManifest, null, 2), "utf8");

    const sidecarPkgPath = path.join(sandbox, "plugins/antigravity/sidecars/dashboard/package.json");
    const sidecarPkg = JSON.parse(fs.readFileSync(sidecarPkgPath, "utf8")) as Record<string, unknown>;
    sidecarPkg.version = "0.0.1";
    fs.writeFileSync(sidecarPkgPath, JSON.stringify(sidecarPkg, null, 2), "utf8");

    fs.writeFileSync(path.join(sandbox, "plugins/codex/assets/logo.svg"), "<svg>drifted</svg>", "utf8");
    fs.writeFileSync(
      path.join(sandbox, "plugins/claude/skills/marshai/SKILL.md"),
      "drifted skill",
      "utf8"
    );
    fs.rmSync(path.join(sandbox, "plugins/opencode/.opencode/skills/marshai/logo.svg"));
    fs.mkdirSync(path.join(sandbox, "plugins/cursor/skills/marshai/old/sub"), { recursive: true });
    fs.writeFileSync(
      path.join(sandbox, "plugins/cursor/skills/marshai/old/sub/STALE.md"),
      "stale",
      "utf8"
    );

    const checkBefore = syncPluginShells(sandbox, { checkOnly: true });
    expect(checkBefore.issues.length).toBeGreaterThanOrEqual(6);

    const repaired = syncPluginShells(sandbox, { checkOnly: false });
    expect(repaired.issues).toEqual([]);
    expect(repaired.updatedFiles.length).toBeGreaterThanOrEqual(6);

    const checkAfter = syncPluginShells(sandbox, { checkOnly: true });
    expect(checkAfter.issues).toEqual([]);
    expect(fs.existsSync(path.join(sandbox, "plugins/cursor/skills/marshai/old"))).toBe(false);

    // 2. Unrepairable integrity errors: missing MCP config & symlink inside synced skill dir
    const outsideTarget = path.join(makeTempDir("marshai-outside-"), "evil.txt");
    fs.writeFileSync(outsideTarget, "outside", "utf8");
    fs.symlinkSync(
      outsideTarget,
      path.join(sandbox, "plugins/cursor/skills/marshai/evil-link.md")
    );
    fs.rmSync(path.join(sandbox, "plugins/codex/.mcp.json"));

    const integrity = syncPluginShells(sandbox, { checkOnly: false });
    expect(integrity.issues.some((i) => i.shell === "cursor" && i.reason.includes("symlink"))).toBe(true);
    expect(integrity.issues.some((i) => i.shell === "codex" && i.path.endsWith(".mcp.json"))).toBe(true);

    // 3. CLI flag parser rejects unknown flags so typos cannot fall through to write mode
    expect(parseSyncCliArgs([])).toEqual({ checkOnly: false });
    expect(parseSyncCliArgs(["--", "--check"])).toEqual({ checkOnly: true });
    expect(parseSyncCliArgs(["--chek"]).error).toMatch(/Unknown argument/);

    let failed = false;
    try {
      execFileSync(
        process.execPath,
        ["--import", "tsx", path.join(REPO_ROOT, "scripts/sync-plugins.ts"), "--chek"],
        { stdio: "pipe" }
      );
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});
