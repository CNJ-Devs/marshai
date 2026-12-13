import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getDefaultConfig,
  initConfig,
  loadConfig,
  removeRoutingRule,
  resolveActiveStrategy,
  resolveExecutorProfile,
  saveConfig,
  upsertRoutingRule,
} from "../src/config.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("config", () => {
  it("falls back to default config when file does not exist", () => {
    const dir = makeTempDir();
    const cfg = loadConfig(path.join(dir, "missing.json"));
    expect(cfg.defaultExecutor).toBe("codex");
    expect(cfg.strategy).toBe("edd");
    expect(resolveActiveStrategy(cfg)).toBe("edd");
    expect(cfg.executors.codex?.enabled).toBe(true);
    expect(cfg.executors["codex-readonly"]?.sandbox).toBe("read-only");
    expect(cfg.executors.claude?.enabled).toBe(true);
    expect(cfg.executors.antigravity?.enabled).toBe(true);
    expect(cfg.executors.antigravity?.model).toBeUndefined();
    expect(cfg.executors["antigravity-readonly"]?.model).toBeUndefined();
    expect(cfg.executors.codex?.role).toBeTruthy();
    expect(cfg.policy?.allowSelfDelegation).toBe(true);
    expect(cfg.policy?.rules.length).toBeGreaterThan(0);
  });

  it("initializes config without overwriting unless force is true", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "config.json");

    const first = initConfig(false, configPath, "antigravity");
    expect(first.created).toBe(true);
    expect(first.config.defaultExecutor).toBe("antigravity");
    expect(fs.existsSync(configPath)).toBe(true);

    const modified = getDefaultConfig();
    modified.defaultExecutor = "codex-readonly";
    saveConfig(modified, configPath);

    const second = initConfig(false, configPath);
    expect(second.created).toBe(false);
    expect(second.config.defaultExecutor).toBe("codex-readonly");

    const forced = initConfig(true, configPath);
    expect(forced.created).toBe(true);
    expect(forced.config.defaultExecutor).toBe("codex");
  });

  it("resolves enabled profiles and rejects unknown or disabled profiles", () => {
    const cfg = getDefaultConfig();
    cfg.executors.claude.enabled = false;
    expect(resolveExecutorProfile(cfg).name).toBe("codex");
    expect(resolveExecutorProfile(cfg, "codex-readonly").profile.sandbox).toBe(
      "read-only"
    );
    expect(resolveExecutorProfile(cfg, "antigravity").profile.adapter).toBe(
      "antigravity"
    );
    expect(() => resolveExecutorProfile(cfg, "nonexistent")).toThrow(
      /Unknown executor/
    );
    expect(() => resolveExecutorProfile(cfg, "claude")).toThrow(/disabled/);
  });

  it("loads legacy configs without policy and supports routing rule upsert/remove", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "legacy.json");
    const legacy = getDefaultConfig();
    delete legacy.policy;
    saveConfig(legacy, configPath);

    const loaded = loadConfig(configPath);
    expect(loaded.policy).toBeUndefined();

    const withRule = upsertRoutingRule(loaded, {
      id: "ui-polish",
      when: "UI and styling adjustments",
      executor: "antigravity",
      effort: "medium",
    });
    expect(withRule.policy?.rules).toHaveLength(1);
    expect(withRule.policy?.rules[0]?.effort).toBe("medium");

    const updated = upsertRoutingRule(withRule, {
      id: "ui-polish",
      when: "UI and CSS polish",
      executor: "antigravity",
      effort: "low",
    });
    expect(updated.policy?.rules).toHaveLength(1);
    expect(updated.policy?.rules[0]?.effort).toBe("low");

    expect(() =>
      upsertRoutingRule(updated, {
        id: "bad",
        when: "Unknown",
        executor: "missing-profile",
      })
    ).toThrow(/unknown executor/i);

    const removed = removeRoutingRule(updated, "ui-polish");
    expect(removed.removed).toBe(true);
    expect(removed.config.policy?.rules).toHaveLength(0);
    expect(removeRoutingRule(removed.config, "ui-polish").removed).toBe(false);
  });

  it("supports explicit strategy selection including none and rejects unsafe strategy names", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "config.json");

    const initNone = initConfig(false, configPath, undefined, "none");
    expect(initNone.config.strategy).toBe("none");
    expect(resolveActiveStrategy(initNone.config)).toBe("none");

    const switchCustom = initConfig(false, configPath, undefined, "custom-flow");
    expect(switchCustom.config.strategy).toBe("custom-flow");
    expect(resolveActiveStrategy(switchCustom.config)).toBe("custom-flow");

    expect(() => initConfig(false, configPath, undefined, "../escape")).toThrow(
      /Invalid strategy name/
    );
  });
});
