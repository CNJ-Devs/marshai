import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import type { SpawnFn } from "../src/types.js";
import {
  createLeasedWorktree,
  createManagedWorktree,
  removeManagedWorktreeSafe,
  stripGitLocationEnv,
} from "../src/worktree.js";
import {
  acquireTargetRepoLease,
  activeTargetRepoLease,
  WorktreeLeaseConflictError,
} from "../src/worktree-lease.js";
import {
  previewWorktreeMerge,
  promoteWorktree,
  type PromoteWorktreeOptions,
} from "../src/worktree-promote.js";
import {
  cleanupRepoTemplate,
  createTempTracker,
  FakeChildProcess,
  initRepo,
  isolatedRunnerEnv,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: stripGitLocationEnv(process.env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initConfiguredRepo(cwd: string): void {
  initRepo(cwd);
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.com");
}

function commitFile(cwd: string, file: string, contents = file): string {
  fs.writeFileSync(path.join(cwd, file), `${contents}\n`, "utf8");
  git(cwd, "add", "--", file);
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", `Update ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

function createImmediateSuccessSpawn(): SpawnFn {
  return () => {
    const child = new FakeChildProcess();
    child.stdin.resume();
    child.stdin.on("end", () => {
      child.stdout.write('{"thread_id":"ses_hardening_1"}\n');
      child.stdout.end();
      child.stderr.end();
      child.exitCode = 0;
      child.emit("close", 0);
    });
    return child as unknown as ChildProcess;
  };
}

function withFakeGitOnPath<T>(scriptBody: string, fn: () => Promise<T>): Promise<T> {
  const shimDir = makeTempDir("marshai-git-shim-");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const shimPath = path.join(shimDir, "git");
  fs.writeFileSync(
    shimPath,
    `#!/bin/sh\nREAL_GIT=${JSON.stringify(realGit)}\n${scriptBody}\nexec "$REAL_GIT" "$@"\n`,
    { mode: 0o755 }
  );
  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${shimDir}${path.delimiter}${originalPath}`;
  return fn().finally(() => {
    process.env.PATH = originalPath;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

afterAll(cleanupRepoTemplate);

describe("CNJ-Devs/marshai#111 worktree safety hardening", () => {
  describe("P0: fail-closed dirty worktree protection on non-forced killMember", () => {
    it("refuses non-forced killMember when git status fails (corrupt or missing .git metadata)", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-home-p0-err-"));
      const repo = fs.realpathSync.native(makeTempDir("marshai-repo-p0-err-"));
      initRepo(repo);
      const configPath = path.join(home, "config.json");
      saveConfig(getDefaultConfig(), configPath);

      const runner = new TaskRunner({
        marshaiHome: home,
        configPath,
        spawnFn: createImmediateSuccessSpawn(),
        env: isolatedRunnerEnv(home),
      });
      const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
      const { legion } = engine.createLegion({ title: "P0 Corrupt Git", cwd: repo });

      const added = await engine.addWorker({
        legionId: legion.legionId,
        name: "worker-corrupt",
        brief: "Work in isolated worktree",
        workspace: "share",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      const wtPath = added.tasks[0]?.worktreePath!;
      expect(wtPath).toBeTruthy();

      // Corrupt the linked .git file so git status exits non-zero.
      fs.writeFileSync(path.join(wtPath, ".git"), "gitdir: /nonexistent/broken/gitdir\n", "utf8");
      fs.writeFileSync(path.join(wtPath, "precious.txt"), "do not lose\n", "utf8");

      await expect(
        engine.killMember({ legionId: legion.legionId, name: "worker-corrupt" })
      ).rejects.toThrow(/unable to verify|clean|force=true/i);

      const member = engine.getStatus(legion.legionId).members.find((m) => m.name === "worker-corrupt")!;
      expect(member.status).not.toBe("killed");
      expect(fs.existsSync(path.join(wtPath, "precious.txt"))).toBe(true);

      // Missing .git must also fail closed rather than falling through to an enclosing repo.
      fs.unlinkSync(path.join(wtPath, ".git"));
      await expect(
        engine.killMember({ legionId: legion.legionId, name: "worker-corrupt" })
      ).rejects.toThrow(/unable to verify|missing valid \.git|force=true/i);
      expect(fs.existsSync(path.join(wtPath, "precious.txt"))).toBe(true);
      engine.dispose();
    });

    it("refuses non-forced killMember when .git is empty/corrupt inside an enclosing repo or git status emits stderr", async () => {
      // Nest MARSHAI_HOME directly inside an enclosing Git repository (e.g. dotfiles repo).
      const enclosingRepo = fs.realpathSync.native(makeTempDir("marshai-enclosing-repo-"));
      initRepo(enclosingRepo);
      const home = path.join(enclosingRepo, ".marshai");
      fs.mkdirSync(home, { recursive: true });
      const repo = fs.realpathSync.native(makeTempDir("marshai-repo-p0-enclosed-"));
      initRepo(repo);
      const configPath = path.join(home, "config.json");
      saveConfig(getDefaultConfig(), configPath);

      const runner = new TaskRunner({
        marshaiHome: home,
        configPath,
        spawnFn: createImmediateSuccessSpawn(),
        env: isolatedRunnerEnv(home),
      });
      const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
      const { legion } = engine.createLegion({ title: "P0 Enclosed & Stderr", cwd: repo });

      const added = await engine.addWorker({
        legionId: legion.legionId,
        name: "worker-enclosed",
        brief: "Work in isolated worktree",
        workspace: "share",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      const wtPath = added.tasks[0]?.worktreePath!;
      const originalDotGit = fs.readFileSync(path.join(wtPath, ".git"), "utf8");

      // Case A: Non-empty stderr from git status on exit 0 (e.g., unreadable subdir warning) must fail closed.
      await withFakeGitOnPath(
        `case " $* " in *" status "*) echo "warning: could not open directory 'secret/': Permission denied" >&2; exit 0 ;; esac`,
        async () => {
          await expect(
            engine.killMember({ legionId: legion.legionId, name: "worker-enclosed" })
          ).rejects.toThrow(/unable to verify|warnings|Permission denied/i);
        }
      );
      expect(fs.existsSync(wtPath)).toBe(true);
      expect(engine.getStatus(legion.legionId).members.find((m) => m.name === "worker-enclosed")?.status).not.toBe("killed");

      // Case B: Empty .git file inside an enclosing repo must NOT climb up to the enclosing repo.
      fs.writeFileSync(path.join(wtPath, ".git"), "", "utf8");
      await expect(
        engine.killMember({ legionId: legion.legionId, name: "worker-enclosed" })
      ).rejects.toThrow(/unable to verify|force=true/i);
      expect(fs.existsSync(wtPath)).toBe(true);

      // Case C: Empty .git directory inside an enclosing repo also must NOT climb up to the enclosing repo.
      fs.unlinkSync(path.join(wtPath, ".git"));
      fs.mkdirSync(path.join(wtPath, ".git"));
      await expect(
        engine.killMember({ legionId: legion.legionId, name: "worker-enclosed" })
      ).rejects.toThrow(/unable to verify|force=true/i);
      expect(fs.existsSync(wtPath)).toBe(true);

      // Restore original .git so cleanup / inspection leaves no broken state.
      fs.rmdirSync(path.join(wtPath, ".git"));
      fs.writeFileSync(path.join(wtPath, ".git"), originalDotGit, "utf8");
      engine.dispose();
    });

    it("refuses non-forced killMember when git status overflows buffer (ENOBUFS) or times out (ETIMEDOUT)", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-home-p0-buf-"));
      const repo = fs.realpathSync.native(makeTempDir("marshai-repo-p0-buf-"));
      initRepo(repo);
      const configPath = path.join(home, "config.json");
      saveConfig(getDefaultConfig(), configPath);

      const runner = new TaskRunner({
        marshaiHome: home,
        configPath,
        spawnFn: createImmediateSuccessSpawn(),
        env: isolatedRunnerEnv(home),
      });
      const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
      const { legion } = engine.createLegion({ title: "P0 Buffer/Timeout", cwd: repo });

      const added = await engine.addWorker({
        legionId: legion.legionId,
        name: "worker-overflow",
        brief: "Work in isolated worktree",
        workspace: "share",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      const wtPath = added.tasks[0]?.worktreePath!;

      // Trigger ENOBUFS by emitting > 1.5 MiB when git status runs.
      await withFakeGitOnPath(
        `case " $* " in *" status "*) ${JSON.stringify(process.execPath)} -e 'process.stdout.write("M " + "x".repeat(1600000) + "\\n")'; exit 0 ;; esac`,
        async () => {
          await expect(
            engine.killMember({ legionId: legion.legionId, name: "worker-overflow" })
          ).rejects.toThrow(/unable to verify|buffer|force=true/i);
        }
      );
      expect(fs.existsSync(wtPath)).toBe(true);
      expect(engine.getStatus(legion.legionId).members.find((m) => m.name === "worker-overflow")?.status).not.toBe("killed");

      // Trigger ETIMEDOUT when git status hangs past the 5s timeout.
      await withFakeGitOnPath(
        `case " $* " in *" status "*) exec ${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 15000)' ;; esac`,
        async () => {
          await expect(
            engine.killMember({ legionId: legion.legionId, name: "worker-overflow" })
          ).rejects.toThrow(/unable to verify|timed out|force=true/i);
        }
      );
      expect(fs.existsSync(wtPath)).toBe(true);
      expect(engine.getStatus(legion.legionId).members.find((m) => m.name === "worker-overflow")?.status).not.toBe("killed");
      engine.dispose();
    }, 15_000);

    it("preserves worktree when a running worker dirties it or breaks git during cancel before exit", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-home-p0-race-"));
      const repo = fs.realpathSync.native(makeTempDir("marshai-repo-p0-race-"));
      initRepo(repo);
      const configPath = path.join(home, "config.json");
      saveConfig(getDefaultConfig(), configPath);

      let mode: "dirty" | "corrupt" = "dirty";
      const runner = new TaskRunner({
        marshaiHome: home,
        configPath,
        env: isolatedRunnerEnv(home),
        spawnFn: (_cmd, _args, opts) => {
          const wt = String(opts.cwd);
          const child = new FakeChildProcess();
          const originalKill = child.kill.bind(child);
          child.kill = (signal?: NodeJS.Signals | number) => {
            if (mode === "dirty") {
              fs.writeFileSync(path.join(wt, "late-write.txt"), "unsaved work\n", "utf8");
            } else {
              fs.writeFileSync(path.join(wt, ".git"), "gitdir: /nonexistent/post-cancel\n", "utf8");
            }
            return originalKill(signal);
          };
          return child as unknown as ChildProcess;
        },
      });
      const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
      const { legion } = engine.createLegion({ title: "P0 Post-Cancel Recheck", cwd: repo });

      // Subcase A: running worker writes an uncommitted file during cancel.
      const addedA = await engine.addWorker({
        legionId: legion.legionId,
        name: "active-writer",
        brief: "Keep running until killed",
        workspace: "share",
        waitMs: 0,
      });
      const wtPathA = addedA.tasks[0]?.worktreePath!;
      expect(git(wtPathA, "status", "--porcelain")).toBe("");

      const killedA = await engine.killMember({ legionId: legion.legionId, name: "active-writer" });
      expect(killedA.member.status).toBe("killed");
      expect(killedA.cancelled).toBe(true);
      expect(killedA.worktreeCleaned).toBe(false);
      expect(killedA.worktreePreservedReason).toMatch(/uncommitted changes/i);
      expect(killedA.member.worktreePath).toBe(wtPathA);
      expect(killedA.message.text).toMatch(/worktree preserved/i);
      expect(fs.readFileSync(path.join(wtPathA, "late-write.txt"), "utf8")).toBe("unsaved work\n");

      // Subcase B: running worker corrupts git metadata during cancel -> fail-closed preserve.
      mode = "corrupt";
      const addedB = await engine.addWorker({
        legionId: legion.legionId,
        name: "active-corrupt",
        brief: "Keep running until killed",
        workspace: "share",
        waitMs: 0,
      });
      const wtPathB = addedB.tasks[0]?.worktreePath!;
      const killedB = await engine.killMember({ legionId: legion.legionId, name: "active-corrupt" });
      expect(killedB.member.status).toBe("killed");
      expect(killedB.worktreeCleaned).toBe(false);
      expect(killedB.worktreePreservedReason).toMatch(/unable to verify/i);
      expect(killedB.member.worktreePath).toBe(wtPathB);
      expect(fs.existsSync(wtPathB)).toBe(true);

      // Explicit force=true still cleans up when authorized.
      const forcedA = await engine.killMember({ legionId: legion.legionId, name: "active-writer", force: true });
      expect(forcedA.worktreeCleaned).toBe(true);
      expect(fs.existsSync(wtPathA)).toBe(false);
      engine.dispose();
    });

    it("re-verifies dirtiness inside the clean lease and avoids --force / rmSync fallback on safe removal", () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-home-p0-lease-"));
      const repo = fs.realpathSync.native(makeTempDir("marshai-repo-p0-lease-"));
      initRepo(repo);
      const { worktreePath } = createManagedWorktree(repo, "tsk-clean-race", home);

      let checkedUnderLease = false;
      const removed = removeManagedWorktreeSafe(worktreePath, repo, home, {
        beforeRemove: (canonicalPath) => {
          checkedUnderLease = canonicalPath === worktreePath;
          // Simulate a concurrent dirty write discovered only once the clean lease is held.
          fs.writeFileSync(path.join(canonicalPath, "raced.txt"), "precious\n", "utf8");
          return git(canonicalPath, "status", "--porcelain").length === 0;
        },
      });
      expect(checkedUnderLease).toBe(true);
      expect(removed).toBe(false);
      expect(fs.readFileSync(path.join(worktreePath, "raced.txt"), "utf8")).toBe("precious\n");

      // Even if a dirty file appears right AFTER beforeRemove returns true, safe removal omits --force and never falls back to rmSync.
      expect(() =>
        removeManagedWorktreeSafe(worktreePath, repo, home, {
          beforeRemove: () => true,
        })
      ).toThrow();
      expect(fs.readFileSync(path.join(worktreePath, "raced.txt"), "utf8")).toBe("precious\n");
    });
  });

  describe("P1: concurrent target-repo promotion lease and strict rollback binding", () => {
    function setupPromoteEnv() {
      const home = fs.realpathSync.native(makeTempDir("marshai-home-p1-"));
      const repo = path.join(home, "repo");
      fs.mkdirSync(repo, { recursive: true });
      initConfiguredRepo(repo);
      const base = commitFile(repo, "base.txt", "base");
      const wtA = createManagedWorktree(repo, "task-a", home).worktreePath;
      const headA = commitFile(wtA, "a.txt", "from-a");
      const wtB = createManagedWorktree(repo, "task-b", home).worktreePath;
      const headB = commitFile(wtB, "b.txt", "from-b");
      return { home, repo, base, wtA, headA, wtB, headB };
    }

    it("rejects concurrent mode='merge' promotions from distinct worktrees into the same target repo", async () => {
      const { home, repo, wtA, wtB } = setupPromoteEnv();
      const repoSubdir = path.join(repo, "nested");
      fs.mkdirSync(repoSubdir);
      const previewA = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtA });
      const previewB = previewWorktreeMerge({ marshaiHome: home, repoDir: repoSubdir, worktreePath: wtB });

      let releaseA!: () => void;
      const inVerify = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });

      const promoteA = promoteWorktree({
        marshaiHome: home,
        repoDir: repo,
        worktreePath: wtA,
        mode: "merge",
        expectedPreviewHash: previewA.preview_hash,
        confirm: true,
        cleanup: true,
        postVerify: async () => {
          expect(activeTargetRepoLease(repo, home)).toBe("promote");
          notifyStarted();
          await inVerify;
          return true;
        },
      });

      await started;

      // A concurrent merge promotion from a DIFFERENT source worktree into the SAME target repo (even via subdir) must reject cleanly.
      await expect(
        promoteWorktree({
          marshaiHome: home,
          repoDir: repoSubdir,
          worktreePath: wtB,
          mode: "merge",
          expectedPreviewHash: previewB.preview_hash,
          confirm: true,
        })
      ).rejects.toBeInstanceOf(WorktreeLeaseConflictError);

      releaseA();
      const resultA = await promoteA;
      expect(resultA).toMatchObject({ promoted: true, mode: "merge", cleanup: { ok: true, removed_count: 1 } });
      expect(activeTargetRepoLease(repo, home)).toBeUndefined();

      // Once A releases the target-repo lease, B can be re-previewed and promoted cleanly.
      const freshB = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtB });
      const resultB = await promoteWorktree({
        marshaiHome: home,
        repoDir: repo,
        worktreePath: wtB,
        mode: "merge",
        expectedPreviewHash: freshB.preview_hash,
        confirm: true,
      });
      expect(resultB).toMatchObject({ promoted: true, mode: "merge" });
      expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("from-a\n");
      expect(fs.readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("from-b\n");
      expect(activeTargetRepoLease(repo, home)).toBeUndefined();
    }, 15_000);

    it("enforces symlink and path-traversal containment on target-repo checkout leases", () => {
      const { home, repo } = setupPromoteEnv();
      const repoLink = path.join(home, "repo-link");
      fs.symlinkSync(repo, repoLink, "dir");
      const homeLink = path.join(home, "home-link");
      fs.symlinkSync(home, homeLink, "dir");

      expect(() => acquireTargetRepoLease({ repoRoot: "../repo", marshaiHome: home })).toThrow(/Invalid target repository/);
      expect(() => acquireTargetRepoLease({ repoRoot: `${repo}/../repo`, marshaiHome: home })).toThrow(/Invalid target repository/);
      expect(() => acquireTargetRepoLease({ repoRoot: repoLink, marshaiHome: home })).toThrow(/symlink/i);
      expect(() => acquireTargetRepoLease({ repoRoot: repo, marshaiHome: homeLink })).toThrow(/symlink/i);

      const outside = makeTempDir("marshai-outside-leases-");
      fs.symlinkSync(outside, path.join(home, "repo-leases"), "dir");
      expect(() => acquireTargetRepoLease({ repoRoot: repo, marshaiHome: home })).toThrow(/symlink/i);
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("serializes/rejects cross-process concurrent merge promotions into the same target repo", async () => {
      const { home, repo, wtA, wtB } = setupPromoteEnv();
      const previewA = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtA });
      const previewB = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtB });

      const script = `
        import { promoteWorktree } from "./src/worktree-promote.ts";
        import { WorktreeLeaseConflictError } from "./src/worktree-lease.ts";
        const [home, repo, wt, hash] = process.argv.slice(1);
        try {
          await promoteWorktree({
            marshaiHome: home,
            repoDir: repo,
            worktreePath: wt,
            mode: "merge",
            expectedPreviewHash: hash,
            confirm: true,
            postVerify: () => new Promise((r) => setTimeout(() => r(true), 250)),
          });
          process.stdout.write("promoted");
        } catch (err) {
          if (err instanceof WorktreeLeaseConflictError) process.stdout.write("conflict");
          else if (err?.code === "stale_preview") process.stdout.write("stale");
          else {
            process.stderr.write(String(err?.stack ?? err));
            process.exit(1);
          }
        }
      `;

      const launch = (wt: string, hash: string) =>
        spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, home, repo, wt, hash], {
          stdio: ["ignore", "pipe", "pipe"],
        });

      const p1 = launch(wtA, previewA.preview_hash);
      const p2 = launch(wtB, previewB.preview_hash);

      const readOut = async (child: ChildProcess) => {
        let out = "";
        let err = "";
        child.stdout?.on("data", (d) => { out += d.toString(); });
        child.stderr?.on("data", (d) => { err += d.toString(); });
        const [code] = await once(child, "exit");
        expect(code, err).toBe(0);
        return out;
      };

      const outcomes = await Promise.all([readOut(p1), readOut(p2)]);
      expect(outcomes.filter((o) => o === "promoted")).toHaveLength(1);
      const nonPromoted = outcomes.filter((o) => o !== "promoted");
      expect(nonPromoted).toHaveLength(1);
      expect(["conflict", "stale"]).toContain(nonPromoted[0]);
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(activeTargetRepoLease(repo, home)).toBeUndefined();
    }, 15_000);

    it("never aborts a foreign MERGE_HEAD during merge rollback and preserves foreign state on squash rollback", async () => {
      const { home, repo, base, wtA, headA, headB } = setupPromoteEnv();
      const gitDir = git(repo, "rev-parse", "--absolute-git-dir");
      const mergeHeadFile = path.join(gitDir, "MERGE_HEAD");

      // Case 1: strategy="merge" encounters a foreign MERGE_HEAD (headB != headA) started right before git merge runs.
      const previewMerge = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtA });
      await withFakeGitOnPath(
        `if [ "$1" = "merge" ] && [ ! -f ${JSON.stringify(mergeHeadFile)} ]; then "$REAL_GIT" merge --no-commit --no-ff ${JSON.stringify(headB)} >/dev/null 2>&1; fi`,
        async () => {
          await expect(
            promoteWorktree({
              marshaiHome: home,
              repoDir: repo,
              worktreePath: wtA,
              mode: "merge",
              strategy: "merge",
              expectedPreviewHash: previewMerge.preview_hash,
              confirm: true,
            })
          ).rejects.toThrow();
        }
      );

      // Foreign MERGE_HEAD (headB) and its staged merge must NOT be aborted by wtA's rollback!
      expect(fs.existsSync(mergeHeadFile)).toBe(true);
      expect(fs.readFileSync(mergeHeadFile, "utf8").trim()).toBe(headB);
      expect(fs.existsSync(path.join(repo, "b.txt"))).toBe(true);
      expect(git(repo, "rev-parse", "HEAD")).toBe(base);

      // Clean up the simulated foreign merge before testing squash.
      git(repo, "merge", "--abort");

      // Case 2: strategy="squash" encounters a foreign MERGE_HEAD -> must NOT abort OR reset!
      const previewSquash = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtA });
      await withFakeGitOnPath(
        `if [ "$1" = "merge" ] && [ ! -f ${JSON.stringify(mergeHeadFile)} ]; then "$REAL_GIT" merge --no-commit --no-ff ${JSON.stringify(headB)} >/dev/null 2>&1; fi`,
        async () => {
          await expect(
            promoteWorktree({
              marshaiHome: home,
              repoDir: repo,
              worktreePath: wtA,
              mode: "merge",
              strategy: "squash",
              expectedPreviewHash: previewSquash.preview_hash,
              confirm: true,
            })
          ).rejects.toThrow();
        }
      );

      expect(fs.existsSync(mergeHeadFile)).toBe(true);
      expect(fs.readFileSync(mergeHeadFile, "utf8").trim()).toBe(headB);
      expect(fs.existsSync(path.join(repo, "b.txt"))).toBe(true);

      git(repo, "merge", "--abort");

      // Case 3: strategy="squash" fails commit hook after a foreign staged file alters the index tree.
      const hooksDir = makeTempDir("marshai-hooks-");
      git(repo, "config", "core.hooksPath", hooksDir);
      const previewSquash2 = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtA });
      const foreignFile = path.join(repo, "foreign-staged.txt");
      fs.writeFileSync(
        path.join(hooksDir, "commit-msg"),
        `#!/bin/sh\nprintf 'foreign\\n' > ${JSON.stringify(foreignFile)}\ngit add ${JSON.stringify(foreignFile)}\nexit 1\n`,
        { mode: 0o755 }
      );
      await expect(
        promoteWorktree({
          marshaiHome: home,
          repoDir: repo,
          worktreePath: wtA,
          mode: "merge",
          strategy: "squash",
          expectedPreviewHash: previewSquash2.preview_hash,
          confirm: true,
        })
      ).rejects.toThrow(/Skipped automatic squash rollback to preserve foreign index changes.*SQUASH_MSG/i);

      expect(fs.existsSync(foreignFile)).toBe(true);
      expect(git(repo, "diff", "--cached", "--name-only")).toContain("foreign-staged.txt");
      expect(headA).not.toBe(headB);

      // Clean up foreign staged state, then confirm own failed merge/squash still rolls back cleanly.
      git(repo, "reset", "--hard", base);
      fs.rmSync(path.join(gitDir, "SQUASH_MSG"), { force: true });
      fs.writeFileSync(path.join(hooksDir, "commit-msg"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

      for (const strategy of ["merge", "squash"] as const) {
        const freshPreview = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtA });
        await expect(
          promoteWorktree({
            marshaiHome: home,
            repoDir: repo,
            worktreePath: wtA,
            mode: "merge",
            strategy,
            expectedPreviewHash: freshPreview.preview_hash,
            confirm: true,
          })
        ).rejects.toThrow();
        expect(git(repo, "status", "--porcelain")).toBe("");
        expect(fs.existsSync(mergeHeadFile)).toBe(false);
        expect(fs.existsSync(path.join(gitDir, "SQUASH_MSG"))).toBe(false);
      }
    }, 15_000);

    it("does not mask an already-landed merge promotion if target-repo lease release throws", async () => {
      const { home, repo, wtA, headA } = setupPromoteEnv();
      const preview = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtA });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const result = await promoteWorktree({
        marshaiHome: home,
        repoDir: repo,
        worktreePath: wtA,
        mode: "merge",
        expectedPreviewHash: preview.preview_hash,
        confirm: true,
        postVerify: () => {
          // Tamper with repo-leases after the merge already landed so repoLease.release() throws.
          const repoLeases = path.join(home, "repo-leases");
          const relocated = path.join(home, "repo-leases-relocated");
          fs.renameSync(repoLeases, relocated);
          fs.symlinkSync(relocated, repoLeases, "dir");
          return true;
        },
      });

      expect(result).toMatchObject({ promoted: true, mode: "merge", post_verify_passed: true });
      expect(git(repo, "rev-parse", "HEAD^2")).toBe(headA);
      expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/failed to release target repository lease/i));
    }, 15_000);
  });

  describe("P2: branch-worktree startup rollback ref cleanup", () => {
    it("records created branch ref & initial head metadata and deletes unchanged branch on startup failure", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-home-p2-branch-"));
      const repo = fs.realpathSync.native(makeTempDir("marshai-repo-p2-branch-"));
      initRepo(repo);
      const base = git(repo, "rev-parse", "HEAD");
      const configPath = path.join(home, "config.json");
      saveConfig(getDefaultConfig(), configPath);

      // Metadata recorded on branch creation, omitted on detached creation.
      const detached = createManagedWorktree(repo, "tsk-detach", home);
      expect(detached).not.toHaveProperty("createdBranch");
      const branched = createManagedWorktree(repo, "tsk-branch", home, {
        branchName: "marshai/meta-check",
      });
      expect(branched.createdBranch).toEqual({
        ref: "refs/heads/marshai/meta-check",
        initialHead: base,
      });

      // Synchronous spawn failure in TaskRunner.run removes checkout AND deletes unchanged newly created branch ref.
      const failingRunner = new TaskRunner({
        marshaiHome: home,
        configPath,
        env: isolatedRunnerEnv(home),
        spawnFn: () => {
          throw new Error("executor spawn boom");
        },
      });
      await expect(
        failingRunner.run({
          cwd: repo,
          prompt: "Fail before spawn",
          worktree: true,
          worktreeBranch: "marshai/rollback-clean",
        })
      ).rejects.toThrow(/executor spawn boom/);

      expect(() => git(repo, "show-ref", "--verify", "refs/heads/marshai/rollback-clean")).toThrow();

      // Asynchronous ENOENT spawn failure (missing binary) also removes checkout and unchanged branch ref.
      const missingCfg = getDefaultConfig();
      missingCfg.executors.codex.command = "/nonexistent/marshai-missing-binary";
      const missingConfigPath = path.join(home, "config-missing.json");
      saveConfig(missingCfg, missingConfigPath);
      const enoentRunner = new TaskRunner({
        marshaiHome: home,
        configPath: missingConfigPath,
        env: isolatedRunnerEnv(home),
      });
      await expect(
        enoentRunner.run({
          cwd: repo,
          prompt: "Fail with ENOENT",
          worktree: true,
          worktreeBranch: "marshai/rollback-enoent",
        })
      ).rejects.toThrow();
      expect(() => git(repo, "show-ref", "--verify", "refs/heads/marshai/rollback-enoent")).toThrow();

      // Re-launching with the same branch name succeeds once rollback cleaned the leaked ref.
      const okRunner = new TaskRunner({
        marshaiHome: home,
        configPath,
        env: isolatedRunnerEnv(home),
        spawnFn: createImmediateSuccessSpawn(),
      });
      const retried = await okRunner.run({
        cwd: repo,
        prompt: "Retry on same branch",
        worktree: true,
        worktreeBranch: "marshai/rollback-clean",
        waitMs: 5000,
      });
      expect(retried.status).toBe("completed");
      expect(git(repo, "rev-parse", "refs/heads/marshai/rollback-clean")).toBe(base);
    }, 15_000);

    it("never deletes pre-existing branches, modified branches, recovered branches, or branches in another worktree", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-home-p2-keep-"));
      const repo = fs.realpathSync.native(makeTempDir("marshai-repo-p2-keep-"));
      initRepo(repo);
      const base = git(repo, "rev-parse", "HEAD");
      const configPath = path.join(home, "config.json");
      saveConfig(getDefaultConfig(), configPath);

      // 1. Pre-existing branch must survive failed branch-worktree creation.
      git(repo, "branch", "marshai/preexisting", base);
      const failingRunner = new TaskRunner({
        marshaiHome: home,
        configPath,
        env: isolatedRunnerEnv(home),
        spawnFn: () => {
          throw new Error("should not reach spawn");
        },
      });
      await expect(
        failingRunner.run({
          cwd: repo,
          prompt: "Collide with pre-existing branch",
          worktree: true,
          worktreeBranch: "marshai/preexisting",
        })
      ).rejects.toThrow();
      expect(git(repo, "rev-parse", "refs/heads/marshai/preexisting")).toBe(base);

      // 2. Modified newly created branch (advanced past initialHead before rollback) must be spared.
      let advancedHead = "";
      const commitThenFailRunner = new TaskRunner({
        marshaiHome: home,
        configPath,
        env: isolatedRunnerEnv(home),
        spawnFn: (_cmd, _args, opts) => {
          advancedHead = commitFile(String(opts.cwd), "committed-before-fail.txt", "keep");
          throw new Error("spawn failed after branch commit");
        },
      });
      await expect(
        commitThenFailRunner.run({
          cwd: repo,
          prompt: "Advance then fail",
          worktree: true,
          worktreeBranch: "marshai/modified-on-start",
        })
      ).rejects.toThrow(/spawn failed after branch commit/);
      expect(advancedHead).not.toBe(base);
      expect(git(repo, "rev-parse", "refs/heads/marshai/modified-on-start")).toBe(advancedHead);

      // 3. Recovered pre-existing reserved worktree & branch must be spared on startup failure.
      const reservedId = "tsk_20261231T060000Z_abc123";
      const reservedCheckout = createManagedWorktree(repo, reservedId, home, {
        branchName: "marshai/recovered-branch",
        baseRef: base,
      });
      const recoveredRunner = new TaskRunner({
        marshaiHome: home,
        configPath,
        env: isolatedRunnerEnv(home),
        spawnFn: () => {
          throw new Error("recovered spawn failed");
        },
      });
      const failedReserved = await recoveredRunner.run({
        taskId: reservedId,
        cwd: repo,
        prompt: "Recover reserved branch worktree",
        worktree: true,
        worktreeBranch: "marshai/recovered-branch",
        baseRef: base,
        legionContext: {
          legionId: "lg_recover",
          memberName: "worker",
          recoverWorktree: true,
        },
      });
      expect(failedReserved.status).toBe("failed");
      expect(fs.existsSync(reservedCheckout.worktreePath)).toBe(true);
      expect(git(repo, "rev-parse", "refs/heads/marshai/recovered-branch")).toBe(base);

      // 4. Branch still referenced by another remaining worktree must be spared on rollback.
      const leased = createLeasedWorktree(repo, "tsk-shared-ref", home, {
        branchName: "marshai/other-wt-ref",
      });
      const extraWt = path.join(home, "extra-wt");
      git(repo, "worktree", "add", "--force", extraWt, "marshai/other-wt-ref");
      try {
        leased.rollback();
      } finally {
        leased.lease.release();
      }
      expect(fs.existsSync(leased.checkout.worktreePath)).toBe(false);
      expect(git(repo, "rev-parse", "refs/heads/marshai/other-wt-ref")).toBe(base);
    }, 15_000);
  });

  describe("P2: already_merged preview flags consistency", () => {
    it("sets both can_merge=false and can_pr=false when worktree HEAD is a strict ancestor of target", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-home-p2-merged-"));
      const repo = path.join(home, "repo");
      fs.mkdirSync(repo, { recursive: true });
      initConfiguredRepo(repo);
      commitFile(repo, "base.txt", "base");

      // Case A: Worktree merged via non-ff merge commit (worktree_head is strict ancestor of target_head).
      const wtMerged = createManagedWorktree(repo, "tsk-merged", home).worktreePath;
      commitFile(wtMerged, "feature.txt", "feature");
      commitFile(repo, "main-only.txt", "main");
      const beforeMerge = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtMerged });
      expect(beforeMerge).toMatchObject({ already_merged: false, can_merge: true, can_pr: true });

      const mergeOpts: PromoteWorktreeOptions = {
        marshaiHome: home,
        repoDir: repo,
        worktreePath: wtMerged,
        mode: "merge",
        strategy: "merge",
        expectedPreviewHash: beforeMerge.preview_hash,
        confirm: true,
      };
      await promoteWorktree(mergeOpts);

      const afterMerge = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtMerged });
      expect(afterMerge.target_head).not.toBe(afterMerge.worktree_head);
      expect(afterMerge).toMatchObject({
        already_merged: true,
        can_merge: false,
        can_pr: false,
      });

      for (const mode of ["merge", "pr"] as const) {
        await expect(
          promoteWorktree({
            marshaiHome: home,
            repoDir: repo,
            worktreePath: wtMerged,
            mode,
            expectedPreviewHash: afterMerge.preview_hash,
            confirm: true,
          })
        ).rejects.toMatchObject({ code: "already_merged" });
      }

      // Case B: Worktree created with zero new commits while main advances ahead.
      const wtNoCommits = createManagedWorktree(repo, "tsk-behind", home).worktreePath;
      commitFile(repo, "main-later.txt", "later");
      const behindPreview = previewWorktreeMerge({ marshaiHome: home, repoDir: repo, worktreePath: wtNoCommits });
      expect(behindPreview.target_head).not.toBe(behindPreview.worktree_head);
      expect(behindPreview).toMatchObject({
        already_merged: true,
        can_merge: false,
        can_pr: false,
      });
    }, 15_000);
  });
});
