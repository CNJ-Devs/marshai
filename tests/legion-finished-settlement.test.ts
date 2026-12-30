import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { LegionEngine } from "../src/legion/engine.js";
import { readBoardStats, readLegionOverview, readLegionSummary } from "../src/legion/overview.js";
import { loadLegion, loadMembers, saveLegion, saveMembers, savePlan } from "../src/legion/store.js";
import type { LegionMember, LegionPlan } from "../src/legion/types.js";
import { TaskRunner } from "../src/runner.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { createTaskId, getTaskPaths, saveTask } from "../src/store.js";
import { getHumanTakeover, resumeHumanTakeover, startHumanTakeover } from "../src/takeover.js";
import type { TaskRecord } from "../src/types.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import { inspectWorktreeLease } from "../src/worktree-lease.js";
import { createManagedWorktree } from "../src/worktree.js";
import { createTempTracker, initRepo } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
afterEach(cleanupTempDirs);

const old = "2020-01-01T00:00:00Z";
const plan: LegionPlan = {
  goal: "Ship", updatedAt: old, steps: [
    { title: "Build", status: "in_progress" }, { title: "Check", status: "pending" },
  ],
};

function fixture() {
  const home = fs.realpathSync.native(makeTempDir());
  const cwd = fs.realpathSync.native(makeTempDir());
  const engine = new LegionEngine({ marshaiHome: home, runner: new TaskRunner({ marshaiHome: home, env: {} }) });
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
      createdAt: old, updatedAt: old,
    });
    saveMembers(legionId, members, home);
  }
  function settled(humanCount: number) {
    const finished = loadLegion(legionId, home)!;
    expect(finished.status).toBe("finished");
    const stats = { stalls: [], counts: { waitingForHuman: humanCount } };
    expect(readBoardStats(finished, home, loadMembers(legionId, home))).toMatchObject(stats);
    expect(engine.checkStall(legionId).stalls).toEqual([]);
    expect(engine.checkStalls(legionId).stalls).toEqual([]);
    expect(engine.getStatus(legionId)).toMatchObject(stats);
    const summary = { ...stats, plan, progressPct: 100 };
    expect(readLegionSummary(finished, home)).toMatchObject(summary);
    const overview = readLegionOverview(finished, home, "vscode");
    expect(overview).toMatchObject(summary);
    const alerts = { stalls_count: 0, waiting_for_human_count: humanCount };
    expect(service.listLegions().legions).toMatchObject([{ ...alerts, progress_pct: 100 }]);
    expect(service.listCommanders().commanders).toMatchObject([alerts]);
    return overview;
  }
  return { home, cwd, engine, legion, legionId, worker, task, settled };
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
});
