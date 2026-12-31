import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { newDagNode } from "../src/legion/dag.js";
import { LegionEngine } from "../src/legion/engine.js";
import {
  getLegionPaths,
  loadDag,
  loadLegion,
  loadMembers,
  loadPlan,
  loadWargame,
  loadWargameVerdict,
  readBoardMessages,
  saveDag,
  saveMembers,
  saveWargame,
  saveWargameVerdict,
} from "../src/legion/store.js";
import type { WargameVerdict } from "../src/legion/types.js";
import { quotaHit } from "../src/legion/wargame.js";
import { TaskRunner, type RunTaskParams } from "../src/runner.js";
import { createTaskId, getTaskPaths, loadTask, saveTask } from "../src/store.js";
import { getHumanTakeover, resumeHumanTakeover, startHumanTakeover } from "../src/takeover.js";
import { MAX_TIMER_MS, scheduleInterval } from "../src/timers.js";
import type { StructuredTaskResult, TaskRecord } from "../src/types.js";
import { createManagedWorktree } from "../src/worktree.js";
import { inspectWorktreeLease } from "../src/worktree-lease.js";
import {
  createTempTracker,
  gitCmd,
  initRepo,
  isolatedRunnerEnv,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

function configuredRepo(prefix = "marshai-114-repo-"): string {
  const repo = fs.realpathSync.native(makeTempDir(prefix));
  initRepo(repo);
  gitCmd(repo, "config", "user.name", "MarshAI CI Test");
  gitCmd(repo, "config", "user.email", "marshai-ci@example.com");
  return repo;
}

function commitFile(dir: string, file: string, content: string, message = "commit"): string {
  fs.writeFileSync(path.join(dir, file), content);
  gitCmd(dir, "add", "--", file);
  gitCmd(dir, "commit", "-qm", message);
  return gitCmd(dir, "rev-parse", "HEAD");
}

function makeTask(home: string, cwd: string, fields: Partial<TaskRecord> = {}): TaskRecord {
  const taskId = fields.taskId ?? createTaskId();
  const { logPath, outputPath } = getTaskPaths(taskId, home);
  const now = new Date().toISOString();
  const task: TaskRecord = {
    taskId,
    kind: "run",
    status: "completed",
    executor: "codex",
    adapter: "codex",
    sessionId: `ses_${taskId}`,
    cwd,
    logPath,
    outputPath,
    createdAt: now,
    updatedAt: now,
    ...fields,
  };
  saveTask(task, home);
  return task;
}

function structuredResult(
  summary: string,
  status: StructuredTaskResult["status"] = "completed"
): StructuredTaskResult {
  return {
    status,
    summary,
    changed_files: [],
    commands_run: [],
    blockers: [],
    next_steps: [],
  };
}

describe("Issue #114: Legion state hardening invariants", () => {
  describe("1. Finished Mission cannot launch a new DAG worker", () => {
    it("aborts and rolls back an inherited-workspace DAG reservation if the Mission finishes before launch", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-dag-"));
      const cwd = configuredRepo();
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const run = vi.spyOn(runner, "run").mockImplementation(async (params) =>
        makeTask(home, params.cwd, { taskId: params.taskId, legionId: params.legionContext?.legionId, status: "running" })
      );
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "DAG Finish Race", cwd });
      const { lockPath } = getLegionPaths(legionId, home);

      let finishedOnce = false;
      const realUnlink = fs.unlinkSync;
      const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
        realUnlink(target);
        if (!finishedOnce && target === lockPath) {
          const persisted = loadDag(legionId, home);
          if (persisted?.nodes[0]?.dispatchOwner) {
            finishedOnce = true;
            new LegionEngine({ marshaiHome: home, runner }).finishLegion(legionId, "Done early");
          }
        }
      });

      try {
        const dag = await engine.addDagNodes({
          legionId,
          nodes: [{ id: "step1", brief: "Do work", workspace: "inherit" }],
        });
        expect(finishedOnce).toBe(true);
        expect(run).not.toHaveBeenCalled();
        expect(loadLegion(legionId, home)?.status).toBe("finished");
        expect(dag.nodes[0]).toMatchObject({ id: "step1", status: "pending", attempt: 0 });
        expect(dag.nodes[0]?.taskId).toBeUndefined();
        expect(dag.nodes[0]?.dispatchOwner).toBeUndefined();
        expect(loadMembers(legionId, home).map((m) => m.name)).toEqual(["coordinator"]);
        expect(engine.getStatus(legionId).counts.working).toBe(0);
        expect(readBoardMessages(legionId, undefined, home).filter((m) => m.kind === "completion")).toEqual([]);
      } finally {
        unlinkSpy.mockRestore();
      }
    });

    it("aborts and rolls back a worktree DAG reservation if the Mission finishes before launch", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-dag-wt-"));
      const cwd = configuredRepo();
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const run = vi.spyOn(runner, "run").mockImplementation(async (params) =>
        makeTask(home, params.cwd, { taskId: params.taskId, legionId: params.legionContext?.legionId, status: "running" })
      );
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "DAG WT Finish Race", cwd });
      const { lockPath } = getLegionPaths(legionId, home);

      let finishedOnce = false;
      const realUnlink = fs.unlinkSync;
      const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
        realUnlink(target);
        if (!finishedOnce && target === lockPath) {
          const persisted = loadDag(legionId, home);
          if (persisted?.nodes[0]?.dispatchOwner) {
            finishedOnce = true;
            new LegionEngine({ marshaiHome: home, runner }).finishLegion(legionId, "Done early");
          }
        }
      });

      try {
        const dag = await engine.addDagNodes({
          legionId,
          nodes: [{ id: "wtstep", brief: "Work in branch", workspace: "branch" }],
        });
        expect(finishedOnce).toBe(true);
        expect(run).not.toHaveBeenCalled();
        expect(dag.nodes[0]).toMatchObject({ id: "wtstep", status: "pending", attempt: 0 });
        expect(dag.nodes[0]?.taskId).toBeUndefined();
        expect(dag.nodes[0]?.dispatchOwner).toBeUndefined();
        expect(loadMembers(legionId, home).map((m) => m.name)).toEqual(["coordinator"]);
      } finally {
        unlinkSpy.mockRestore();
      }
    });

    it("restores all prior member fields on retried DAG rollback and resets replayed dispatching nodes on finish", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-dag-rollback-"));
      const cwd = configuredRepo("marshai-114-dag-rollback-repo-");
      const altCwd = fs.realpathSync.native(makeTempDir("marshai-114-dag-alt-"));
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const run = vi.spyOn(runner, "run").mockImplementation(async (params) =>
        makeTask(home, params.cwd, {
          taskId: params.taskId,
          legionId: params.legionContext?.legionId,
          executor: params.executor ?? "codex",
          model: params.model,
          status: "failed",
          error: "initial failure",
        })
      );
      const engine = new LegionEngine({ marshaiHome: home, runner });

      // Part A: Retried DAG node with overrides restores full previous member snapshot
      const { legion: { legionId } } = engine.createLegion({ title: "Retry Rollback", cwd });
      await engine.addDagNodes({
        legionId,
        nodes: [{ id: "step1", brief: "Original brief", executor: "codex", model: "orig-model", cwd }],
      });
      const beforeRetry = loadMembers(legionId, home).find((m) => m.name === "step1")!;
      saveMembers(
        legionId,
        loadMembers(legionId, home).map((m) => (m.name === "step1" ? { ...m, autoWakeHops: 2 } : m)),
        home
      );
      const { lockPath } = getLegionPaths(legionId, home);
      let finishedRetry = false;
      const realUnlink = fs.unlinkSync;
      const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
        realUnlink(target);
        if (!finishedRetry && target === lockPath) {
          const persisted = loadDag(legionId, home);
          if (persisted?.nodes[0]?.attempt === 2 && persisted.nodes[0].dispatchOwner) {
            finishedRetry = true;
            new LegionEngine({ marshaiHome: home, runner }).finishLegion(legionId, "Aborted retry");
          }
        }
      });
      try {
        const retried = await engine.retryDagNode({
          legionId,
          nodeId: "step1",
          brief: "Overridden brief",
          executor: "claude",
          model: "new-model",
          cwd: altCwd,
          workspace: "branch",
        });
        expect(finishedRetry).toBe(true);
        expect(run).toHaveBeenCalledTimes(1);
        expect(retried.nodes[0]).toMatchObject({ status: "pending", attempt: 1 });
        expect(retried.nodes[0]?.taskId).toBeUndefined();
        const restored = loadMembers(legionId, home).find((m) => m.name === "step1")!;
        expect(restored).toMatchObject({
          brief: beforeRetry.brief,
          executor: "codex",
          model: "orig-model",
          cwd,
          autoWakeHops: 2,
          taskIds: beforeRetry.taskIds,
          lastTaskId: beforeRetry.lastTaskId,
        });
        expect(restored.worktreeBranch).toBeUndefined();
        expect(restored.currentTaskId).toBeUndefined();
      } finally {
        unlinkSpy.mockRestore();
      }

      // Part B: Replayed reservation (reservedInBatch=false) resets out of "dispatching"
      const { legion: { legionId: replayId } } = engine.createLegion({ title: "Replay Rollback", cwd });
      const crashedTaskId = createTaskId();
      const now = new Date().toISOString();
      saveDag(
        replayId,
        {
          legionId: replayId,
          updatedAt: now,
          nodes: [
            {
              ...newDagNode({ id: "replay", brief: "Replay me", cwd }),
              status: "dispatching",
              attempt: 1,
              taskId: crashedTaskId,
              dispatchedAt: now,
            },
          ],
        },
        home
      );
      const { lockPath: replayLock } = getLegionPaths(replayId, home);
      let finishedReplay = false;
      const replaySpy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
        realUnlink(target);
        if (!finishedReplay && target === replayLock) {
          const persisted = loadDag(replayId, home);
          if (persisted?.nodes[0]?.dispatchOwner) {
            finishedReplay = true;
            new LegionEngine({ marshaiHome: home, runner }).finishLegion(replayId, "Done during replay");
          }
        }
      });
      try {
        const dag = await engine.reconcileDag(replayId);
        expect(finishedReplay).toBe(true);
        expect(run).toHaveBeenCalledTimes(1);
        expect(dag.nodes[0]).toMatchObject({ id: "replay", status: "pending" });
        expect(dag.nodes[0]?.taskId).toBeUndefined();
        expect(dag.nodes[0]?.dispatchOwner).toBeUndefined();
      } finally {
        replaySpy.mockRestore();
      }
    });
  });

  describe("2. CLI takeover hold and release stay synchronized with Mission workers", () => {
    it("reflects direct takeover holds in active Mission counts and clears waiting_for_human on --no-continue release", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-takeover-"));
      const cwd = configuredRepo();
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const run = vi.spyOn(runner, "run").mockImplementation(async (params) => {
        const taskId = params.taskId ?? createTaskId();
        const { worktreePath } = createManagedWorktree(cwd, taskId, home, { branchName: params.worktreeBranch });
        return makeTask(home, cwd, {
          taskId,
          legionId: params.legionId ?? params.legionContext?.legionId,
          status: "completed",
          worktree: true,
          worktreePath,
          worktreePathVerified: true,
          sessionId: "ses_builder",
        });
      });
      const resume = vi.spyOn(runner, "resume").mockImplementation(async (params) =>
        makeTask(home, cwd, {
          kind: "resume",
          parentTaskId: params.taskId,
          legionId: params.legionId ?? params.legionContext?.legionId,
          sessionId: params.sessionId,
          status: "completed",
        })
      );
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Takeover Sync", cwd });
      const { tasks: [task] } = await engine.addWorker({
        legionId,
        name: "builder",
        brief: "Implement feature",
        workspace: "branch",
      });
      expect(loadMembers(legionId, home).find((m) => m.name === "builder")?.status).toBe("waiting");

      // Direct takeover hold (as created by CLI / external startHumanTakeover)
      await startHumanTakeover({ taskId: task.taskId, reason: "Manual tweak", marshaiHome: home });
      expect(loadMembers(legionId, home).find((m) => m.name === "builder")?.status).toBe("waiting_for_human");
      const heldOverview = engine.buildOverview(legionId);
      expect(heldOverview.counts.waitingForHuman).toBe(1);
      expect(heldOverview.counts.waiting).toBe(0);
      expect(heldOverview.humanInterventions).toEqual([
        expect.objectContaining({ member: "builder", taskId: task.taskId, tier: "deep_takeover", activeTakeover: true }),
      ]);

      // Even if members.json had stale "waiting" status while an active hold exists, read-side overview still reflects it
      saveMembers(
        legionId,
        loadMembers(legionId, home).map((m) => (m.name === "builder" ? { ...m, status: "waiting" as const } : m)),
        home
      );
      const reconciledHeld = engine.buildOverview(legionId);
      expect(reconciledHeld.counts.waitingForHuman).toBe(1);
      expect(reconciledHeld.counts.waiting).toBe(0);
      expect(reconciledHeld.humanInterventions).toHaveLength(1);

      // Restore waiting_for_human and release without continuing (equivalent to CLI --no-continue)
      saveMembers(
        legionId,
        loadMembers(legionId, home).map((m) =>
          m.name === "builder" ? { ...m, status: "waiting_for_human" as const } : m
        ),
        home
      );
      await resumeHumanTakeover({ taskId: task.taskId, marshaiHome: home });
      expect(getHumanTakeover(task.taskId, home)?.status).toBe("resumed");
      expect(inspectWorktreeLease(task.worktreePath!, home).active).toBe(false);
      expect(loadMembers(legionId, home).find((m) => m.name === "builder")?.status).toBe("waiting");
      const releasedOverview = engine.buildOverview(legionId);
      expect(releasedOverview.counts.waitingForHuman).toBe(0);
      expect(releasedOverview.counts.waiting).toBe(1);
      expect(releasedOverview.humanInterventions).toEqual([]);

      // Worker is NOT stranded — subsequent wake and model switch succeed cleanly
      const wakeResult = await engine.postMessage({
        legionId,
        author: "coordinator",
        text: "@builder continue after manual edit",
        wake: true,
      });
      expect(wakeResult.woken).toEqual(["builder"]);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(1);

      // Re-hold and finish the mission: continuing without --no-continue must give the actionable hint
      await startHumanTakeover({ taskId: task.taskId, reason: "Post-finish hold", marshaiHome: home });
      engine.finishLegion(legionId, "Done");
      await expect(engine.resumeTaskTakeover({ taskId: task.taskId, runner })).rejects.toThrow(/--no-continue/);
      await expect(engine.resumeMemberTakeover({ legionId, name: "builder" })).rejects.toThrow(/--no-continue/);
      const releasedAfterFinish = await engine.resumeTaskTakeover({ taskId: task.taskId });
      expect(releasedAfterFinish?.takeover.status).toBe("resumed");
    });

    it.skipIf(process.platform === "win32")(
      "synchronizes real CLI `marshai takeover` and `marshai takeover resume [--no-continue]` with Mission state",
      async () => {
        const home = fs.realpathSync.native(makeTempDir("marshai-114-cli-home-"));
        const repo = configuredRepo("marshai-114-cli-repo-");
        commitFile(repo, "README.md", "init\n", "init");
        const script = `
          const fs = require("node:fs");
          const prompt = fs.readFileSync(0, "utf8");
          const marker = {
            taskId: process.env.MARSHAI_TASK_ID,
            legionId: process.env.MARSHAI_LEGION_ID,
            memberName: process.env.MARSHAI_MEMBER_NAME,
            prompt,
          };
          fs.writeFileSync("run-marker.json", JSON.stringify(marker));
          process.stdout.write(JSON.stringify({ session_id: "ses_cli_worker", text: "Done" }));
        `;
        saveConfig(
          {
            ...getDefaultConfig(),
            defaultExecutor: "fixture",
            executors: {
              fixture: {
                adapter: "custom",
                command: process.execPath,
                runArgs: ["-e", script],
                resumeArgs: ["-e", script],
                enabled: true,
                sandbox: "workspace-write",
                useOutputSchema: false,
              },
            },
          },
          path.join(home, "config.json")
        );
        const runner = new TaskRunner({ marshaiHome: home, env: isolatedRunnerEnv(home) });
        const engine = new LegionEngine({ marshaiHome: home, runner });
        const { legion: { legionId } } = engine.createLegion({ title: "CLI Takeover Mission", cwd: repo });
        const { tasks: [parent] } = await engine.addWorker({
          legionId,
          name: "builder",
          brief: "Draft work",
          workspace: "branch",
          waitMs: 10_000,
        });
        expect(parent.legionId).toBe(legionId);
        const wt = parent.worktreePath!;

        const cli = (...args: string[]) =>
          spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "takeover", ...args, "--json"], {
            env: { ...isolatedRunnerEnv(home), MARSHAI_HOME: home },
            encoding: "utf8",
            timeout: 20_000,
          });

        // 1. CLI takeover creates hold & updates Mission member + counts
        const hold = cli(parent.taskId, "--reason", "CLI manual edit");
        expect(hold.status, hold.stderr || hold.stdout).toBe(0);
        expect(JSON.parse(hold.stdout)).toMatchObject({
          taskId: parent.taskId,
          status: "waiting_for_human",
          tier: "deep_takeover",
        });
        expect(loadMembers(legionId, home).find((m) => m.name === "builder")?.status).toBe("waiting_for_human");
        expect(engine.buildOverview(legionId)).toMatchObject({
          counts: { waitingForHuman: 1, waiting: 0 },
          humanInterventions: [expect.objectContaining({ member: "builder", taskId: parent.taskId })],
        });

        // 2. CLI resume --no-continue releases lease & unstrands Mission member
        const release = cli("resume", parent.taskId, "--no-continue");
        expect(release.status, release.stderr || release.stdout).toBe(0);
        expect(JSON.parse(release.stdout)).toMatchObject({ takeover: { status: "resumed" } });
        expect(inspectWorktreeLease(wt, home).active).toBe(false);
        expect(loadMembers(legionId, home).find((m) => m.name === "builder")?.status).toBe("waiting");
        expect(engine.buildOverview(legionId)).toMatchObject({
          counts: { waitingForHuman: 0, waiting: 1 },
          humanInterventions: [],
        });

        // 3. Re-hold and CLI resume WITH continuation propagates legionId + memberName and tracks new task on member
        const holdAgain = cli(parent.taskId, "--reason", "Second edit");
        expect(holdAgain.status, holdAgain.stderr || holdAgain.stdout).toBe(0);
        fs.writeFileSync(path.join(wt, "cli-edit.txt"), "edited via cli\n");
        const continued = cli("resume", parent.taskId, "Verify CLI edit", "--wait-ms", "10000");
        expect(continued.status, continued.stderr || continued.stdout).toBe(0);
        const resumedPayload = JSON.parse(continued.stdout);
        expect(resumedPayload.takeover.status).toBe("resumed");
        expect(resumedPayload.task).toMatchObject({ status: "completed", parent_task_id: parent.taskId });
        const nextTaskId = resumedPayload.task.task_id as string;
        expect(loadTask(nextTaskId, home)?.legionId).toBe(legionId);
        const marker = JSON.parse(fs.readFileSync(path.join(wt, "run-marker.json"), "utf8"));
        expect(marker).toMatchObject({ taskId: nextTaskId, legionId, memberName: "builder" });
        const builder = loadMembers(legionId, home).find((m) => m.name === "builder")!;
        expect(builder.status).toBe("waiting");
        expect(builder.lastTaskId).toBe(nextTaskId);
        expect(builder.taskIds).toContain(nextTaskId);
      },
      30_000
    );
  });

  describe("3. Wargame promotion reservation prevents concurrent revise/dismiss races", () => {
    it("holds a transient promotion reservation through promotion and publication, and rolls it back cleanly on failure", async () => {
      // Simulate clean Linux CI with empty global git config
      vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");

      const home = fs.realpathSync.native(makeTempDir("marshai-114-wg-promote-"));
      const repo = configuredRepo("marshai-114-wg-repo-");
      commitFile(repo, "base.txt", "base\n", "base");
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      vi.spyOn(runner, "run").mockImplementation(async (input: RunTaskParams) => {
        const taskId = input.taskId!;
        const { worktreePath } = createManagedWorktree(repo, taskId, home, {
          branchName: input.worktreeBranch,
          baseRef: input.baseRef,
        });
        return makeTask(home, repo, {
          taskId,
          legionId: input.legionId,
          executor: input.executor!,
          sandbox: input.sandbox,
          worktree: true,
          worktreePath,
          worktreePathVerified: true,
        });
      });

      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId }, wargame } = await engine.createWargame({
        cwd: repo,
        goal: "Implement feature",
        candidates: ["codex"],
      });
      const wt = loadTask(wargame.candidates[0]!.taskId!, home)!.worktreePath!;
      const winnerHead = commitFile(wt, "feature.txt", "winner\n", "winner");

      // 1. Failed promotion (declined confirmation) must hold reservation in-flight and roll it back in finally
      let inFlightReservationSeen = false;
      await expect(
        engine.promoteWargameCandidate({
          legionId,
          candidate: "cand-1",
          mode: "merge",
          strategy: "ff",
          confirmFn: async () => {
            const live = loadWargame(legionId, home)!;
            inFlightReservationSeen = Boolean(live.candidates[0]?.promotionOwner);
            await expect(
              engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "Race revise" })
            ).rejects.toThrow(/promotion/i);
            await expect(
              engine.dismissWargameCandidate({ legionId, candidate: "cand-1", force: true })
            ).rejects.toThrow(/promotion/i);
            return { allowed: false, source: "elicitation" };
          },
        })
      ).rejects.toThrow();

      expect(inFlightReservationSeen).toBe(true);
      expect(loadWargame(legionId, home)!.candidates[0]?.promotionOwner).toBeUndefined();
      expect(loadWargame(legionId, home)!.candidates[0]?.status).toBe("completed");

      // 2. Successful promotion keeps reservation held even AFTER promoteWorktree releases the worktree lease
      //    until state publication completes!
      let postLeaseRaceChecked = false;
      const realRename = fs.renameSync;
      const { wargamePath } = getLegionPaths(legionId, home);
      let checkedInGap = false;
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (!checkedInGap && to === wargamePath) {
          const next = JSON.parse(fs.readFileSync(from as string, "utf8")) as ReturnType<typeof loadWargame>;
          if (next?.candidates[0]?.status === "promoted") {
            checkedInGap = true;
            // Right before publishing "promoted", worktree lease is already gone,
            // yet promotionOwner is still persisted on disk.
            expect(inspectWorktreeLease(wt, home).active).toBe(false);
            expect(loadWargame(legionId, home)!.candidates[0]?.promotionOwner).toBeTruthy();
            postLeaseRaceChecked = true;
          }
        }
        realRename(from, to);
      });

      try {
        const promoted = await engine.promoteWargameCandidate({
          legionId,
          candidate: "cand-1",
          mode: "merge",
          strategy: "ff",
          confirmFn: async () => ({ allowed: true, source: "elicitation" }),
        });
        expect(promoted.promoted).toBe(true);
        expect(postLeaseRaceChecked).toBe(true);
        expect(gitCmd(repo, "rev-parse", "HEAD")).toBe(winnerHead);
        expect(loadWargame(legionId, home)!.candidates[0]?.status).toBe("promoted");
        expect(loadWargame(legionId, home)!.candidates[0]?.promotionOwner).toBeUndefined();
      } finally {
        renameSpy.mockRestore();
      }
    }, 20_000);
  });

  describe("4. Published Wargame verdicts become stale after revision, dismissal, or tip divergence", () => {
    async function createJudgedWargame() {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-wg-verdict-"));
      const repo = configuredRepo("marshai-114-wg-verdict-repo-");
      commitFile(repo, "file.txt", "initial\n", "init");
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      vi.spyOn(runner, "run").mockImplementation(async (input: RunTaskParams) => {
        if (!input.worktree) {
          return makeTask(home, repo, {
            executor: input.executor!,
            sandbox: "read-only",
            result: structuredResult(
              JSON.stringify({
                winner_label: "Entry A",
                ranking: [
                  { label: "Entry A", score: 92, strengths: ["Solid"], risks: [] },
                  { label: "Entry B", score: 75, strengths: ["OK"], risks: ["Edge case"] },
                ],
                rationale: "Entry A is cleaner.",
              })
            ),
          });
        }
        const taskId = input.taskId!;
        const { worktreePath } = createManagedWorktree(repo, taskId, home, {
          branchName: input.worktreeBranch,
          baseRef: input.baseRef,
        });
        return makeTask(home, repo, {
          taskId,
          legionId: input.legionId,
          executor: input.executor!,
          sandbox: input.sandbox,
          worktree: true,
          worktreePath,
          worktreePathVerified: true,
          result: structuredResult("Done"),
        });
      });
      vi.spyOn(runner, "resume").mockImplementation(async (input) => {
        const parent = loadTask(input.taskId!, home)!;
        return makeTask(home, repo, {
          kind: "resume",
          parentTaskId: parent.taskId,
          legionId: parent.legionId,
          executor: parent.executor,
          sandbox: parent.sandbox,
          sessionId: parent.sessionId,
          worktree: true,
          worktreePath: parent.worktreePath,
          worktreePathVerified: true,
          result: structuredResult("Revised"),
        });
      });

      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId }, wargame } = await engine.createWargame({
        cwd: repo,
        goal: "Solve task",
        candidates: ["codex", "claude"],
        maxConcurrency: 2,
      });
      const verdict = (await engine.judgeWargame({
        legionId,
        judgeExecutor: "codex-readonly",
        randomInt: () => 1, // deterministic: Entry A = cand-1, Entry B = cand-2
      })) as WargameVerdict;
      expect(verdict.stale_snapshot).toBeUndefined();
      return { home, repo, engine, legionId, wargame, verdict };
    }

    it("persists stale_snapshot=true when a candidate is revised after a verdict was published", async () => {
      const { home, engine, legionId } = await createJudgedWargame();
      await engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "Tighten error handling" });

      expect(loadWargameVerdict(legionId, home)?.stale_snapshot).toBe(true);
      expect(engine.getWargameStatus(legionId).verdict?.stale_snapshot).toBe(true);
      expect(engine.buildWargameMatrix(legionId).verdict?.stale_snapshot).toBe(true);
      expect(engine.buildOverview(legionId).wargame?.verdict?.stale_snapshot).toBe(true);
      expect(engine.buildOverview(legionId).wargame?.matrix.verdict?.stale_snapshot).toBe(true);
    }, 20_000);

    it("persists stale_snapshot=true when a candidate is dismissed after a verdict was published", async () => {
      const { home, engine, legionId } = await createJudgedWargame();
      await engine.dismissWargameCandidate({ legionId, candidate: "cand-2" });

      expect(loadWargameVerdict(legionId, home)?.stale_snapshot).toBe(true);
      expect(engine.getWargameStatus(legionId).verdict?.stale_snapshot).toBe(true);
      expect(engine.buildWargameMatrix(legionId).verdict?.stale_snapshot).toBe(true);
      expect(engine.buildOverview(legionId).wargame?.verdict?.stale_snapshot).toBe(true);
    }, 20_000);

    it("defensively derives stale_snapshot=true on read when a judged tip diverges or winner is dismissed", async () => {
      const { home, engine, legionId, verdict } = await createJudgedWargame();
      const winner = verdict.winner!;
      const game = loadWargame(legionId, home)!;
      const cand = game.candidates.find((c) => c.name === winner)!;
      const wt = loadTask(cand.taskId!, home)!.worktreePath!;

      // 1. Diverge judged candidate tip directly in git without rewriting verdict.json
      commitFile(wt, "extra.txt", "post-verdict commit\n", "diverge");
      expect(loadWargameVerdict(legionId, home)?.stale_snapshot).toBeUndefined();
      expect(engine.getWargameStatus(legionId).verdict?.stale_snapshot).toBe(true);
      expect(engine.buildWargameMatrix(legionId).verdict?.stale_snapshot).toBe(true);
      expect(engine.buildOverview(legionId).wargame?.verdict?.stale_snapshot).toBe(true);
      // Read-only: must not mutate verdict.json on disk
      expect(loadWargameVerdict(legionId, home)?.stale_snapshot).toBeUndefined();

      // 2. Re-judge clears staleness
      const fresh = (await engine.judgeWargame({
        legionId,
        judgeExecutor: "codex-readonly",
        randomInt: () => 1,
      })) as WargameVerdict;
      expect(fresh.stale_snapshot).toBeUndefined();
      expect(engine.buildOverview(legionId).wargame?.verdict?.stale_snapshot).toBeUndefined();

      // 3. Simulate stale legacy verdict.json where winner was dismissed in wargame.json
      const dismissedGame = loadWargame(legionId, home)!;
      saveWargame(
        legionId,
        {
          ...dismissedGame,
          candidates: dismissedGame.candidates.map((c) =>
            c.name === fresh.winner ? { ...c, status: "dismissed" as const } : c
          ),
        },
        home
      );
      saveWargameVerdict(legionId, { ...fresh, stale_snapshot: undefined }, home);
      expect(engine.getWargameStatus(legionId).verdict?.stale_snapshot).toBe(true);
      expect(engine.buildWargameMatrix(legionId).verdict?.stale_snapshot).toBe(true);
      expect(engine.buildOverview(legionId).wargame?.verdict?.stale_snapshot).toBe(true);
    }, 20_000);

    it("does NOT mark the winning verdict stale when promote(..., { dismissOthers: true }) dismisses losing candidates or when an unjudged candidate is dismissed", async () => {
      vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");

      const { home, engine, legionId, verdict } = await createJudgedWargame();
      const winnerName = verdict.winner!;
      const game = loadWargame(legionId, home)!;
      const winnerCand = game.candidates.find((c) => c.name === winnerName)!;
      const winnerWt = loadTask(winnerCand.taskId!, home)!.worktreePath!;
      commitFile(winnerWt, "solution.txt", "winning change\n", "winner commit");

      // Re-judge after committing so the verdict binds the exact promoted tip
      const freshVerdict = (await engine.judgeWargame({
        legionId,
        judgeExecutor: "codex-readonly",
        randomInt: () => 1,
      })) as WargameVerdict;
      expect(freshVerdict.winner).toBe(winnerName);
      expect(freshVerdict.stale_snapshot).toBeUndefined();

      // Promoting the winning candidate with dismissOthers=true must keep the verdict current
      const promoted = await engine.promoteWargameCandidate({
        legionId,
        candidate: winnerName,
        mode: "merge",
        strategy: "ff",
        dismissOthers: true,
        confirmFn: async () => ({ allowed: true, source: "elicitation" }),
      });
      expect(promoted.promoted).toBe(true);
      expect(promoted.dismissed).toEqual(["cand-2"]);
      expect(loadWargameVerdict(legionId, home)?.stale_snapshot).toBeUndefined();
      expect(engine.getWargameStatus(legionId).verdict?.stale_snapshot).toBeUndefined();
      expect(engine.buildWargameMatrix(legionId).verdict?.stale_snapshot).toBeUndefined();
      expect(engine.buildOverview(legionId).wargame?.verdict?.stale_snapshot).toBeUndefined();
    }, 20_000);

    it("does NOT mark a published verdict stale when an unjudged queued candidate is dismissed", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-wg-unjudged-"));
      const repo = configuredRepo("marshai-114-wg-unjudged-repo-");
      commitFile(repo, "file.txt", "init\n", "init");
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      let worktreeCount = 0;
      vi.spyOn(runner, "run").mockImplementation(async (input: RunTaskParams) => {
        if (!input.worktree) {
          return makeTask(home, repo, {
            executor: input.executor!,
            sandbox: "read-only",
            result: structuredResult(
              JSON.stringify({
                winner_label: "Entry A",
                ranking: [{ label: "Entry A", score: 90, strengths: ["Good"], risks: [] }],
                rationale: "Single judged candidate.",
              })
            ),
          });
        }
        const taskId = input.taskId!;
        const { worktreePath } = createManagedWorktree(repo, taskId, home, {
          branchName: input.worktreeBranch,
          baseRef: input.baseRef,
        });
        worktreeCount += 1;
        return makeTask(home, repo, {
          taskId,
          legionId: input.legionId,
          executor: input.executor!,
          sandbox: input.sandbox,
          status: worktreeCount === 1 ? "completed" : "running",
          worktree: true,
          worktreePath,
          worktreePathVerified: true,
          result: worktreeCount === 1 ? structuredResult("Done") : undefined,
        });
      });

      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = await engine.createWargame({
        cwd: repo,
        goal: "Test unjudged dismissal",
        candidates: ["codex", "claude", "antigravity"],
        maxConcurrency: 1,
      });
      // cand-1 is completed, cand-2 is running, cand-3 is queued (unjudged!)
      const verdict = (await engine.judgeWargame({
        legionId,
        judgeExecutor: "codex-readonly",
        randomInt: () => 0,
      })) as WargameVerdict;
      expect(verdict.winner).toBe("cand-1");
      expect(verdict.stale_snapshot).toBeUndefined();

      await engine.dismissWargameCandidate({ legionId, candidate: "cand-3" });
      expect(loadWargameVerdict(legionId, home)?.stale_snapshot).toBeUndefined();
      expect(engine.getWargameStatus(legionId).verdict?.stale_snapshot).toBeUndefined();
      expect(engine.buildOverview(legionId).wargame?.verdict?.stale_snapshot).toBeUndefined();
    }, 20_000);
  });

  describe("5. Fast detached handoffs clear pendingHandoff and reuse the new session", () => {
    it("clears pendingHandoff when fast detached completion arrives before runner.run returns", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-handoff-"));
      const cwd = fs.realpathSync.native(makeTempDir("marshai-114-handoff-cwd-"));
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const restart = () => new LegionEngine({ marshaiHome: home, runner });
      const engine = restart();
      const { legion: { legionId } } = engine.createLegion({ title: "Fast Handoff", cwd });

      const firstTask = makeTask(home, cwd, { executor: "codex", adapter: "codex", sessionId: "ses_codex_1" });
      const handoffTask = makeTask(home, cwd, {
        executor: "claude",
        adapter: "claude",
        sessionId: "ses_claude_1",
        detached: true,
      });
      const resumedTask = makeTask(home, cwd, {
        kind: "resume",
        executor: "claude",
        adapter: "claude",
        parentTaskId: handoffTask.taskId,
        sessionId: "ses_claude_1",
      });

      const run = vi.spyOn(runner, "run")
        .mockResolvedValueOnce(firstTask)
        .mockImplementationOnce(async ({ legionContext }) => {
          // Fast detached supervisor settles BEFORE runner.run returns
          await restart().completeWorkerTask(legionId, "builder", handoffTask, legionContext?.reservationId);
          return { ...handoffTask, status: "running" };
        });
      const resume = vi.spyOn(runner, "resume").mockResolvedValueOnce(resumedTask);

      await engine.addWorker({ legionId, name: "builder", executor: "codex", brief: "Initial" });
      const switched = await engine.switchModel({ legionId, name: "builder", executor: "claude" });
      expect(switched.member.pendingHandoff).toBeTruthy();

      // Wake 1: consumes handoff via fast detached run
      const wake1 = await engine.postMessage({ legionId, author: "coordinator", text: "@builder take over", wake: true });
      expect(wake1.woken).toEqual(["builder"]);
      const afterWake1 = loadMembers(legionId, home).find((m) => m.name === "builder")!;
      expect(afterWake1.sessionId).toBe("ses_claude_1");
      expect(afterWake1.pendingHandoff).toBeUndefined();

      // Wake 2: MUST resume ses_claude_1 instead of calling runner.run again!
      const wake2 = await engine.postMessage({ legionId, author: "coordinator", text: "@builder follow up", wake: true });
      expect(wake2.woken).toEqual(["builder"]);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({
        taskId: handoffTask.taskId,
        sessionId: "ses_claude_1",
        executor: "claude",
      }));
      expect(run).toHaveBeenCalledTimes(2);
    });

    it("clears pendingHandoff in the already-linked wake branch even if taskIds was linked before return", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-handoff-linked-"));
      const cwd = fs.realpathSync.native(makeTempDir("marshai-114-handoff-linked-cwd-"));
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Already Linked Handoff", cwd });

      const firstTask = makeTask(home, cwd, { executor: "codex", adapter: "codex", sessionId: "ses_codex_2" });
      const handoffTask = makeTask(home, cwd, {
        executor: "claude",
        adapter: "claude",
        sessionId: "ses_claude_2",
        detached: true,
      });

      vi.spyOn(runner, "run")
        .mockResolvedValueOnce(firstTask)
        .mockImplementationOnce(async () => {
          // Simulate an external completion that linked taskId into taskIds without clearing pendingHandoff
          saveMembers(
            legionId,
            loadMembers(legionId, home).map((m) =>
              m.name === "builder"
                ? {
                    ...m,
                    status: "waiting" as const,
                    currentTaskId: undefined,
                    lastTaskId: handoffTask.taskId,
                    sessionId: handoffTask.sessionId,
                    taskIds: [...m.taskIds, handoffTask.taskId],
                  }
                : m
            ),
            home
          );
          return { ...handoffTask, status: "running" };
        });

      await engine.addWorker({ legionId, name: "builder", executor: "codex", brief: "Initial" });
      await engine.switchModel({ legionId, name: "builder", executor: "claude" });
      expect(loadMembers(legionId, home).find((m) => m.name === "builder")?.pendingHandoff).toBeTruthy();

      await engine.postMessage({ legionId, author: "coordinator", text: "@builder handoff", wake: true });
      const after = loadMembers(legionId, home).find((m) => m.name === "builder")!;
      expect(after.pendingHandoff).toBeUndefined();
      expect(after.sessionId).toBe("ses_claude_2");
    });

    it("preserves an unused cross-executor pendingHandoff when a continuation completes on the old executor", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-handoff-guard-"));
      const cwd = fs.realpathSync.native(makeTempDir("marshai-114-handoff-guard-cwd-"));
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Preserve Handoff", cwd });

      const firstTask = makeTask(home, cwd, {
        legionId,
        executor: "codex",
        adapter: "codex",
        sessionId: "ses_codex_orig",
      });
      const oldExecContinuation = makeTask(home, cwd, {
        legionId,
        kind: "resume",
        parentTaskId: firstTask.taskId,
        executor: "codex",
        adapter: "codex",
        sessionId: "ses_codex_orig",
        status: "running",
        detached: true,
      });
      vi.spyOn(runner, "run").mockResolvedValueOnce(firstTask);
      await engine.addWorker({ legionId, name: "builder", executor: "codex", brief: "Initial" });

      // Cross-executor switch to claude sets pendingHandoff
      const switched = await engine.switchModel({ legionId, name: "builder", executor: "claude" });
      expect(switched.member.pendingHandoff).toBeTruthy();

      // Simulate a takeover/steer continuation running on the OLD executor ("codex")
      saveMembers(
        legionId,
        loadMembers(legionId, home).map((m) =>
          m.name === "builder"
            ? {
                ...m,
                status: "working" as const,
                currentTaskId: oldExecContinuation.taskId,
                lastTaskId: oldExecContinuation.taskId,
                taskIds: [...m.taskIds, oldExecContinuation.taskId],
              }
            : m
        ),
        home
      );
      await engine.completeWorkerTask(legionId, "builder", { ...oldExecContinuation, status: "completed" });
      const after = loadMembers(legionId, home).find((m) => m.name === "builder")!;
      expect(after.pendingHandoff).toBe(switched.member.pendingHandoff);
    });
  });

  describe("6. Repeated finishLegion is idempotent", () => {
    it("returns the existing finished legion without overwriting finishedAt or appending duplicate Board messages", () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-06-01T10:00:00.000Z") });
      const home = fs.realpathSync.native(makeTempDir("marshai-114-finish-"));
      const cwd = fs.realpathSync.native(makeTempDir("marshai-114-finish-cwd-"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Idempotent Finish", cwd });

      const first = engine.finishLegion(legionId, "First summary");
      expect(first.status).toBe("finished");
      expect(first.finishedAt).toBe("2026-06-01T10:00:00.000Z");

      vi.setSystemTime(Date.parse("2026-06-01T10:05:00.000Z"));
      const second = engine.finishLegion(legionId, "Duplicate summary");
      expect(second).toEqual(first);
      expect(loadLegion(legionId, home)?.finishedAt).toBe("2026-06-01T10:00:00.000Z");

      const doneMessages = readBoardMessages(legionId, undefined, home).filter((m) =>
        m.text.includes("Legion finished")
      );
      expect(doneMessages).toHaveLength(1);
      expect(doneMessages[0]?.text).toBe("[done] Legion finished: First summary");
    });
  });

  describe("7. Mission setTitle syncs plan.goal when plan.json exists", () => {
    it("updates plan.goal alongside legion.goal while preserving plan steps and not creating missing plans", () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-title-"));
      const cwd = fs.realpathSync.native(makeTempDir("marshai-114-title-cwd-"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const engine = new LegionEngine({ marshaiHome: home, runner });

      // Mission with plan.json
      const { legion: withPlan } = engine.createLegion({ title: "Old Title", goal: "Old Goal", cwd });
      engine.updatePlan({
        legionId: withPlan.legionId,
        steps: [{ title: "Step 1", status: "done" }],
      });
      const updated = engine.setTitle(withPlan.legionId, "New Title", "New Goal");
      expect(updated.title).toBe("New Title");
      expect(updated.goal).toBe("New Goal");
      expect(loadPlan(withPlan.legionId, home)).toMatchObject({
        goal: "New Goal",
        steps: [{ title: "Step 1", status: "done" }],
      });
      expect(engine.buildOverview(withPlan.legionId).plan?.goal).toBe("New Goal");

      // Title-only update leaves plan.goal untouched
      engine.setTitle(withPlan.legionId, "Third Title");
      expect(loadPlan(withPlan.legionId, home)?.goal).toBe("New Goal");

      // Mission without plan.json does not spuriously create one
      const { legion: noPlan } = engine.createLegion({ title: "No Plan", cwd });
      expect(loadPlan(noPlan.legionId, home)).toBeNull();
      engine.setTitle(noPlan.legionId, "Still No Plan", "Added Goal");
      expect(loadLegion(noPlan.legionId, home)?.goal).toBe("Added Goal");
      expect(loadPlan(noPlan.legionId, home)).toBeNull();
    });
  });

  describe("8. Stall monitor uses safe long-interval scheduling without 32-bit overflow", () => {
    it("does not overflow a 30-day interval to 1ms and fires only after the full interval", async () => {
      vi.useFakeTimers({
        toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
        now: Date.parse("2026-01-01T00:00:00.000Z"),
      });
      const home = fs.realpathSync.native(makeTempDir("marshai-114-timer-"));
      const cwd = fs.realpathSync.native(makeTempDir("marshai-114-timer-cwd-"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Long Monitor", cwd });
      const checkStall = vi.spyOn(engine, "checkStall");

      const thirtyDaysMs = 30 * 86_400_000;
      expect(thirtyDaysMs).toBeGreaterThan(MAX_TIMER_MS);
      engine.startStallMonitor(legionId, { intervalMs: thirtyDaysMs });
      try {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(checkStall).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(MAX_TIMER_MS - 1_000);
        expect(checkStall).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(thirtyDaysMs - MAX_TIMER_MS - 1);
        expect(checkStall).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(checkStall).toHaveBeenCalledTimes(1);

        engine.stopStallMonitor(legionId);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(thirtyDaysMs);
        expect(checkStall).toHaveBeenCalledTimes(1);
      } finally {
        engine.dispose();
      }
    });

    it("normalizes NaN, Infinity, and non-positive intervals onto native setInterval instead of chunked setTimeout", () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const cb = vi.fn();
      try {
        for (const bad of [Number.NaN, 0, -100, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
          const stop = scheduleInterval(cb, bad, { ref: false });
          vi.advanceTimersByTime(1);
          stop();
        }
        expect(setTimeoutSpy).not.toHaveBeenCalled();
        expect(setIntervalSpy).toHaveBeenCalledTimes(5);
        expect(cb).toHaveBeenCalledTimes(5);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        setTimeoutSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe("9. Canonical quota classifier agrees across failover and Board tags", () => {
    it("tags usage limit, rate_limit, and RESOURCE_EXHAUSTED failures with [quota] consistently with quotaHit", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-quota-"));
      const cwd = fs.realpathSync.native(makeTempDir("marshai-114-quota-cwd-"));
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Quota Consistency", cwd });

      const cases: Array<{ name: string; error: string; expectQuota: boolean }> = [
        { name: "w-usage", error: "You have reached your usage limit for today.", expectQuota: true },
        { name: "w-ratelimit", error: "API error: rate_limit_exceeded", expectQuota: true },
        { name: "w-resource", error: "gRPC status RESOURCE_EXHAUSTED", expectQuota: true },
        { name: "w-nonquota", error: "Process failed with exit code 1429", expectQuota: false },
      ];

      for (const tc of cases) {
        const failed = makeTask(home, cwd, { status: "failed", error: tc.error });
        expect(quotaHit(failed)).toBe(tc.expectQuota);
        vi.spyOn(runner, "run").mockResolvedValueOnce(failed);
        await engine.addWorker({ legionId, name: tc.name, brief: "Check quota tagging" });
        const msg = readBoardMessages(legionId, { author: tc.name }, home).find((m) => m.taskId === failed.taskId);
        expect(msg).toBeDefined();
        expect(msg!.tags).toEqual([tc.expectQuota ? "quota" : "checkpoint"]);
      }
    });

    it("agrees on usage limit without 429 for both isolated account failover and [quota] Board tagging", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-quota-failover-"));
      const cwd = fs.realpathSync.native(makeTempDir("marshai-114-quota-failover-cwd-"));
      const cmdPath = path.join(home, "fake-cli");
      fs.writeFileSync(
        cmdPath,
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const auth = path.join(process.env.CODEX_HOME, "auth");
if (args[0] === "--version") console.log("codex 1.0.0");
else if (args[0] === "login") {
  console.log(JSON.stringify(fs.existsSync(auth) ? { authenticated: true, quotaSummary: "80% remaining" } : { loggedIn: false }));
} else {
  console.error("You have hit your usage limit for this plan.");
  process.exit(1);
}
`,
        { mode: 0o700 }
      );
      const profile = (account: string) => ({
        enabled: true,
        adapter: "codex" as const,
        command: cmdPath,
        trustProfile: "isolated-app" as const,
        env: { ACCOUNT: account },
        skipGitRepoCheck: true,
        sandbox: "workspace-write" as const,
      });
      const cfg = {
        ...getDefaultConfig(),
        defaultExecutor: "acct-a",
        executors: { "acct-a": profile("alpha"), "acct-b": profile("beta") },
      };
      saveConfig(cfg, path.join(home, "config.json"));
      fs.mkdirSync(path.join(home, "profiles", "acct-b", "codex"), { recursive: true });
      fs.writeFileSync(path.join(home, "profiles", "acct-b", "codex", "auth"), "beta");

      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const engine = new LegionEngine({ marshaiHome: home, runner });
      const { legion: { legionId } } = engine.createLegion({ title: "Usage Limit Failover", cwd });
      const { tasks: [failed] } = await engine.addWorker({
        legionId,
        name: "builder",
        executor: "acct-a",
        brief: "Run task",
        waitMs: 10_000,
      });
      expect(failed.status).toBe("failed");
      expect(quotaHit(failed)).toBe(true);

      const boardMsg = readBoardMessages(legionId, { author: "builder" }, home).find((m) => m.taskId === failed.taskId);
      expect(boardMsg?.tags).toEqual(["quota"]);

      const switched = await engine.switchModel({ legionId, name: "builder", failover: true });
      expect(switched.member.executor).toBe("acct-b");
    }, 15_000);

    it("does not classify a clean completed task mentioning rate limit as quotaHit or [quota] in Mission or Wargame", async () => {
      const home = fs.realpathSync.native(makeTempDir("marshai-114-quota-clean-"));
      const cwd = configuredRepo("marshai-114-quota-clean-repo-");
      commitFile(cwd, "base.txt", "base\n", "base");
      saveConfig(getDefaultConfig(), path.join(home, "config.json"));
      const runner = new TaskRunner({ marshaiHome: home, env: {} });
      const engine = new LegionEngine({ marshaiHome: home, runner });

      const cleanResult: StructuredTaskResult = {
        status: "completed",
        summary: "Added rate limit retry logic cleanly.",
        changed_files: [],
        commands_run: [],
        blockers: ["Note: rate limit tests ran against mock server"],
        next_steps: [],
      };
      const cleanTask = makeTask(home, cwd, { status: "completed", result: cleanResult });
      expect(quotaHit(cleanTask)).toBe(false);

      // Mission Board tags clean completion as [done], not [quota]
      const { legion: { legionId: missionId } } = engine.createLegion({ title: "Clean Mission", cwd });
      vi.spyOn(runner, "run").mockResolvedValueOnce(cleanTask);
      await engine.addWorker({ legionId: missionId, name: "builder", brief: "Add rate limit retries" });
      const missionMsg = readBoardMessages(missionId, { author: "builder" }, home).find((m) => m.taskId === cleanTask.taskId);
      expect(missionMsg?.tags).toEqual(["done"]);

      // Wargame Board and matrix also agree: quota_hit=false and [done] tag
      vi.spyOn(runner, "run").mockImplementationOnce(async (input: RunTaskParams) => {
        const taskId = input.taskId!;
        const { worktreePath } = createManagedWorktree(cwd, taskId, home, {
          branchName: input.worktreeBranch,
          baseRef: input.baseRef,
        });
        return makeTask(home, cwd, {
          taskId,
          legionId: input.legionId,
          executor: input.executor!,
          sandbox: input.sandbox,
          status: "completed",
          worktree: true,
          worktreePath,
          worktreePathVerified: true,
          result: cleanResult,
        });
      });
      const { legion: { legionId: wgId } } = await engine.createWargame({
        cwd,
        goal: "Add rate limit retries",
        candidates: ["codex"],
      });
      const matrix = engine.buildWargameMatrix(wgId);
      expect(matrix.rows[0]?.quota_hit).toBe(false);
      const wgMsg = readBoardMessages(wgId, { author: "cand-1" }, home).find((m) => m.kind === "completion");
      expect(wgMsg?.tags).toEqual(["done"]);
    });
  });
});
