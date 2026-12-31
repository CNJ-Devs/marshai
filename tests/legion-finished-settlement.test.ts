import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { newDagNode } from "../src/legion/dag.js";
import { LegionEngine } from "../src/legion/engine.js";
import { readBoardStats, readLegionOverview, readLegionSummary } from "../src/legion/overview.js";
import { loadLegion, loadMembers, loadPlan, readBoardMessages, saveDag, saveLegion, saveMembers, savePlan } from "../src/legion/store.js";
import type { LegionMember, LegionOutcome, LegionPlan } from "../src/legion/types.js";
import { TaskRunner } from "../src/runner.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { createTaskId, getTaskPaths, loadTask, saveTask } from "../src/store.js";
import { getHumanTakeover, resumeHumanTakeover, startHumanTakeover } from "../src/takeover.js";
import type { TaskRecord } from "../src/types.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import * as leases from "../src/worktree-lease.js";
import { acquireSteerLock, inspectWorktreeLease } from "../src/worktree-lease.js";
import { createManagedWorktree } from "../src/worktree.js";
import { createTempTracker, gitCmd, initRepo } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanupTempDirs();
});

const old = "2020-01-01T00:00:00Z";
const plan: LegionPlan = {
  goal: "Ship", updatedAt: old, steps: [
    { title: "Build", status: "in_progress" }, { title: "Check", status: "pending" },
  ],
};

function fixture() {
  const home = fs.realpathSync.native(makeTempDir());
  const cwd = fs.realpathSync.native(makeTempDir());
  const runner = new TaskRunner({ marshaiHome: home, env: {} });
  const engine = new LegionEngine({ marshaiHome: home, runner });
  const service = new MarshaiDashboardService({ mode: "http", marshaiHome: home, runtimeInfoFn: inspectServerRuntime });
  const { legion, members } = engine.createLegion({ cwd, title: "Settlement" });
  const { legionId } = legion;
  savePlan(legionId, plan, home);
  function task(fields: Partial<TaskRecord> = {}) {
    const taskId = fields.taskId ?? createTaskId();
    const { logPath, outputPath } = getTaskPaths(taskId, home);
    saveTask({
      legionId, taskId, kind: "run", status: "completed", executor: "codex", adapter: "codex",
      cwd, logPath, outputPath, createdAt: old, updatedAt: old, ...fields,
    }, home);
    return taskId;
  }
  function worker(name: string, status: LegionMember["status"], ...taskIds: string[]) {
    members.push({
      name, status, role: "worker", cwd, workspaceMode: "inherit", taskIds, lastTaskId: taskIds.at(-1),
      currentTaskId: status === "working" ? taskIds.at(-1) : undefined,
      createdAt: old, updatedAt: old,
    });
    saveMembers(legionId, members, home);
  }
  function settled(humanCount: number, expectedProgressPct = 0) {
    const finished = loadLegion(legionId, home)!;
    expect(finished.status).toBe("finished");
    const stats = { stalls: [], counts: { waitingForHuman: humanCount } };
    expect(readBoardStats(finished, home, loadMembers(legionId, home))).toMatchObject(stats);
    expect(engine.checkStall(legionId).stalls).toEqual([]);
    expect(engine.getStatus(legionId)).toMatchObject(stats);
    const summary = { ...stats, plan, progressPct: expectedProgressPct };
    expect(readLegionSummary(finished, home)).toMatchObject(summary);
    const overview = readLegionOverview(finished, home, "vscode");
    expect(overview).toMatchObject(summary);
    const alerts = { stalls_count: 0, waiting_for_human_count: humanCount };
    expect(service.listLegions().legions).toMatchObject([{ ...alerts, progress_pct: expectedProgressPct }]);
    expect(service.listCommanders().commanders).toMatchObject([alerts]);
    return overview;
  }
  return { home, cwd, engine, service, runner, legion, legionId, worker, task, settled };
}

describe("Finished Legion settlement", () => {
  it.each(["mission", "wargame"] as const)("settles historical %s reads without rewriting prompts or plans", async kind => {
    const { home, engine, legion, legionId, worker, task, settled } = fixture();
    const auth = task({ status: "failed", error: "Sign in required" });
    await startHumanTakeover({ taskId: auth, marshaiHome: home, tier: "lightweight_auth_trust" });
    worker("auth", "waiting_for_human", auth);
    worker("stale", "waiting_for_human", task({ rawLastMessage: "Please confirm the branch." }));
    worker("idle", "waiting");
    const before = loadMembers(legionId, home);
    const active = engine.buildOverview(legionId);
    expect(active.progressPct).toBe(0);
    expect(active.stalls.map(stall => stall.kind)).toContain("stuck_wait");
    expect(active.counts.waitingForHuman).toBe(2);
    expect(active.humanInterventions?.map(item => item.tier)).toEqual(["lightweight_auth_trust", "inline_reply"]);
    saveLegion({ ...legion, kind, status: "finished" }, home);
    const overview = settled(0);
    expect(overview.humanInterventions).toEqual([]);
    expect(overview.counts.waiting).toBe(3);
    expect(loadMembers(legionId, home)).toEqual(before);
    expect(getHumanTakeover(auth, home)?.status).toBe("waiting_for_human");
  });

  it("settles both prompt tiers and member-only waits on finish", async () => {
    const { home, engine, legionId, worker, task, settled } = fixture();
    const reply = task();
    const trust = task({ status: "failed", error: "Workspace trust required" });
    await startHumanTakeover({ taskId: reply, marshaiHome: home, tier: "inline_reply" });
    await startHumanTakeover({ taskId: trust, marshaiHome: home, tier: "lightweight_auth_trust" });
    worker("prompts", "waiting_for_human", reply, trust);
    worker("stale", "waiting_for_human");
    worker("idle", "waiting");
    engine.finishLegion(legionId);
    expect(loadMembers(legionId, home).every(member => member.status === "waiting")).toBe(true);
    for (const id of [reply, trust]) expect(getHumanTakeover(id, home)?.status).toBe("resumed");
    expect(settled(0).humanInterventions).toEqual([]);
  });

  it("keeps a historical deep takeover visible through finish until explicit release", async () => {
    const { home, cwd, engine, legionId, worker, task, settled } = fixture();
    initRepo(cwd);
    const taskId = createTaskId();
    const { worktreePath } = createManagedWorktree(cwd, taskId, home);
    task({ taskId, worktree: true, worktreePath });
    const deep = await startHumanTakeover({ taskId, marshaiHome: home });
    const reply = task();
    await startHumanTakeover({ taskId: reply, marshaiHome: home, tier: "inline_reply" });
    worker("builder", "waiting_for_human", taskId, reply);
    engine.finishLegion(legionId);
    expect(getHumanTakeover(reply, home)?.status).toBe("resumed");
    expect(getHumanTakeover(taskId, home)).toEqual(deep);
    expect(inspectWorktreeLease(worktreePath, home)).toMatchObject({ persistent: true, token: deep.leaseToken });
    const members = loadMembers(legionId, home);
    expect(members[1].status).toBe("waiting_for_human");
    const overview = settled(1);
    expect(overview.humanInterventions).toMatchObject([{
      member: "builder", taskId, tier: "deep_takeover", activeTakeover: true, editorUrl: expect.stringMatching(/^vscode:/),
    }]);
    expect(JSON.stringify(overview)).not.toContain(deep.leaseToken);
    members[1].status = "waiting";
    saveMembers(legionId, members, home);
    expect(settled(1).humanInterventions).toHaveLength(1);
    await resumeHumanTakeover({ taskId, marshaiHome: home });
    expect(inspectWorktreeLease(worktreePath, home).active).toBe(false);
    expect(settled(0).humanInterventions).toEqual([]);
  });

  it.each(["locked", "foreign"] as const)("leaves the entire batch untouched when the last prompt is %s", async failure => {
    const { home, engine, legionId, worker, task } = fixture();
    const first = task({ taskId: "a-first" });
    const last = task({ taskId: "z-last", legionId: failure === "foreign" ? "other" : legionId });
    for (const taskId of [first, last]) {
      await startHumanTakeover({ taskId, marshaiHome: home, tier: "inline_reply" });
    }
    worker("one", "waiting_for_human", first);
    worker("two", "waiting_for_human", first, last);
    const before = loadMembers(legionId, home);
    const claim = failure === "locked" ? acquireSteerLock(last, home) : undefined;
    try {
      expect(() => engine.finishLegion(legionId)).toThrow(failure === "locked" ? /already being steered/ : /does not belong/);
      expect(loadLegion(legionId, home)?.status).toBe("active");
      expect(loadMembers(legionId, home)).toEqual(before);
      expect(readBoardMessages(legionId, undefined, home)).toEqual([]);
      for (const id of [first, last]) expect(getHumanTakeover(id, home)?.status).toBe("waiting_for_human");
      acquireSteerLock(first, home).release();
    } finally {
      claim?.release();
    }
    if (failure === "locked") {
      engine.finishLegion(legionId);
      for (const id of [first, last]) expect(getHumanTakeover(id, home)?.status).toBe("resumed");
    } else {
      acquireSteerLock(last, home).release();
    }
  });

  it.each([false, true])("attempts every release and preserves the first error (invalid owner=%s)", async invalid => {
    const { home, engine, legionId, task, worker } = fixture();
    const ids = ["a", "b", "c"];
    for (const id of ids) {
      task({ taskId: id, legionId: invalid && id === "c" ? "foreign" : legionId });
      await startHumanTakeover({ taskId: id, marshaiHome: home, tier: "inline_reply" });
    }
    worker("builder", "waiting_for_human", ...ids);
    const released: string[] = [];
    const acquire = leases.acquireSteerLock;
    vi.spyOn(leases, "acquireSteerLock").mockImplementation((id, dir) => {
      const claim = acquire(id, dir);
      return { release() {
        claim.release();
        released.push(id);
        if (id !== "a") throw new Error(`release failed for ${id}`);
      } };
    });
    expect(() => engine.finishLegion(legionId)).toThrow(invalid ? /does not belong/ : /release failed for c/);
    expect(released).toEqual(["c", "b", "a"]);
    for (const id of ids) {
      acquire(id, home).release();
      expect(getHumanTakeover(id, home)?.status).toBe(invalid ? "waiting_for_human" : "resumed");
    }
  });

  it.each(["active", "finished"] as const)("rejects foreign deep takeovers when mission status is %s", async status => {
    const { home, cwd, engine, legion, legionId, worker, task } = fixture();
    initRepo(cwd);
    const taskId = createTaskId();
    const { worktreePath } = createManagedWorktree(cwd, taskId, home);
    task({ taskId, legionId: "another-legion", worktree: true, worktreePath });
    const foreign = await startHumanTakeover({ taskId, marshaiHome: home });
    worker("builder", "waiting_for_human", taskId);
    saveLegion({ ...legion, status }, home);
    const before = loadMembers(legionId, home);
    const overview = engine.buildOverview(legionId);
    expect(overview.humanInterventions).toEqual([]);
    if (status === "finished") expect(overview.counts.waitingForHuman).toBe(0);
    await expect(engine.resumeMemberTakeover({ legionId, name: "builder", continueRun: false }))
      .rejects.toThrow(/no active takeover|does not belong/i);
    expect(loadMembers(legionId, home)).toEqual(before);
    expect(getHumanTakeover(taskId, home)).toEqual(foreign);
    expect(inspectWorktreeLease(worktreePath, home)).toMatchObject({ persistent: true, token: foreign.leaseToken });
  });

  it("resumes the visible deep takeover instead of a newer hidden historical prompt", async () => {
    const { home, cwd, engine, legion, legionId, worker, task, settled } = fixture();
    initRepo(cwd);
    const id = createTaskId();
    const { worktreePath } = createManagedWorktree(cwd, id, home);
    task({ taskId: id, worktree: true, worktreePath });
    await startHumanTakeover({ taskId: id, marshaiHome: home });
    const reply = task({ sessionId: "newer" });
    await startHumanTakeover({ taskId: reply, marshaiHome: home, tier: "inline_reply" });
    worker("builder", "waiting_for_human", id, reply);
    saveLegion({ ...legion, status: "finished" }, home);
    expect(settled(1).humanInterventions).toMatchObject([{ taskId: id }]);
    const release = () => engine.resumeMemberTakeover({ legionId, name: "builder", continueRun: false });
    expect(await release()).toMatchObject({
      takeover: { taskId: id, status: "resumed" }, member: { lastTaskId: reply, status: "waiting" },
    });
    expect(inspectWorktreeLease(worktreePath, home).active).toBe(false);
    expect(settled(0).humanInterventions).toEqual([]);
    await expect(release()).rejects.toThrow(/No active takeover/);
    expect(getHumanTakeover(reply, home)?.status).toBe("waiting_for_human");
  });

  it("keeps killed members out of the crew without releasing their takeovers", async () => {
    const { engine, home, legionId, task, worker, settled } = fixture();
    const id = task();
    const deep = await startHumanTakeover({ taskId: id, marshaiHome: home });
    worker("retired", "killed", id);
    engine.finishLegion(legionId);
    const overview = settled(0);
    expect(overview.members[1].status).toBe("killed");
    expect(overview.counts.killed).toBe(1);
    expect(overview.humanInterventions).toEqual([]);
    expect(getHumanTakeover(id, home)).toEqual(deep);
  });

  it.each([
    ["worker", false], ["dag", false], ["worker", true], ["dag", true],
  ] as const)("settles late %s prompts after finish (explicit deep takeover=%s)", async (kind, held) => {
    const { engine, home, legionId, task, worker, settled } = fixture();
    const taskId = task({ status: "running" });
    worker("builder", "working", taskId);
    if (kind === "dag") {
      const node = newDagNode({ id: "builder", brief: "Build" });
      saveDag(legionId, { legionId, updatedAt: old, nodes: [{ ...node, taskId, status: "running", attempt: 1 }] }, home);
    }
    engine.finishLegion(legionId);
    task({ taskId, rawLastMessage: "Please confirm deployment.", sessionId: "session" });
    const deep = held && await startHumanTakeover({ taskId, marshaiHome: home });
    const finish = () => engine.completeWorkerTask(legionId, "builder", loadTask(taskId, home)!);
    await finish();
    const members = loadMembers(legionId, home);
    if (deep) {
      expect(members[1].status).toBe("waiting_for_human");
      expect(getHumanTakeover(taskId, home)).toEqual(deep);
      expect(settled(1).humanInterventions).toMatchObject([{ taskId, tier: "deep_takeover" }]);
      return;
    }
    expect(members[1].status).toBe("waiting");
    expect(getHumanTakeover(taskId, home)).toBeNull();
    expect(readBoardMessages(legionId, undefined, home).map(m => m.kind)).toEqual(["system", "completion"]);
    members[1].status = "waiting_for_human";
    saveMembers(legionId, members, home);
    await finish();
    expect(getHumanTakeover(taskId, home)).toBeNull();
    expect(settled(0).humanInterventions).toEqual([]);
  });

  it.each(["available", "busy", "foreign"])("records a real Wargame promotion when a prompt is %s", async state => {
    const { home, cwd, engine, runner, task } = fixture();
    initRepo(cwd);
    saveConfig(getDefaultConfig(), path.join(home, "config.json"));
    vi.spyOn(runner, "run").mockImplementation(async input => {
      const taskId = input.taskId!;
      const { worktreePath } = createManagedWorktree(cwd, taskId, home, {
        branchName: input.worktreeBranch, baseRef: input.baseRef,
      });
      task({ taskId, legionId: input.legionId, worktree: true, worktreePath, worktreePathVerified: true });
      return loadTask(taskId, home)!;
    });
    const { legion: { legionId }, wargame } = await engine.createWargame({ cwd, goal: "Build", candidates: ["codex"] });
    const { name, taskId } = wargame.candidates[0];
    const dir = loadTask(taskId!, home)!.worktreePath!;
    fs.writeFileSync(path.join(dir, "winner"), "chosen");
    gitCmd(dir, "add", "winner");
    gitCmd(dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "winner");
    const head = gitCmd(dir, "rev-parse", "HEAD");
    await startHumanTakeover({ taskId: taskId!, marshaiHome: home, tier: "inline_reply" });
    const members = loadMembers(legionId, home);
    const candidate = members.find(member => member.name === name)!;
    candidate.status = "waiting_for_human";
    const other = task({ legionId: state === "foreign" ? "another-legion" : legionId });
    candidate.taskIds.push(other);
    const prompt = await startHumanTakeover({ taskId: other, marshaiHome: home, tier: "inline_reply" });
    saveMembers(legionId, members, home);
    const claim = state === "busy" ? acquireSteerLock(other, home) : undefined;
    try {
      await engine.promoteWargameCandidate({
        legionId, candidate: name, mode: "merge", strategy: "ff",
        confirmFn: async () => ({ allowed: true, source: "elicitation" }),
      });
    } finally {
      claim?.release();
    }
    expect(gitCmd(cwd, "rev-parse", "HEAD")).toBe(head);
    expect(engine.getWargameStatus(legionId).wargame.candidates[0].status).toBe("promoted");
    if (state === "available") expect(getHumanTakeover(other, home)?.status).toBe("resumed");
    else expect(getHumanTakeover(other, home)).toEqual(prompt);
    expect(loadLegion(legionId, home)?.status).toBe("finished");
    expect(loadLegion(legionId, home)?.outcome).toBe("completed");
    expect(loadMembers(legionId, home).find(member => member.name === name)?.status).toBe("waiting");
    expect(getHumanTakeover(taskId!, home)?.status).toBe("resumed");
    expect(engine.buildOverview(legionId)).toMatchObject({
      legion: { status: "finished", outcome: "completed" },
      progressPct: 100, stalls: [], humanInterventions: [], counts: { waitingForHuman: 0 },
    });
  }, 15_000);

  it.each([
    [undefined, "completed", "[done] Legion finished: Shipped"],
    ["completed" as const, "completed", "[done] Legion finished: Shipped"],
    ["partial" as const, "partial", "[done] Legion finished (partial): Shipped"],
    ["cancelled" as const, "cancelled", "[done] Legion finished (cancelled): Shipped"],
  ])("persists finish outcome=%s cleanly without mutating plan.json or inflating 0/6 progress", (requested, expectedOutcome, expectedMessage) => {
    const { home, engine, service, legionId, worker } = fixture();
    const sixStepPlan: LegionPlan = {
      goal: "Launch",
      updatedAt: old,
      steps: Array.from({ length: 6 }, (_, i) => ({
        title: `Step ${i + 1}`,
        status: i === 0 ? "in_progress" : "pending",
      })),
    };
    savePlan(legionId, sixStepPlan, home);
    worker("dev", "waiting");

    const finished = engine.finishLegion(legionId, "Shipped", requested);
    expect(finished.status).toBe("finished");
    expect(finished.outcome).toBe(expectedOutcome);
    expect(loadLegion(legionId, home)?.outcome).toBe(expectedOutcome);
    expect(loadPlan(legionId, home)).toEqual(sixStepPlan);

    // Idempotent second finish with a different outcome must not overwrite outcome or append messages.
    const repeat = engine.finishLegion(legionId, "Override", expectedOutcome === "cancelled" ? "completed" : "cancelled");
    expect(repeat.outcome).toBe(expectedOutcome);
    expect(repeat.finishedAt).toBe(finished.finishedAt);

    const messages = readBoardMessages(legionId, undefined, home);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe(expectedMessage);

    // Strictly truthful 0% progress on 0/6 plan across summary, overview, and list APIs.
    expect(readLegionSummary(finished, home)).toMatchObject({ progressPct: 0, stalls: [] });
    expect(readLegionOverview(finished, home)).toMatchObject({
      legion: { status: "finished", outcome: expectedOutcome },
      progressPct: 0,
      stalls: [],
    });
    expect(service.listLegions().legions).toMatchObject([{
      legion_id: legionId,
      status: "finished",
      outcome: expectedOutcome,
      progress_pct: 0,
      stalls_count: 0,
    }]);
  });

  it("reports truthful 50% progress on a 3/6 partial Mission and rejects invalid finish outcomes", () => {
    const { home, engine, service, legionId } = fixture();
    const partialPlan: LegionPlan = {
      goal: "Migrate",
      updatedAt: old,
      steps: [
        { title: "S1", status: "done" },
        { title: "S2", status: "done" },
        { title: "S3", status: "skipped" },
        { title: "S4", status: "in_progress" },
        { title: "S5", status: "pending" },
        { title: "S6", status: "blocked" },
      ],
    };
    savePlan(legionId, partialPlan, home);
    expect(() => engine.finishLegion(legionId, "Bad", "aborted" as LegionOutcome)).toThrow(/Invalid finish outcome/);
    expect(loadLegion(legionId, home)?.status).toBe("active");

    const finished = engine.finishLegion(legionId, "Halfway", "partial");
    expect(finished.outcome).toBe("partial");
    expect(readLegionOverview(finished, home).progressPct).toBe(50);
    expect(service.listLegions().legions[0]).toMatchObject({
      status: "finished",
      outcome: "partial",
      progress_pct: 50,
    });
    expect(loadPlan(legionId, home)).toEqual(partialPlan);
  });

  it("handles legacy finished meta.json without outcome and planless completed vs cancelled/partial progress truthfully", () => {
    const { home, cwd, engine, service } = fixture();

    // 1. Legacy finished record (no outcome on disk) with 1/2 plan -> 50% and outcome undefined.
    const legacy = engine.createLegion({ cwd, title: "Legacy Planned" }).legion;
    savePlan(legacy.legionId, {
      goal: "Legacy",
      updatedAt: old,
      steps: [{ title: "A", status: "done" }, { title: "B", status: "pending" }],
    }, home);
    saveLegion({ ...legacy, status: "finished", finishedAt: old }, home);
    const loadedLegacy = loadLegion(legacy.legionId, home)!;
    expect(loadedLegacy.status).toBe("finished");
    expect(loadedLegacy.outcome).toBeUndefined();
    expect(readLegionOverview(loadedLegacy, home).progressPct).toBe(50);
    expect(service.listLegions().legions.find(l => l.legion_id === legacy.legionId)).toMatchObject({
      status: "finished",
      progress_pct: 50,
    });
    expect(service.listLegions().legions.find(l => l.legion_id === legacy.legionId)?.outcome).toBeUndefined();

    // 2. Planless completed Mission with settled workers -> 100% naturally; 0 workers -> 0%.
    const planlessCompleted = engine.createLegion({ cwd, title: "Planless Completed" }).legion;
    saveMembers(planlessCompleted.legionId, [
      ...loadMembers(planlessCompleted.legionId, home),
      { name: "w1", role: "worker", status: "waiting", cwd, workspaceMode: "inherit", taskIds: ["t1"], createdAt: old, updatedAt: old },
    ], home);
    const doneRec = engine.finishLegion(planlessCompleted.legionId, "All done", "completed");
    expect(readLegionOverview(doneRec, home).progressPct).toBe(100);

    const emptyCompleted = engine.createLegion({ cwd, title: "Empty Completed" }).legion;
    const emptyRec = engine.finishLegion(emptyCompleted.legionId, "Nothing dispatched", "completed");
    expect(readLegionOverview(emptyRec, home).progressPct).toBe(0);

    // 3. Planless cancelled & partial Missions with settled workers -> never fabricated to 100%.
    for (const outcome of ["cancelled", "partial"] as const) {
      const rec = engine.createLegion({ cwd, title: `Planless ${outcome}` }).legion;
      saveMembers(rec.legionId, [
        ...loadMembers(rec.legionId, home),
        { name: "w1", role: "worker", status: "waiting", cwd, workspaceMode: "inherit", taskIds: [], createdAt: old, updatedAt: old },
      ], home);
      const fin = engine.finishLegion(rec.legionId, "Stopped early", outcome);
      expect(readLegionOverview(fin, home).progressPct).toBe(99);
    }
  });

  it("caps incomplete high-step-count plans at 99% (199/200 -> 99, 200/200 -> 100)", () => {
    const { home, engine, legionId } = fixture();
    const nearlyDone: LegionPlan = {
      goal: "Large migration",
      updatedAt: old,
      steps: Array.from({ length: 200 }, (_, i) => ({
        title: `Step ${i + 1}`,
        status: i < 199 ? "done" : "in_progress",
      })),
    };
    savePlan(legionId, nearlyDone, home);
    expect(readLegionOverview(loadLegion(legionId, home)!, home).progressPct).toBe(99);

    const finishedPartial = engine.finishLegion(legionId, "199/200 done", "partial");
    expect(readLegionOverview(finishedPartial, home).progressPct).toBe(99);

    nearlyDone.steps[199]!.status = "done";
    savePlan(legionId, nearlyDone, home);
    expect(readLegionOverview(finishedPartial, home).progressPct).toBe(100);
  });
});
