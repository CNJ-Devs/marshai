import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  assertValidStrategyName,
  DEFAULT_STRATEGY_NAME,
  ensureWorkspaceDir,
  isValidStrategyName,
  listBundledStrategies,
  listInstalledStrategies,
  resolveStrategyInfo,
  syncStrategyFiles,
} from "../src/strategy.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-strategy-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("strategy & isolated workspace binding", () => {
  it("validates strategy slugs and rejects traversal or invalid characters", () => {
    expect(DEFAULT_STRATEGY_NAME).toBe("edd");
    for (const valid of ["edd", "none", "rapid", "custom_1-a"]) {
      expect(isValidStrategyName(valid)).toBe(true);
      expect(assertValidStrategyName(valid)).toBe(valid);
    }
    for (const invalid of ["", "../etc", "a/b", "UpperCase", "-leading", ".hidden", "has space"]) {
      expect(isValidStrategyName(invalid)).toBe(false);
      expect(() => assertValidStrategyName(invalid)).toThrow(/Invalid strategy name/);
    }
  });

  it("resolves none, edd, and custom strategy paths cleanly without touching disk", () => {
    const home = makeTempDir();

    expect(resolveStrategyInfo("none", home)).toEqual({
      name: "none",
      definition_path: null,
      workspace_path: null,
      installed: false,
    });

    const missingEdd = resolveStrategyInfo(undefined, home);
    expect(missingEdd).toEqual({
      name: "edd",
      definition_path: path.join(home, "strategies", "edd"),
      workspace_path: path.join(home, "workspaces", "edd"),
      installed: false,
    });

    fs.mkdirSync(path.join(home, "strategies", "custom"), { recursive: true });
    expect(resolveStrategyInfo("custom", home)).toEqual({
      name: "custom",
      definition_path: path.join(home, "strategies", "custom"),
      workspace_path: path.join(home, "workspaces", "custom"),
      installed: true,
    });
    expect(listInstalledStrategies(home)).toEqual(["custom"]);
  });

  it("syncs bundled static strategy definitions atomically while preserving isolated workspace artifacts", () => {
    const base = makeTempDir();
    const home = path.join(base, "home");
    const pkgRoot = path.join(base, "pkg");
    const bundledEdd = path.join(pkgRoot, "strategies", "edd");
    fs.mkdirSync(path.join(bundledEdd, "templates"), { recursive: true });
    fs.writeFileSync(path.join(bundledEdd, "STRATEGY.md"), "# EDD v1\n", "utf8");
    fs.writeFileSync(path.join(bundledEdd, "templates", "rubric.md"), "v1\n", "utf8");
    expect(listBundledStrategies(pkgRoot)).toEqual(["edd"]);

    // Dry-run previews creation without writing
    const dryCreate = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: home,
      dryRun: true,
    });
    expect(dryCreate).toMatchObject({
      name: "edd",
      definition_status: "would_create",
      workspace_status: "would_create",
    });
    expect(fs.existsSync(path.join(home, "strategies"))).toBe(false);
    expect(fs.existsSync(path.join(home, "workspaces"))).toBe(false);

    // Apply creates strategies/edd and workspaces/edd
    const created = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: home,
    });
    expect(created).toMatchObject({
      name: "edd",
      definition_status: "created",
      workspace_status: "created",
    });
    expect(
      fs.readFileSync(path.join(home, "strategies", "edd", "STRATEGY.md"), "utf8")
    ).toBe("# EDD v1\n");

    // Populate runtime artifact inside workspaces/edd/ (including custom subdirs)
    const runtimeArtifact = path.join(home, "workspaces", "edd", "evals", "note.txt");
    fs.mkdirSync(path.dirname(runtimeArtifact), { recursive: true });
    fs.writeFileSync(runtimeArtifact, "runtime artifact bytes\n", "utf8");

    // Re-running with unchanged files reports unchanged
    const repeat = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: home,
    });
    expect(repeat).toMatchObject({
      definition_status: "unchanged",
      workspace_status: "unchanged",
    });

    // Upgrading static definition updates files & removes stale static files while preserving workspace verbatim
    fs.writeFileSync(path.join(bundledEdd, "STRATEGY.md"), "# EDD v2\n", "utf8");
    fs.rmSync(path.join(bundledEdd, "templates"), { recursive: true, force: true });

    const dryUpdate = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: home,
      dryRun: true,
    });
    expect(dryUpdate).toMatchObject({
      definition_status: "would_update",
      workspace_status: "unchanged",
    });

    const updated = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: home,
    });
    expect(updated).toMatchObject({
      definition_status: "updated",
      workspace_status: "unchanged",
    });
    expect(
      fs.readFileSync(path.join(home, "strategies", "edd", "STRATEGY.md"), "utf8")
    ).toBe("# EDD v2\n");
    expect(
      fs.existsSync(path.join(home, "strategies", "edd", "templates"))
    ).toBe(false);
    expect(fs.readFileSync(runtimeArtifact, "utf8")).toBe(
      "runtime artifact bytes\n"
    );

    // Works cleanly in pure Core mode ("none") and when bundled strategies directory is absent
    expect(
      syncStrategyFiles({
        strategyName: "none",
        packageRoot: pkgRoot,
        marshaiHome: home,
      })
    ).toEqual({
      name: "none",
      definition_path: null,
      workspace_path: null,
      definition_status: "skipped",
      workspace_status: "skipped",
    });

    const coreOnlyPkg = path.join(base, "core-only-pkg");
    fs.mkdirSync(coreOnlyPkg, { recursive: true });
    const homeCoreOnly = path.join(base, "home-core-only");
    expect(listBundledStrategies(coreOnlyPkg)).toEqual([]);
    const noBundle = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: coreOnlyPkg,
      marshaiHome: homeCoreOnly,
    });
    expect(noBundle).toMatchObject({
      name: "edd",
      definition_status: "not_bundled",
      workspace_status: "created",
    });
  });

  it("refuses symlinked strategy definitions, preserves package safety, detects mode-only updates, and protects aliased workspaces", () => {
    const base = makeTempDir();
    const home = path.join(base, "home");
    const pkgRoot = path.join(base, "pkg");
    const emptyPkg = path.join(base, "empty-pkg");
    fs.mkdirSync(emptyPkg, { recursive: true });
    fs.mkdirSync(path.join(pkgRoot, "strategies", "edd", "bin"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "strategies", "edd", "STRATEGY.md"), "# EDD\n");
    fs.writeFileSync(path.join(pkgRoot, "strategies", "edd", "bin", "check.sh"), "#!/bin/sh\n", {
      mode: 0o644,
    });

    // Mode-only update triggers "updated" and sets executable bit
    const created = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: home,
    });
    expect(created.definition_status).toBe("created");
    fs.chmodSync(path.join(pkgRoot, "strategies", "edd", "bin", "check.sh"), 0o755);
    const modeUpdated = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: home,
    });
    expect(modeUpdated.definition_status).toBe("updated");
    expect(
      fs.statSync(path.join(home, "strategies", "edd", "bin", "check.sh")).mode & 0o111
    ).not.toBe(0);

    // Symlink at strategies/edd must be rejected (both bundled and unbundled)
    const externalDir = path.join(base, "external");
    fs.mkdirSync(externalDir, { recursive: true });
    const symHome = path.join(base, "sym-home");
    fs.mkdirSync(path.join(symHome, "strategies"), { recursive: true });
    fs.symlinkSync(externalDir, path.join(symHome, "strategies", "edd"), "dir");

    const symErr = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: symHome,
    });
    expect(symErr.definition_status).toBe("error");
    expect(symErr.message).toMatch(/symlink/i);

    fs.symlinkSync(externalDir, path.join(symHome, "strategies", "custom"), "dir");
    expect(resolveStrategyInfo("custom", symHome).installed).toBe(false);
    const unbundledSymErr = syncStrategyFiles({
      strategyName: "custom",
      packageRoot: emptyPkg,
      marshaiHome: symHome,
    });
    expect(unbundledSymErr.definition_status).toBe("error");
    expect(unbundledSymErr.message).toMatch(/symlink/i);

    // Aliased <MARSHAI_HOME>/strategies symlink pointing at workspaces preserves live workspace data
    const aliasedHome = path.join(base, "aliased-home");
    const liveWs = path.join(aliasedHome, "workspaces", "edd");
    fs.mkdirSync(liveWs, { recursive: true });
    fs.writeFileSync(path.join(liveWs, "sentinel.txt"), "keep-me", "utf8");
    fs.symlinkSync(
      path.join(aliasedHome, "workspaces"),
      path.join(aliasedHome, "strategies"),
      "dir"
    );
    const aliasedErr = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: pkgRoot,
      marshaiHome: aliasedHome,
    });
    expect(aliasedErr.workspace_status).toBe("error");
    expect(fs.readFileSync(path.join(liveWs, "sentinel.txt"), "utf8")).toBe("keep-me");

    // Non-directory file blocking workspace dir fails closed
    const badWsHome = path.join(base, "bad-ws-home");
    fs.mkdirSync(path.join(badWsHome, "workspaces"), { recursive: true });
    fs.writeFileSync(path.join(badWsHome, "workspaces", "custom"), "file", "utf8");
    expect(() => ensureWorkspaceDir("custom", badWsHome)).toThrow(/Expected directory/);

    // Discovery and write paths fail closed in both symlink orientations
    const wsAliasHome = path.join(base, "ws-alias-home");
    fs.mkdirSync(path.join(wsAliasHome, "strategies", "edd"), { recursive: true });
    fs.writeFileSync(path.join(wsAliasHome, "strategies", "edd", "STRATEGY.md"), "# EDD\n");
    fs.mkdirSync(path.join(wsAliasHome, "workspaces"), { recursive: true });
    fs.symlinkSync(
      path.join(wsAliasHome, "strategies", "edd"),
      path.join(wsAliasHome, "workspaces", "edd"),
      "dir"
    );
    expect(resolveStrategyInfo("edd", wsAliasHome)).toEqual({
      name: "edd",
      definition_path: path.join(wsAliasHome, "strategies", "edd"),
      workspace_path: null,
      installed: false,
    });
    expect(() => ensureWorkspaceDir("edd", wsAliasHome)).toThrow();
    expect(
      syncStrategyFiles({
        strategyName: "edd",
        packageRoot: pkgRoot,
        marshaiHome: wsAliasHome,
      }).workspace_status
    ).toBe("error");

    const defAliasHome = path.join(base, "def-alias-home");
    fs.mkdirSync(path.join(defAliasHome, "workspaces", "edd"), { recursive: true });
    fs.mkdirSync(path.join(defAliasHome, "strategies"), { recursive: true });
    fs.symlinkSync(
      path.join(defAliasHome, "workspaces", "edd"),
      path.join(defAliasHome, "strategies", "edd"),
      "dir"
    );
    expect(resolveStrategyInfo("edd", defAliasHome)).toEqual({
      name: "edd",
      definition_path: path.join(defAliasHome, "strategies", "edd"),
      workspace_path: null,
      installed: false,
    });
    expect(() => ensureWorkspaceDir("edd", defAliasHome)).toThrow();
    expect(
      syncStrategyFiles({
        strategyName: "edd",
        packageRoot: pkgRoot,
        marshaiHome: defAliasHome,
      }).workspace_status
    ).toBe("error");

    expect(resolveStrategyInfo("edd", home)).toEqual({
      name: "edd",
      definition_path: path.join(home, "strategies", "edd"),
      workspace_path: path.join(home, "workspaces", "edd"),
      installed: true,
    });

    // Case-only rename (strategy.md -> STRATEGY.md) and dir->file (templates/old.md -> templates) upgrades
    const upgradePkg = path.join(base, "upgrade-pkg");
    const upgradeHome = path.join(base, "upgrade-home");
    fs.mkdirSync(path.join(upgradePkg, "strategies", "edd", "templates"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(upgradePkg, "strategies", "edd", "strategy.md"),
      "# Lower\n"
    );
    fs.writeFileSync(
      path.join(upgradePkg, "strategies", "edd", "templates", "old.md"),
      "old template\n"
    );
    expect(
      syncStrategyFiles({
        strategyName: "edd",
        packageRoot: upgradePkg,
        marshaiHome: upgradeHome,
      }).definition_status
    ).toBe("created");

    fs.rmSync(path.join(upgradePkg, "strategies", "edd", "strategy.md"));
    fs.writeFileSync(
      path.join(upgradePkg, "strategies", "edd", "STRATEGY.md"),
      "# Upper\n"
    );
    fs.rmSync(path.join(upgradePkg, "strategies", "edd", "templates"), {
      recursive: true,
      force: true,
    });
    fs.writeFileSync(
      path.join(upgradePkg, "strategies", "edd", "templates"),
      "now a file\n"
    );

    const upgraded = syncStrategyFiles({
      strategyName: "edd",
      packageRoot: upgradePkg,
      marshaiHome: upgradeHome,
    });
    expect(upgraded.definition_status).toBe("updated");
    const installedEntries = fs.readdirSync(
      path.join(upgradeHome, "strategies", "edd")
    );
    expect(installedEntries).toContain("STRATEGY.md");
    expect(
      fs.readFileSync(
        path.join(upgradeHome, "strategies", "edd", "STRATEGY.md"),
        "utf8"
      )
    ).toBe("# Upper\n");
    expect(
      fs.statSync(path.join(upgradeHome, "strategies", "edd", "templates")).isFile()
    ).toBe(true);
    expect(
      syncStrategyFiles({
        strategyName: "edd",
        packageRoot: upgradePkg,
        marshaiHome: upgradeHome,
      }).definition_status
    ).toBe("unchanged");
  });

  it("runs `marshai strategy show | list | use` via CLI", () => {
    const base = makeTempDir();
    const home = path.join(base, "home");
    const env = {
      ...process.env,
      HOME: home,
      MARSHAI_HOME: path.join(home, ".config", "marshai"),
      PATH: path.dirname(process.execPath),
    };

    const showDefault = JSON.parse(
      execFileSync(
        process.execPath,
        ["--import", "tsx", "src/index.ts", "strategy", "show"],
        { cwd: REPO_ROOT, encoding: "utf8", env }
      )
    ) as { name: string; installed: boolean; workspace_path: string };
    expect(showDefault.name).toBe("edd");
    expect(showDefault.installed).toBe(false);

    execFileSync(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "strategy", "use", "rapid"],
      { cwd: REPO_ROOT, encoding: "utf8", env }
    );
    expect(
      fs.existsSync(path.join(home, ".config", "marshai", "workspaces", "rapid"))
    ).toBe(true);

    const listRes = JSON.parse(
      execFileSync(
        process.execPath,
        ["--import", "tsx", "src/index.ts", "strategy", "list"],
        { cwd: REPO_ROOT, encoding: "utf8", env }
      )
    ) as { active: string; bundled: string[] };
    expect(listRes.active).toBe("rapid");
    if (fs.existsSync(path.join(REPO_ROOT, "strategies", "edd"))) {
      expect(listRes.bundled).toContain("edd");
    }

    // Failed strategy switch due to non-directory workspace leaves config unchanged
    const blockedWs = path.join(home, ".config", "marshai", "workspaces", "blocked");
    fs.writeFileSync(blockedWs, "not-a-dir", "utf8");
    const blockedUse = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "strategy", "use", "blocked"],
      { cwd: REPO_ROOT, encoding: "utf8", env }
    );
    expect(blockedUse.status).toBe(1);
    expect(
      loadConfig(path.join(home, ".config", "marshai", "config.json")).strategy
    ).toBe("rapid");

    execFileSync(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "strategy", "use", "none"],
      { cwd: REPO_ROOT, encoding: "utf8", env }
    );
    const showNone = JSON.parse(
      execFileSync(
        process.execPath,
        ["--import", "tsx", "src/index.ts", "strategy", "show"],
        { cwd: REPO_ROOT, encoding: "utf8", env }
      )
    ) as { name: string; definition_path: null; workspace_path: null };
    expect(showNone).toEqual({
      name: "none",
      definition_path: null,
      workspace_path: null,
      installed: false,
    });

    const invalidUse = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "strategy", "use", "../bad"],
      { cwd: REPO_ROOT, encoding: "utf8", env }
    );
    expect(invalidUse.status).toBe(1);
  }, 20000);
});
