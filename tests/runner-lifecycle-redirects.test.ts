import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupRepoTemplate,
  createTempTracker,
  gitCmd,
  initRepo,
  setupWorktreeRunner,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker("marshai-runner-redir-");

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

afterAll(() => {
  cleanupRepoTemplate();
});

describe("TaskRunner lifecycle worktree validation and redirect rejection", () => {
  it("removes the task directory and detached worktree when run spec validation fails", async () => {
    let spawns = 0;
    const { repo, home, runner } = setupWorktreeRunner(makeTempDir, () => { spawns++; });
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    await expect(runner.run({ cwd: repo, prompt: "Edit", executor: "codex", effort: "max", worktree: true }))
      .rejects.toThrow(/does not support effort="max"/);
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
    for (const dir of ["tasks", "worktrees"]) expect(fs.readdirSync(path.join(home, dir))).toEqual([]);
    expect(spawns).toBe(0);
  });

  it.each(["leaf symlink", "parent redirect"])("GATE_PROPOSAL: rejects a %s replacing a recorded worktree during finalization", async (mode) => {
    const parentRoot = makeTempDir("marshai-redirect-parent-");
    let sibling = "";
    const { repo, runner } = setupWorktreeRunner(makeTempDir, (cwd) => {
      if (mode === "leaf symlink") {
        fs.rmSync(cwd, { recursive: true, force: true });
        fs.symlinkSync(sibling, cwd, "dir");
        return;
      }
      const target = path.join(parentRoot, path.basename(cwd));
      gitCmd(repo, "worktree", "add", "--detach", target);
      fs.renameSync(path.dirname(cwd), `${path.dirname(cwd)}.orig`);
      fs.symlinkSync(parentRoot, path.dirname(cwd), "dir");
    });
    initRepo(repo);
    sibling = path.join(makeTempDir(), "sibling");
    if (mode === "leaf symlink") gitCmd(repo, "worktree", "add", "--detach", sibling);
    const run = await runner.run({ cwd: repo, worktree: true, prompt: "Redirect", waitMs: 5000 });
    expect(run).toMatchObject({
      status: "completed",
      worktreePathVerified: false,
    });
  });

  it("GATE_PROPOSAL: rolls back a failed post-checkout worktree allocation before spawn", async () => {
    let spawns = 0;
    const { repo, home, runner } = setupWorktreeRunner(makeTempDir, () => { spawns++; });
    initRepo(repo);
    const before = gitCmd(repo, "worktree", "list", "--porcelain");
    const hook = path.join(repo, ".git", "hooks", "post-checkout");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await expect(runner.run({ cwd: repo, prompt: "Edit", worktree: true })).rejects.toThrow();
    expect(spawns).toBe(0);
    expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([]);
    expect(fs.existsSync(path.join(home, "tasks")) ? fs.readdirSync(path.join(home, "tasks")) : []).toEqual([]);
    expect(gitCmd(repo, "worktree", "list", "--porcelain")).toBe(before);
  });
});
