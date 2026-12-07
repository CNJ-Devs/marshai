import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getDefaultConfig,
  initConfig,
  loadConfig,
  resolveExecutorProfile,
  saveConfig,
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
    expect(cfg.executors.codex?.enabled).toBe(true);
    expect(cfg.executors["codex-readonly"]?.sandbox).toBe("read-only");
    expect(cfg.executors.claude?.enabled).toBe(false);
  });

  it("initializes config without overwriting unless force is true", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "config.json");

    const first = initConfig(false, configPath);
    expect(first.created).toBe(true);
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
    expect(resolveExecutorProfile(cfg).name).toBe("codex");
    expect(resolveExecutorProfile(cfg, "codex-readonly").profile.sandbox).toBe(
      "read-only"
    );
    expect(() => resolveExecutorProfile(cfg, "nonexistent")).toThrow(
      /Unknown executor/
    );
    expect(() => resolveExecutorProfile(cfg, "claude")).toThrow(/disabled/);
  });
});
