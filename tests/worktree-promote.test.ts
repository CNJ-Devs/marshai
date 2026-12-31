import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createManagedWorktree, stripGitLocationEnv } from "../src/worktree.js";
import { acquireWorktreeLease, activeWorktreeLease, WorktreeLeaseConflictError } from "../src/worktree-lease.js";
import {
  materializeWorktreeBranch, previewWorktreeMerge, promoteWorktree, type PromoteWorktreeOptions,
} from "../src/worktree-promote.js";
import { initRepo as initFixtureRepo, removeTempDir, useRepoTemplate } from "./runner-lifecycle-fixture.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd, env: stripGitLocationEnv(process.env), encoding: "utf8", stdio: "pipe",
  }).trim();
}

function commit(cwd: string, file: string, contents = file) {
  fs.writeFileSync(path.join(cwd, file), contents + "\n");
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-qm", "Test change");
  return git(cwd, "rev-parse", "HEAD");
}

function snapshot(cwd: string) {
  const index = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
  return {
    head: git(cwd, "rev-parse", "HEAD"),
    refs: git(cwd, "show-ref"),
    index: fs.readFileSync(index),
    mtime: fs.statSync(index, { bigint: true }).mtimeNs,
    status: git(cwd, "--no-optional-locks", "status", "--porcelain=v1", "-uall"),
  };
}

describe("worktree preview and promotion", { timeout: 15_000 }, () => {
  let home: string, repo: string, wt: string, base: string, head: string;
  const taskId = "slice4";
  const input = () => ({ marshaiHome: home, repoDir: repo, worktreePath: wt });
  const preview = () => previewWorktreeMerge(input());
  const promote = (hash: string, opts: Partial<PromoteWorktreeOptions> = {}) =>
    promoteWorktree({ ...input(), mode: "merge", expectedPreviewHash: hash, confirm: true, ...opts });

  function origin() {
    const remote = path.join(home, "origin.git");
    git(repo, "init", "--bare", "-q", remote);
    git(repo, "remote", "add", "origin", remote);
    return remote;
  }

  const initRepo = useRepoTemplate(repo => {
    initFixtureRepo(repo);
    git(repo, "branch", "-M", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    const baseSha = commit(repo, "shared file", "base");
    const headSha = commit(repo, "shared file", "worktree");
    git(repo, "reset", "--hard", baseSha);
    return `${baseSha}:${headSha}`;
  });

  beforeEach(() => {
    home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "marshai-promote-")));
    repo = path.join(home, "repo");
    [base, head] = initRepo(repo).split(":");
    wt = createManagedWorktree(repo, taskId, home, { baseRef: head }).worktreePath;
  });

  afterEach(() => {
    removeTempDir(home);
  });

  it("previews the exact tree deterministically without updating refs, files or either index", () => {
    const before = [snapshot(repo), snapshot(wt)];
    const result = preview();
    expect(result).toMatchObject({
      kind: "merge_preview", target_branch: "main", target_head: base, worktree_head: head,
      merge_base_commit: base, merge_tree_oid: git(wt, "rev-parse", "HEAD^{tree}"),
      diff_stats: [{ path: "shared file", added: 1, deleted: 1 }],
      can_merge: true, can_pr: true, already_merged: false, conflicts: [],
      dirty_files: { repo: [], worktree: [] }, preview_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(preview()).toEqual(result);
    expect([snapshot(repo), snapshot(wt)]).toEqual(before);
  });

  it("reports exact conflict paths and leaves both checkouts unchanged", async () => {
    commit(repo, "shared file", "target");
    const before = [snapshot(repo), snapshot(wt)];
    const p = preview();
    expect(p).toMatchObject({ conflicts: ["shared file"], can_merge: false, can_pr: true, merge_base_commit: base });
    await expect(promote(p.preview_hash)).rejects.toMatchObject({ code: "conflict" });
    expect([snapshot(repo), snapshot(wt)]).toEqual(before);
  });

  it("preserves unusual filenames, staged renames and untracked files, blocking dirty promotions", async () => {
    fs.writeFileSync(path.join(repo, " main\nfile"), "dirty");
    git(wt, "mv", "shared file", "renamed file");
    fs.writeFileSync(path.join(wt, "extra"), "extra");
    const before = [snapshot(repo), snapshot(wt)];
    const p = preview();
    expect(p.dirty_files).toEqual({ repo: [" main\nfile"], worktree: ["renamed file", "extra"] });
    expect(p.can_merge || p.can_pr).toBe(false);
    for (const mode of ["merge", "pr"] as const) {
      await expect(promote(p.preview_hash, { mode })).rejects.toMatchObject({ code: "dirty" });
    }
    expect([snapshot(repo), snapshot(wt)]).toEqual(before);
  });

  it.each(["target", "worktree", "dirty"])("rejects %s changes after preview and releases the lease", async change => {
    const { preview_hash } = preview();
    if (change === "dirty") fs.writeFileSync(path.join(wt, "new"), "dirty");
    else commit(change === "target" ? repo : wt, "new");
    const before = [snapshot(repo), snapshot(wt)];
    await expect(promote(preview_hash)).rejects.toMatchObject({ code: "stale_preview" });
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
    expect([snapshot(repo), snapshot(wt)]).toEqual(before);
  });

  it("rejects absent, denied and skipped confirmation before either path mutates Git", async () => {
    const remote = origin();
    const p = preview();
    for (const mode of ["merge", "pr"] as const) {
      for (const confirmFn of [undefined, async () => ({ allowed: false }), async () => ({ allowed: true, source: "skipped" })]) {
        await expect(promote(p.preview_hash, { mode, confirm: undefined, confirmFn }))
          .rejects.toMatchObject({ code: "confirmation_required" });
      }
    }
    expect(git(repo, "rev-parse", "HEAD")).toBe(base);
    expect(git(wt, "branch", "--show-current")).toBe("");
    expect(git(remote, "branch")).toBe("");
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it.each(["agent", "human", "promote"] as const)("respects an active %s lease", async role => {
    const p = preview();
    const lease = acquireWorktreeLease({ ...input(), role });
    try {
      await expect(promote(p.preview_hash)).rejects.toBeInstanceOf(WorktreeLeaseConflictError);
      expect(activeWorktreeLease(wt, home)).toBe(role);
    } finally {
      lease.release();
    }
  });

  it("refreshes the preview after interactive approval while holding the lease", async () => {
    await expect(promote(preview().preview_hash, {
      confirm: undefined, confirmFn: async request => {
        expect(request.mode).toBe("fail-closed");
        expect(activeWorktreeLease(wt, home)).toBe("promote");
        commit(repo, "changed-during-approval");
        return { allowed: true };
      },
    })).rejects.toMatchObject({ code: "stale_preview" });
  });

  it("checks ownership, containment, branch names, and actual checkout before merging", async () => {
    expect(() => previewWorktreeMerge({ ...input(), repoDir: wt })).toThrow(/worktree/);
    expect(() => previewWorktreeMerge({ ...input(), taskId: "../slice4" })).toThrow(/task ID/);
    expect(() => previewWorktreeMerge({ ...input(), targetBranch: "--help" })).toThrow(/branch/);
    const link = path.join(home, "worktrees", "alias");
    fs.symlinkSync(wt, link);
    expect(() => previewWorktreeMerge({ ...input(), worktreePath: link })).toThrow(/worktree/);
    git(repo, "branch", "other");
    const other = previewWorktreeMerge({ ...input(), targetBranch: "other" });
    await expect(promote(other.preview_hash, { targetBranch: "other" })).rejects.toMatchObject({ code: "wrong_target" });
    expect(git(repo, "rev-parse", "HEAD")).toBe(base);
  });

  it("creates a merge commit by default and leaves semantic verification pending", async () => {
    commit(repo, "main-only");
    const p = preview();
    const result = await promote(p.preview_hash);
    expect(result).toMatchObject({ promoted: true, mode: "merge", strategy: "merge", semantic_verification_pending: true });
    expect(git(repo, "rev-parse", "HEAD^2")).toBe(head);
    expect(git(repo, "rev-parse", "HEAD^{tree}")).toBe(p.merge_tree_oid);
    expect(preview().already_merged).toBe(true);
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it("rejects a non-fast-forward ff request with no changes to the target", async () => {
    const target = commit(repo, "main-only");
    await expect(promote(preview().preview_hash, { strategy: "ff" })).rejects.toThrow();
    expect(git(repo, "rev-parse", "HEAD")).toBe(target);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it("reports identical tips and rejects no-op promotion", async () => {
    git(repo, "merge", "--ff-only", head);
    const p = preview();
    expect(p).toMatchObject({ can_merge: false, can_pr: false, already_merged: true });
    await expect(promote(p.preview_hash)).rejects.toMatchObject({ code: "already_merged" });
  });

  it.each(["ff", "squash"] as const)("verifies and cleans the %s result and temporary branch", async strategy => {
    if (strategy === "ff") expect(materializeWorktreeBranch(input())).toBe("marshai/promote-slice4");
    const result = await promote(preview().preview_hash, {
      strategy, cleanup: true, confirm: false, confirmFn: async () => ({ allowed: true }),
      postVerify: async root => {
        expect(root).toBe(repo);
        expect(activeWorktreeLease(wt, home)).toBe("promote");
        return fs.readFileSync(path.join(root, "shared file"), "utf8") === "worktree\n";
      },
    });
    expect(result).toMatchObject({ semantic_verification_pending: false, cleanup: { ok: true, removed_count: 1 } });
    expect(git(repo, "rev-parse", "HEAD^")).toBe(base);
    if (strategy === "ff") expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "branch", "--list")).toBe("* main");
    expect(fs.existsSync(wt)).toBe(false);
  });

  it("keeps the worktree after failed verification", async () => {
    const result = await promote(preview().preview_hash, { cleanup: true, postVerify: () => false });
    expect(result).toMatchObject({ semantic_verification_pending: true, post_verify_passed: false });
    expect(fs.existsSync(wt)).toBe(true);
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it("reports a thrown verifier after landing and preserves the checkout", async () => {
    const result = await promote(preview().preview_hash, {
      cleanup: true, postVerify: async () => { throw new Error("verification failed"); },
    });
    expect(result).toMatchObject({
      promoted: true, semantic_verification_pending: true, post_verify_error: "verification failed",
    });
    expect(fs.existsSync(wt)).toBe(true);
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it("preserves an existing branch even when its name matches the temporary branch convention", async () => {
    git(wt, "switch", "-qc", "marshai/promote-slice4");
    const result = await promote(preview().preview_hash, { cleanup: true });
    expect(result).toMatchObject({ cleanup: { removed_count: 1 } });
    expect(git(repo, "rev-parse", "marshai/promote-slice4")).toBe(head);
  });

  it("does not remove a named worktree that advances during post-verification", async () => {
    git(wt, "switch", "-qc", "owned");
    const result = await promote(preview().preview_hash, {
      cleanup: true, postVerify: () => { commit(wt, "later"); return true; },
    });
    expect(result).toMatchObject({ cleanup: { ok: false, removed_count: 0 } });
    expect(fs.existsSync(path.join(wt, "later"))).toBe(true);
  });

  it.each(["merge", "squash"] as const)("recovers a failed %s commit without leaving a partial merge", async strategy => {
    const hooks = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    git(repo, "config", "core.hooksPath", hooks);
    fs.writeFileSync(path.join(hooks, "commit-msg"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await expect(promote(preview().preview_hash, { strategy, cleanup: true })).rejects.toThrow();
    expect(git(repo, "rev-parse", "HEAD")).toBe(base);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD"))).toBe(false);
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it("materializes explicitly without disturbing staged, unstaged or untracked work", () => {
    git(wt, "mv", "shared file", "staged");
    fs.appendFileSync(path.join(wt, "staged"), "more");
    fs.writeFileSync(path.join(wt, "extra"), "extra");
    const before = snapshot(wt);
    expect(() => materializeWorktreeBranch({ ...input(), branchName: "--bad" })).toThrow();
    expect(() => materializeWorktreeBranch({ ...input(), branchName: "main" })).toThrow();
    expect(materializeWorktreeBranch({ ...input(), branchName: "review" })).toBe("review");
    expect(materializeWorktreeBranch(input())).toBe("review");
    expect(snapshot(wt)).toMatchObject({ ...before, refs: expect.stringContaining("refs/heads/review") });
  });

  it("allows a PR push with a dirty main checkout, then invokes the PR hook under lease", async () => {
    const remote = origin();
    fs.writeFileSync(path.join(repo, "dirty"), "untouched");
    const p = preview();
    expect(p).toMatchObject({ can_merge: false, can_pr: true, dirty_files: { repo: ["dirty"] } });
    await expect(promote(p.preview_hash)).rejects.toMatchObject({ code: "dirty" });
    const createPullRequest = vi.fn(async ({ branch }) => {
      expect(activeWorktreeLease(wt, home)).toBe("promote");
      expect(git(remote, "rev-parse", branch)).toBe(head);
      return "https://example.com/pull/1";
    });
    const result = await promote(p.preview_hash, { mode: "pr", branchName: "review", createPullRequest });
    expect(result).toEqual({
      promoted: true, mode: "pr", branch: "review", remote: "origin", head_commit: head,
      pr_url: "https://example.com/pull/1", semantic_verification_pending: true,
    });
    expect(createPullRequest).toHaveBeenCalledOnce();
    expect(git(wt, "branch", "--show-current")).toBe("review");
    expect(fs.readFileSync(path.join(repo, "dirty"), "utf8")).toBe("untouched");
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it("rejects unsafe remote names and never overwrites a divergent remote branch", async () => {
    const remote = origin();
    const other = commit(repo, "other");
    git(repo, "push", "origin", "HEAD:refs/heads/review");
    const p = preview();
    await expect(promote(p.preview_hash, { mode: "pr", remote: "--mirror" })).rejects.toThrow(/remote/);
    expect(git(wt, "branch", "--show-current")).toBe("");
    await expect(promote(p.preview_hash, { mode: "pr", branchName: "review" })).rejects.toThrow();
    expect(git(remote, "rev-parse", "review")).toBe(other);
    expect(activeWorktreeLease(wt, home)).toBeUndefined();
  });

  it("previews and promotes via the JSON CLI with explicit confirmation and cleanup", () => {
    const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const tsx = createRequire(import.meta.url).resolve("tsx");
    function run(args: string[], status = 0) {
      const result = spawnSync(process.execPath, ["--import", tsx, cli, "worktree", ...args, "--json"], {
        cwd: repo, env: { ...stripGitLocationEnv(process.env), MARSHAI_HOME: home }, encoding: "utf8",
      });
      expect(result.status, result.stderr + result.stdout).toBe(status);
      return JSON.parse(result.stdout);
    }
    const p = run(["preview", taskId]);
    expect(p.preview_hash).toBe(preview().preview_hash);
    const args = ["promote", taskId, "--mode", "merge", "--preview-hash", p.preview_hash, "--cleanup"];
    expect(run(args, 1)).toMatchObject({ ok: false, error: expect.stringMatching(/confirmation/) });
    expect(run([...args, "--yes"])).toMatchObject({ promoted: true, mode: "merge", cleanup: { ok: true } });
    expect(git(repo, "rev-parse", "HEAD^2")).toBe(head);
    expect(fs.existsSync(wt)).toBe(false);
  }, 20_000);
});
