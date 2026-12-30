import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { LegionEngine } from "../src/legion/engine.js";
import { loadMembers } from "../src/legion/store.js";
import { TaskRunner } from "../src/runner.js";
import { listTasks } from "../src/store.js";
import type { ExecutorProfileConfig } from "../src/types.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(profile: Partial<ExecutorProfileConfig> = {}, supervision?: "dispatch") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-preflight-"));
  roots.push(home);
  const cwd = fs.mkdtempSync(path.join(home, "workspace-"));
  const cfg = getDefaultConfig();
  cfg.executors.codex = { ...cfg.executors.codex, command: process.execPath, ...profile };
  saveConfig(cfg, path.join(home, "config.json"));
  const runner = new TaskRunner({ marshaiHome: home, supervision });
  return { home, cwd, runner };
}

function installPeer(cwd: string): void {
  // Node treats Codex's exec subcommand as a script name, so this works without an OS shell.
  fs.writeFileSync(path.join(cwd, "exec"), 'require("node:fs").writeFileSync("invoked", process.argv.slice(2).join("\\n")); process.stdin.resume();');
}

describe("zero-subprocess workspace preflight", () => {
  it.each(["run", "resume", "review"] as const)("rejects a non-Git %s before supervisor launch", async kind => {
    const { home, cwd, runner } = fixture({}, "dispatch");
    const fork = vi.spyOn(childProcess, "fork");
    const request = { cwd, sessionId: "existing", prompt: "task" };
    await expect(runner[kind](request)).rejects.toThrow(/trusted Git repository.*--skip-git-repo-check/);
    expect(fork).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, "tasks"))).toBe(false);
  });

  it.each([{}, { n: 3 }, { tasks: ["left", "right"] }])(
    "rejects single and sharded Legion launches before any fork (%j)", async batch => {
      const { home, cwd, runner } = fixture({}, "dispatch");
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Preflight", cwd });
      const fork = vi.spyOn(childProcess, "fork");
      const launch = (target: string) => engine.addWorker({ legionId, name: "worker", brief: "task", cwd: target, ...batch });
      await expect(launch(cwd)).rejects.toThrow(/--skip-git-repo-check/);
      await expect(launch(path.join(cwd, "missing"))).rejects.toThrow(/existing directory/);
      expect(fork).not.toHaveBeenCalled();
      expect(loadMembers(legionId, home).map(member => member.name)).toEqual(["coordinator"]);
      expect(listTasks(10, home)).toEqual([]);
    }
  );

  it.each(["custom", "acp", "claude", "codex"] as const)("checks %s cwd even when Git checks are disabled", async adapter => {
    const { home, cwd, runner } = fixture({ adapter, skipGitRepoCheck: true });
    for (const target of [path.join(cwd, "missing"), path.join(home, "config.json")]) {
      await expect(runner.run({ cwd: target, prompt: "task" })).rejects.toThrow(/existing directory/);
    }
    expect(listTasks(10, home)).toEqual([]);
  });

  it("honors false overrides and treats arguments after -- as positional", async () => {
    for (const extraArgs of [[], ["--", "--skip-git-repo-check"], ["--model", "--skip-git-repo-check"]]) {
      const { cwd, runner } = fixture({ extraArgs, skipGitRepoCheck: true });
      await expect(runner.run({ cwd, prompt: "task", skipGitRepoCheck: false })).rejects.toThrow(/trusted Git/);
      expect(fs.existsSync(path.join(cwd, "invoked"))).toBe(false);
    }
  });

  it.each([
    { request: true, profile: {} },
    { request: undefined, profile: { skipGitRepoCheck: true } },
    { request: false, profile: { extraArgs: ["--skip-git-repo-check"] } },
  ])("propagates explicit Codex exceptions to the actual CLI (%j)", async ({ request, profile }) => {
    const { cwd, runner } = fixture(profile);
    installPeer(cwd);
    const task = await runner.run({ cwd, prompt: "task", skipGitRepoCheck: request, waitMs: 5000 });
    expect(task.status).toBe("completed");
    expect(fs.readFileSync(path.join(cwd, "invoked"), "utf8").split("\n")).toContain("--skip-git-repo-check");
  });

  it("accepts nested Git workspaces and non-Codex directories without granting a skip", async () => {
    const { cwd, runner } = fixture();
    const nested = fs.mkdtempSync(path.join(cwd, "nested-"));
    fs.writeFileSync(path.join(cwd, ".git"), "gitdir: elsewhere");
    const custom = fixture({ adapter: "custom", runArgs: ["exec"] });
    for (const [host, dir] of [[runner, nested], [custom.runner, custom.cwd]] as const) {
      installPeer(dir);
      expect(await host.run({ cwd: dir, prompt: "task", waitMs: 5000 })).toMatchObject({ status: "completed" });
      expect(fs.readFileSync(path.join(dir, "invoked"), "utf8")).not.toContain("--skip-git-repo-check");
    }
  });
});
