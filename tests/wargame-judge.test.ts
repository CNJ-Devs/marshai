import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { LegionEngine } from "../src/legion/engine.js";
import {
  buildBlindJudgePrompt, freezeCandidateSnapshots, parseJudgeVerdict, selectBlindJudges, shuffleBlindEntries, synthesizeVerdict,
} from "../src/legion/judge.js";
import { getLegionPaths, loadWargameVerdict, saveWargameVerdict } from "../src/legion/store.js";
import { registerLegionTools } from "../src/legion/tools.js";
import type { WargameBlindOrder, WargameVerdict } from "../src/legion/types.js";
import { TaskRunner, type RunTaskParams } from "../src/runner.js";
import { createTaskId, getTaskPaths, loadTask, saveTask } from "../src/store.js";
import type { AdapterKind, StructuredTaskResult, TaskRecord, TaskStatus } from "../src/types.js";
import { createManagedWorktree } from "../src/worktree.js";
import { createTempTracker, FakeChildProcess, gitCmd, initRepo, useRepoTemplate } from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

const roster = [{ executor: "codex" }, { executor: "claude" }];
const recorded = { command: "pnpm test", passed: true, notes: "PRIVATE COMMAND NOTES" };
const ballot = (winner: string | null = "Entry A") => ({
  winner_label: winner,
  ranking: ["Entry A", "Entry B"].map((label, i) => ({
    label, score: 90 - i * 20, strengths: ["Coverage"], risks: ["Edge cases"],
  })),
  rationale: "Covers the requested behavior.",
  verification_commands_run: ["claimed-only"],
});
const result = (summary: string, commands_run: StructuredTaskResult["commands_run"] = []): StructuredTaskResult => ({
  status: "completed", summary, commands_run, changed_files: [], blockers: [], next_steps: [],
});

function commit(dir: string, file: string, content: string) {
  fs.writeFileSync(path.join(dir, file), content);
  gitCmd(dir, "add", "--", file);
  gitCmd(dir, "commit", "-qm", "fixture");
  return gitCmd(dir, "rev-parse", "HEAD");
}

function verdictOf(value: Awaited<ReturnType<LegionEngine["judgeWargame"]>>): WargameVerdict {
  if (!("verdict_id" in value)) throw new Error("Expected a verdict");
  return value;
}

const initJudgeRepo = useRepoTemplate(repo => {
  initRepo(repo);
  gitCmd(repo, "config", "user.name", "Test");
  gitCmd(repo, "config", "user.email", "test@example.com");
  return commit(repo, "source", "initial\n");
});

async function fixture(options: {
  judge?: boolean; judges?: string[]; statuses?: TaskStatus[];
} = {}) {
  const home = fs.realpathSync.native(makeTempDir("marshai-judge-"));
  const repo = fs.realpathSync.native(makeTempDir("marshai-judge-repo-"));
  const base = initJudgeRepo(repo);
  const config = getDefaultConfig();
  config.executors["builder-1"] = { ...config.executors.codex, model: "private.model+one", effort: "xhigh" };
  config.executors["builder-2"] = { ...config.executors.claude, model: "secret-model-2" };
  saveConfig(config, path.join(home, "config.json"));
  const runner = new TaskRunner({ marshaiHome: home, env: {} });
  const engine = new LegionEngine({ marshaiHome: home, runner });
  const statuses = options.statuses ?? ["completed", "completed"];
  const respond = vi.fn((_input: RunTaskParams) => result(JSON.stringify(ballot()), [recorded]));
  let index = 0;
  const run = vi.spyOn(runner, "run").mockImplementation(async input => {
    const id = input.taskId ?? createTaskId();
    const paths = getTaskPaths(id, home);
    const now = new Date().toISOString();
    const executor = input.executor!;
    const task: TaskRecord = {
      kind: "run", taskId: id, status: "completed", executor, adapter: config.executors[executor].adapter,
      cwd: input.cwd, sandbox: input.sandbox, model: input.model, effort: input.effort,
      sessionId: "private-session-" + id, worktree: input.worktree, createdAt: now, updatedAt: now,
      logPath: paths.logPath, outputPath: paths.outputPath, rawLastMessage: "PRIVATE RAW TRANSCRIPT",
    };
    if (input.worktree) {
      const checkout = createManagedWorktree(repo, id, home, { branchName: input.worktreeBranch, baseRef: input.baseRef });
      task.worktreePath = checkout.worktreePath;
      task.worktreePathVerified = true;
      task.status = statuses[index++];
      task.result = result("Finished.", [recorded]);
    } else {
      task.result = respond(input);
    }
    saveTask(task, home);
    return task;
  });
  const { legion, wargame } = await engine.createWargame({
    cwd: repo, goal: "Handle missing records.", judge: options.judge, judges: options.judges,
    candidates: statuses.map((_, i) => i === 0 ? "builder-1" : "builder-2"), maxConcurrency: statuses.length,
  });
  run.mockClear();
  const tasks = wargame.candidates.map(candidate => loadTask(candidate.taskId!, home)!);
  const legionId = legion.legionId;
  async function reviseFirstCandidate(revisedResult = tasks[0].result) {
    const parent = tasks[0];
    const taskId = createTaskId();
    const { logPath, outputPath } = getTaskPaths(taskId, home);
    vi.spyOn(runner, "resume").mockImplementationOnce(async () => {
      const revised: TaskRecord = {
        ...parent, kind: "resume", parentTaskId: parent.taskId, taskId, logPath, outputPath, result: revisedResult,
      };
      saveTask(revised, home);
      return revised;
    });
    const state = await engine.reviseWargameCandidate({ legionId, candidate: "cand-1", feedback: "Revise." });
    expect(state.wargame.candidates[0]).toMatchObject({ status: "completed", taskId });
  }
  return { home, repo, base, runner, engine, run, respond, tasks, legion, wargame, legionId, reviseFirstCandidate };
}

describe("read-only blind judge selection", () => {
  it("resolves call, saved panel and default rule in order, validating all profiles before starting", async () => {
    const config = getDefaultConfig();
    config.policy!.rules.push({ id: "wargame-judge", when: "judging", executor: "claude-readonly", effort: "high" });
    const saved = { configuredJudges: [{ executor: "antigravity-readonly" }] };
    expect(await selectBlindJudges(config, roster)).toMatchObject([
      { executor: "claude-readonly", effort: "high", same_family_judge: true },
    ]);
    expect(await selectBlindJudges(config, roster, saved)).toMatchObject([{ executor: "antigravity-readonly" }]);
    expect(await selectBlindJudges(config, roster, { ...saved, judgeExecutor: "codex-readonly" }))
      .toMatchObject([{ executor: "codex-readonly", sandbox: "read-only", same_family_judge: true }]);
    const panel = await selectBlindJudges(config, roster, {
      ...saved, judges: ["cursor-readonly", { executor: "codex-readonly", model: "judge-model", effort: "medium" }],
    });
    expect(panel).toMatchObject([
      { executor: "cursor-readonly", same_family_judge: false },
      { executor: "codex-readonly", model: "judge-model", effort: "medium", same_family_judge: true },
    ]);
    config.executors["impostor-readonly"] = config.executors.codex;
    await expect(selectBlindJudges(config, roster, { judgeExecutor: "impostor-readonly" })).rejects.toThrow(/read-only/);
    await expect(selectBlindJudges(config, roster, { judges: ["codex-readonly", "claude"] })).rejects.toThrow(/read-only/);
    await expect(selectBlindJudges(config, roster, {
      judges: [{ executor: "codex-readonly", sandbox: "workspace-write" }],
    })).rejects.toThrow(/read-only/);
    await expect(selectBlindJudges(config, roster, {
      judges: [{ executor: "codex", sandbox: "read-only" }],
    })).rejects.toThrow(/read-only/);
    config.executors["claude-readonly"].enabled = false;
    await expect(selectBlindJudges(config, roster)).rejects.toThrow(/disabled/);
  });

  it("prefers a ready third family, recognizes shared models through other adapters and falls back honestly", async () => {
    const config = getDefaultConfig();
    expect(await selectBlindJudges(config, roster)).toMatchObject([
      { executor: "antigravity-readonly", same_family_judge: false },
    ]);
    config.executors["opencode-readonly"].model = "anthropic/claude-sonnet-4";
    delete config.executors["cursor-readonly"].sandbox;
    expect(await selectBlindJudges(config, roster, {
      health: async name => name === "antigravity-readonly" ? "needs_auth" : "ready",
    })).toMatchObject([{ executor: "cursor-readonly", same_family_judge: false }]);
    expect(await selectBlindJudges(config, roster, {
      health: async name => {
        if (name === "antigravity-readonly") throw new Error("probe failed");
        return "ready" as const;
      },
    })).toMatchObject([{ executor: "cursor-readonly" }]);
    config.defaultExecutor = "claude";
    const health = (name: string) => ["codex-readonly", "claude-readonly"].includes(name) ? "ready" as const : "unavailable" as const;
    expect(await selectBlindJudges(config, roster, { health })).toMatchObject([
      { executor: "claude-readonly", same_family_judge: true },
    ]);
    await expect(selectBlindJudges(config, roster, { health: () => "unavailable" })).rejects.toThrow(/ready read-only/);
    config.executors = { codex: config.executors.codex };
    await expect(selectBlindJudges(config, roster)).rejects.toThrow(/No enabled read-only/);
  });
});

// Real worktree snapshots run many synchronous Git commands, sometimes twice per verdict.
describe("frozen blind evaluation", { timeout: 20_000 }, () => {
  it("keeps attribution out of every prompt field and decodes the shuffled winner with exact Git anchors", async () => {
    const { engine, home, repo, base, run, legionId, tasks, wargame } = await fixture();
    const [first, second] = tasks;
    const privateValues = [
      ...tasks.flatMap(task => [task.executor, task.adapter, task.model!, task.worktreePath!, task.taskId, task.sessionId!]),
      ...wargame.candidates.flatMap(item => [item.worktreeBranch, item.name]), home, repo, legionId, "xhigh",
    ];
    const identity = privateValues.join(" ");
    first.result = result("Fixed the case. " + identity, [
      { ...recorded, command: "pnpm test /tmp/private-test.ts " + identity },
      { ...recorded, command: "npm run lint src/private-file.ts", passed: false },
    ]);
    saveTask(first, home);
    fs.writeFileSync(first.logPath, "PRIVATE RAW LOG");
    commit(repo, "unrelated", "ADVANCED MAIN ONLY\n");
    const dir = second.worktreePath!;
    const head = commit(dir, "feature", "committed solution\n" + identity + "\n");
    fs.writeFileSync(path.join(dir, "source"), "uncommitted solution\n");
    fs.writeFileSync(path.join(dir, "new-file"), "new untracked solution\n");
    const verdict = verdictOf(await engine.judgeWargame({
      legionId, instructions: "Check error cases. " + identity, randomInt: () => 0,
      health: name => name === "antigravity-readonly" ? "ready" : "unavailable",
    }));
    expect(run).toHaveBeenCalledTimes(1);
    const input = run.mock.calls[0][0];
    expect(input).toMatchObject({ cwd: repo, sandbox: "read-only", worktree: false, executor: "antigravity-readonly" });
    for (const value of [...privateValues, base, head, "PRIVATE", "private-test.ts", "private-file.ts", "ADVANCED MAIN ONLY"]) {
      expect(input.prompt.toLowerCase()).not.toContain(value.toLowerCase());
    }
    for (const value of ["Handle missing records.", "Check error cases.", "committed solution", "uncommitted solution",
      "new untracked solution", "PASS pnpm test", "FAIL npm lint", "Fixed the case.", "winner_label"]) {
      expect(input.prompt).toContain(value);
    }
    expect(input.prompt).toContain('"dirty_files":2');
    expect(input.prompt).toContain('"total":2,"passed":1,"failed":1');
    expect(verdict).toMatchObject({
      base_commit: base, panel_size: 1, consensus: "single", winner: "cand-2", same_family_judge: false,
      verification_executed: false, snapshot_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      judges: [{
        winner: "cand-2", verification_note: expect.stringMatching(/Diff-only/),
        blind_order: [
          { label: "Entry A", candidate: "cand-2", snapshotHead: head, snapshotTree: gitCmd(dir, "rev-parse", "HEAD^{tree}") },
          { label: "Entry B", candidate: "cand-1", snapshotHead: base },
        ],
        ranking: [{ candidate: "cand-2", score: 90 }, { candidate: "cand-1", score: 70 }],
      }],
    });
    expect(verdict.stale_snapshot).toBeUndefined();
    expect(JSON.stringify(verdict)).not.toMatch(/PRIVATE|claimed-only|uncommitted solution/);
    expect(loadWargameVerdict(legionId, home)).toEqual(verdict);
    expect(gitCmd(dir, "status", "--porcelain")).toContain("?? new-file");
  });

  it("bounds the diff, accepts terminal failures, excludes active or unverified checkouts and labels entries beyond Z", async () => {
    const { home, tasks, legion, wargame } = await fixture({
      statuses: ["failed", "cancelled", "timed_out", "running", "completed"],
    });
    fs.writeFileSync(path.join(tasks[0].worktreePath!, "source"), "示例".repeat(1000));
    saveTask({ ...tasks[4], worktreePath: legion.cwd }, home);
    const { snapshots } = freezeCandidateSnapshots(legion, wargame, home, { maxDiffBytes: 200 });
    expect(snapshots.map(row => row.status)).toEqual(["failed", "cancelled", "timed_out"]);
    expect(snapshots[0].truncated).toBe(true);
    expect(Buffer.byteLength(snapshots[0].diff)).toBeLessThanOrEqual(200);
    expect(snapshots[0].diff).not.toContain("\uFFFD");
    const expanded = Array.from({ length: 27 }, (_, i) => ({ ...snapshots[0], candidate: "cand-" + (i + 1) }));
    const { entries, orderMap } = shuffleBlindEntries(expanded, max => max - 1);
    expect(entries[25].label).toBe("Entry Z");
    expect(orderMap[26]).toMatchObject({ label: "Entry 27", candidate: "cand-27" });
    expect(JSON.stringify(entries)).not.toMatch(/cand-|headCommit|treeOid|taskId|sessionId|worktree|executor|adapter|model/);
    for (const task of tasks) saveTask({ ...task, worktreePathVerified: false }, home);
    expect(() => freezeCandidateSnapshots(legion, wargame, home)).toThrow(/No settled/);
  });

  it("counts every dirty file and preserves ordinary words containing short identity tokens", async () => {
    const { home, tasks, legion, wargame } = await fixture();
    const dir = tasks[0].worktreePath!;
    const content = "allow overflow, use low with cli";
    for (let i = 0; i < 121; i++) fs.writeFileSync(path.join(dir, "file-" + i), content);
    gitCmd(dir, "add", ".");
    saveTask({ ...tasks[0], executor: "cli", effort: "low", result: result("client flow by cli at low") }, home);
    const frozen = freezeCandidateSnapshots({ ...legion, goal: content }, wargame, home);
    expect(frozen.goal).toBe("allow overflow, use [...] with [...]");
    expect(frozen.snapshots[0]).toMatchObject({ dirtyFiles: 121, summary: "client flow by [...] at [...]" });
    expect(frozen.snapshots[0].diff).toContain("+allow overflow, use [...] with [...]");
    expect(frozen.complete).toBe(true);
  });

  it("fits argv-based judges even after JSON escaping, with the same UTF-8 patch budget for each entry", () => {
    const entries = ["Entry A", "Entry B", "Entry C"].map(label => ({
      label, status: "completed", summary: null, dirty_files: 1, truncated: false,
      commands_run: { total: 0, passed: 0, failed: 0, lines: [] }, diff: '改"\n'.repeat(12_000),
    }));
    const prompt = buildBlindJudgePrompt("Compare changes", entries);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(96 * 1024);
    const visible = JSON.parse(prompt.split("Frozen entries (JSON)\n\n")[1]) as typeof entries;
    expect(visible.map(entry => entry.label)).toEqual(entries.map(entry => entry.label));
    for (const entry of visible) {
      expect(entry.diff.length).toBeGreaterThan(0);
      expect(entry.diff).toBe(visible[0].diff);
      expect(entry.diff).not.toContain("\uFFFD");
      expect(entry.truncated).toBe(true);
    }
    expect(() => buildBlindJudgePrompt("G".repeat(100_000), entries)).toThrow(/prompt budget/);
  });

  it("freezes all entries before the first judge, shuffles independently and persists a stale split panel", async () => {
    const { engine, legionId, home, run, respond, tasks } = await fixture({ judges: ["claude-readonly", "codex-readonly"] });
    const dir = tasks[0].worktreePath!;
    const before = gitCmd(dir, "rev-parse", "HEAD^{tree}");
    respond.mockImplementationOnce(() => {
      commit(dir, "late", "written during judging\n");
      return result(JSON.stringify(ballot()), [recorded]);
    });
    const randomInt = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1);
    const verdict = verdictOf(await engine.judgeWargame({ legionId, randomInt }));
    expect(randomInt.mock.calls).toEqual([[2], [2]]);
    expect(run).toHaveBeenCalledTimes(2);
    for (const [input] of run.mock.calls) expect(input.prompt).not.toContain("written during judging");
    expect(verdict).toMatchObject({
      stale_snapshot: true, panel_size: 2, winner: null, consensus: "split",
      verification_executed: true, same_family_judge: true,
      judges: [
        { judge_executor: "claude-readonly", winner: "cand-2", verification_executed: false },
        { judge_executor: "codex-readonly", winner: "cand-1", verification_executed: true },
      ],
    });
    expect(verdict.rankings).toHaveLength(2);
    for (const ranking of verdict.rankings) expect(ranking).toMatchObject({ score: 80, votes: 1 });
    expect(verdict.judges.map(run => run.blind_order.map(entry => entry.candidate)))
      .toEqual([["cand-2", "cand-1"], ["cand-1", "cand-2"]]);
    for (const judge of verdict.judges) {
      expect(judge.blind_order.find(entry => entry.candidate === "cand-1")!.snapshotTree).toBe(before);
    }
    expect(gitCmd(dir, "rev-parse", "HEAD^{tree}")).not.toBe(before);
    const restarted = new LegionEngine({ marshaiHome: home, runner: new TaskRunner({ marshaiHome: home, env: {} }) });
    const summary = restarted.buildWargameMatrix(legionId).verdict;
    expect(summary).toEqual(restarted.getWargameStatus(legionId).verdict);
    expect(summary).toMatchObject({ verdict_id: verdict.verdict_id, stale_snapshot: true, consensus: "split" });
    expect(JSON.stringify(summary)).not.toMatch(/blind_order|judges|task_id|adapter|codex|claude|rationale|rankings/);
  });

  it("flags last-byte edits beyond the preview even with identical dirty counts and HEAD, then replaces the warning", async () => {
    const { engine, home, legionId, tasks, respond } = await fixture();
    const large = path.join(tasks[0].worktreePath!, "untracked");
    const prefix = "a".repeat(80 * 1024);
    fs.writeFileSync(large, prefix + "A");
    respond.mockImplementationOnce(() => {
      fs.writeFileSync(large, prefix + "B");
      return result(JSON.stringify(ballot()));
    });
    const params = { legionId, judgeExecutor: "codex-readonly", randomInt: () => 0 };
    const stale = verdictOf(await engine.judgeWargame(params));
    expect(stale).toMatchObject({ verification_executed: false, stale_snapshot: true });
    const current = verdictOf(await engine.judgeWargame(params));
    expect(current.snapshot_digest).not.toBe(stale.snapshot_digest);
    expect(current.stale_snapshot).toBeUndefined();
    expect(loadWargameVerdict(legionId, home)).toEqual(current);
    expect(engine.buildWargameMatrix(legionId).verdict?.verdict_id).toBe(current.verdict_id);
  });

  it("binds dirty binary bytes independently of the patch and warns when a file exceeds the safe read limit", async () => {
    const { home, tasks, engine, legion, wargame, legionId } = await fixture();
    const dir = tasks[0].worktreePath!;
    const freeze = () => freezeCandidateSnapshots(legion, wargame, home, { maxDiffBytes: 0 });
    fs.writeFileSync(path.join(dir, "source"), Buffer.from([0, 1, 2]));
    const before = freeze();
    fs.writeFileSync(path.join(dir, "source"), Buffer.from([0, 1, 3]));
    const after = freeze();
    expect(after.snapshots).toEqual(before.snapshots);
    expect(after.digest).not.toEqual(before.digest);
    fs.writeFileSync(path.join(dir, "oversized"), Buffer.alloc(300_000));
    expect(freeze().complete).toBe(false);
    const verdict = verdictOf(await engine.judgeWargame({ legionId, judgeExecutor: "claude-readonly" }));
    expect(verdict.stale_snapshot).toBe(true);
  });

  it("notices an untracked script becoming executable beyond the patch preview", async () => {
    const { engine, legionId, tasks, respond } = await fixture();
    const dir = tasks[0].worktreePath!;
    fs.writeFileSync(path.join(dir, "a.txt"), "a".repeat(80 * 1024));
    const script = path.join(dir, "z.sh");
    fs.writeFileSync(script, "#!/bin/sh\n", { mode: 0o644 });
    respond.mockImplementationOnce(input => {
      expect(input.prompt).not.toContain("z.sh");
      fs.chmodSync(script, 0o755);
      return result(JSON.stringify(ballot()));
    });
    const verdict = verdictOf(await engine.judgeWargame({ legionId, judgeExecutor: "codex-readonly" }));
    expect(verdict.stale_snapshot).toBe(true);
  });
});

describe("ballots and verification evidence", () => {
  const order: WargameBlindOrder[] = ["cand-2", "cand-1"].map((candidate, i) => ({
    label: i ? "Entry B" : "Entry A", candidate, snapshotHead: "a".repeat(40), snapshotTree: "b".repeat(40),
  }));
  function parse(adapter: AdapterKind, data: Partial<TaskRecord>) {
    const executor = adapter + "-readonly";
    const task: TaskRecord = {
      adapter, executor, kind: "run", status: "completed", taskId: "tsk_judge", sandbox: "read-only",
      createdAt: "", updatedAt: "", logPath: "", outputPath: "", cwd: "", ...data,
    };
    return parseJudgeVerdict(task, order, { adapter, executor, sandbox: "read-only", same_family_judge: false });
  }

  it.each(["antigravity", "claude", "opencode", "cursor"] as const)(
    "does not credit claimed shell commands to the %s plan adapter", adapter => {
      expect(parse(adapter, { result: result(JSON.stringify(ballot()), [recorded]) })).toMatchObject({
        verification_executed: false, verification_note: expect.stringMatching(/Diff-only/),
      });
    }
  );

  it("requires structured commands even for a shell-capable judge and treats a failed check as executed", () => {
    const json = JSON.stringify(ballot());
    expect(parse("codex", { result: result("See verdict."), rawLastMessage: "Report\n```json\n" + json + "\n```" }))
      .toMatchObject({ winner: "cand-2", verification_executed: false });
    expect(parse("codex", { result: result(json) }).verification_executed).toBe(false);
    expect(parse("codex", { result: result(json, [{ ...recorded, command: "  " }]) }).verification_executed).toBe(false);
    expect(parse("codex", { result: result(json, [{ ...recorded, command: "Not run" }]) }).verification_executed).toBe(false);
    expect(parse("codex", { result: result(json, [{ ...recorded, passed: false }]) }).verification_executed).toBe(true);
  });

  it("rejects unknown labels, duplicate or incomplete rankings, invalid scores and failed tasks without echoing output", () => {
    const bad = (data: unknown) => () => parse("codex", { rawLastMessage: JSON.stringify(data) });
    const good = ballot();
    expect(bad(ballot("Entry X"))).toThrow(/Unknown blind/);
    expect(bad({ ...good, ranking: [{ ...good.ranking[0], label: "cand-1" }, good.ranking[1]] })).toThrow(/Unknown blind/);
    expect(bad({ ...good, ranking: [good.ranking[0], good.ranking[0]] })).toThrow(/exactly once/);
    expect(bad({ ...good, ranking: good.ranking.slice(1) })).toThrow(/exactly once/);
    expect(bad({ ...good, ranking: [{ ...good.ranking[0], score: -10 }] })).toThrow(/Invalid blind/);
    expect(bad({ ...good, verification_commands_run: true })).toThrow(/Invalid blind/);
    expect(() => parse("codex", { rawLastMessage: "PRIVATE LOG" }))
      .toThrow("Invalid blind judge verdict. Expected a JSON winner_label, ranking and rationale.");
    expect(() => parse("codex", { rawLastMessage: JSON.stringify(good), status: "timed_out" })).toThrow(/did not complete/);
    expect(parse("codex", { result: result(JSON.stringify(ballot(null))) }).winner).toBeNull();
  });

  it("distinguishes unanimity, strict majority and abstention from a split", async () => {
    const { wargame } = await fixture();
    const vote = (label: string | null) => parse("codex", { rawLastMessage: JSON.stringify(ballot(label)) });
    const yes = vote("Entry A");
    const no = vote("Entry B");
    const abstain = vote(null);
    expect(synthesizeVerdict(wargame, "digest", [yes, yes])).toMatchObject({ consensus: "unanimous", winner: "cand-2" });
    expect(synthesizeVerdict(wargame, "digest", [yes, no, yes])).toMatchObject({
      panel_size: 3, consensus: "majority", winner: "cand-2",
      rankings: [{ candidate: "cand-2", votes: 2 }, { candidate: "cand-1", votes: 1 }],
    });
    expect(synthesizeVerdict(wargame, "digest", [yes, abstain])).toMatchObject({ consensus: "split", winner: null });
    expect(synthesizeVerdict(wargame, "digest", [abstain])).toMatchObject({ consensus: "single", winner: null });
  }, 15_000);
});

describe("Wargame judge lifecycle and persistence", { timeout: 20_000 }, () => {
  it("publishes both overlapping judges when they finish in request order", async () => {
    const { engine, home, legionId, run } = await fixture();
    const params = { legionId, judgeExecutor: "codex-readonly" };
    const runJudge = run.getMockImplementation()!;
    let started!: () => void;
    let release!: () => void;
    const secondStarted = new Promise<void>(resolve => { started = resolve; });
    const firstPublished = new Promise<void>(resolve => { release = resolve; });
    run.mockImplementationOnce(async input => {
      await secondStarted;
      return runJudge(input);
    }).mockImplementationOnce(async input => {
      started();
      await firstPublished;
      return runJudge(input);
    });
    const first = engine.judgeWargame({ ...params, randomInt: () => 0 });
    const second = engine.judgeWargame({ ...params, randomInt: () => 1 });
    const earlier = verdictOf(await first);
    expect(loadWargameVerdict(legionId, home)).toEqual(earlier);
    release();
    const later = verdictOf(await second);
    expect(later.winner).not.toBe(earlier.winner);
    expect(loadWargameVerdict(legionId, home)).toEqual(later);
  });

  it("allows an in-flight judge to publish when the next judge request fails", async () => {
    const { engine, home, legionId, run, respond } = await fixture();
    const params = { legionId, judgeExecutor: "codex-readonly" };
    const runJudge = run.getMockImplementation()!;
    run.mockImplementationOnce(async input => {
      const task = await runJudge(input);
      await expect(engine.judgeWargame({ legionId, judgeExecutor: "codex" })).rejects.toThrow(/read-only/);
      respond.mockReturnValueOnce(result(JSON.stringify(ballot("Entry unknown"))));
      await expect(engine.judgeWargame(params)).rejects.toThrow(/Unknown blind/);
      return task;
    });
    const valid = verdictOf(await engine.judgeWargame(params));
    expect(valid.stale_snapshot).toBeUndefined();
    expect(loadWargameVerdict(legionId, home)).toEqual(valid);
  });

  it("rejects publication after a revision even when the new task produces identical evidence", async () => {
    const { engine, home, legionId, run, reviseFirstCandidate } = await fixture();
    const runJudge = run.getMockImplementation()!;
    run.mockImplementationOnce(async input => {
      const task = await runJudge(input);
      await reviseFirstCandidate();
      return task;
    });
    const late = verdictOf(await engine.judgeWargame({ legionId, judgeExecutor: "codex-readonly" }));
    const { legion, wargame } = engine.getWargameStatus(legionId);
    expect(freezeCandidateSnapshots(legion, wargame, home).digest).toBe(late.snapshot_digest);
    expect(late.stale_snapshot).toBe(true);
    expect(loadWargameVerdict(legionId, home)).toBeNull();
  });

  it.each(["a candidate revision", "the same snapshot"])(
    "keeps the newer verdict for %s when an older judge finishes last", async scenario => {
      const { engine, home, legionId, reviseFirstCandidate, runner, run } = await fixture();
      const other = new LegionEngine({ marshaiHome: home, runner });
      const params = { legionId, judgeExecutor: "codex-readonly" };
      const runJudge = run.getMockImplementation()!;
      let newer!: WargameVerdict;
      run.mockImplementationOnce(async input => {
        const task = await runJudge(input);
        if (scenario === "a candidate revision") await reviseFirstCandidate(result("Revised solution."));
        newer = verdictOf(await other.judgeWargame({ ...params, randomInt: () => 1 }));
        expect(newer.stale_snapshot).toBeUndefined();
        expect(loadWargameVerdict(legionId, home)).toEqual(newer);
        return task;
      });

      const late = verdictOf(await engine.judgeWargame({ ...params, randomInt: () => 0 }));
      expect(late).toMatchObject({ winner: "cand-2", stale_snapshot: true });
      expect(newer.winner).toBe("cand-1");
      expect(loadWargameVerdict(legionId, home)).toEqual(newer);
      const summary = engine.getWargameStatus(legionId).verdict;
      expect(summary?.verdict_id).toBe(newer.verdict_id);
      expect(engine.buildWargameMatrix(legionId).verdict).toEqual(summary);
      const overview = engine.buildOverview(legionId).wargame!;
      expect(overview.verdict).toEqual(newer);
      expect(overview.matrix.verdict).toEqual(summary);
    }
  );

  it("keeps the previous verdict when the working tree changes during a re-judge", async () => {
    const { engine, home, legionId, tasks, respond } = await fixture();
    const params = { legionId, judgeExecutor: "codex-readonly" };
    const previous = verdictOf(await engine.judgeWargame(params));
    respond.mockImplementationOnce(() => {
      fs.writeFileSync(path.join(tasks[0].worktreePath!, "source"), "changed during evaluation");
      return result(JSON.stringify(ballot()));
    });
    const late = verdictOf(await engine.judgeWargame(params));
    expect(late.stale_snapshot).toBe(true);
    expect(loadWargameVerdict(legionId, home)).toEqual(previous);
  });

  it("refuses a redirected judge generation during publication and reservation", async () => {
    const { engine, home, repo, legionId, respond } = await fixture();
    const { judgeGenerationPath } = getLegionPaths(legionId, home);
    const outside = path.join(repo, "sentinel");
    fs.writeFileSync(outside, "untouched");
    respond.mockImplementationOnce(() => {
      fs.unlinkSync(judgeGenerationPath);
      fs.symlinkSync(outside, judgeGenerationPath);
      return result(JSON.stringify(ballot()));
    });
    const params = { legionId, judgeExecutor: "codex-readonly" };
    await expect(engine.judgeWargame(params)).rejects.toThrow(/symlink/);
    await expect(engine.judgeWargame(params)).rejects.toThrow(/symlink/);
    expect(loadWargameVerdict(legionId, home)).toBeNull();
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched");
  });

  it("returns running IDs on a short wait and synthesizes a real runner's structured output after completion", async () => {
    const { home, repo, legionId, tasks } = await fixture({ statuses: ["running", "completed"] });
    saveTask({ ...tasks[0], status: "completed" }, home);
    const child = new FakeChildProcess();
    let stdin = "";
    let output = "";
    const runner = new TaskRunner({
      marshaiHome: home, env: {},
      spawnFn: (_cmd, args, options) => {
        expect(options.cwd).toBe(repo);
        expect(args[args.indexOf("-s") + 1]).toBe("read-only");
        output = args[args.indexOf("-o") + 1];
        child.stdin.on("data", chunk => { stdin += chunk; });
        return child as unknown as ChildProcess;
      },
    });
    const engine = new LegionEngine({ marshaiHome: home, runner });
    const pending = await engine.judgeWargame({ legionId, judgeExecutor: "codex-readonly", waitMs: 0, randomInt: () => 0 });
    if (!("task_ids" in pending)) throw new Error("Expected running judge task");
    expect(pending.status).toBe("running");
    expect(pending.task_ids).toHaveLength(1);
    expect(loadWargameVerdict(legionId, home)).toBeNull();
    expect(stdin).toContain("winner_label");
    expect(stdin).not.toMatch(/builder-|private-session-|cand-\d|PRIVATE|marshai\/wg-/);
    for (const task of tasks) expect(stdin).not.toContain(task.taskId);
    fs.writeFileSync(output, JSON.stringify(result(JSON.stringify(ballot()), [recorded])));
    child.stdout.end();
    child.stderr.end();
    child.emit("close", 0);
    await engine.flushBackgroundWatchers();
    expect(loadWargameVerdict(legionId, home)).toMatchObject({
      winner: "cand-2", verification_executed: true, judges: [{ task_id: pending.task_ids[0] }],
    });
  });

  it("skips when disabled, honors explicit MCP overrides and exposes only the latest summary in status and matrix", async () => {
    const { engine, run, home, legionId, repo } = await fixture({ judge: false, judges: ["claude-readonly"] });
    const server = new McpServer({ name: "legion", version: "1" });
    registerLegionTools(server, engine);
    const client = new Client({ name: "judge", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    async function call(action: string, args: Record<string, unknown> = {}) {
      const reply = await client.callTool({ name: "marshai_wargame", arguments: { action, legion_id: legionId, ...args } });
      const text = (reply.content as { text: string }[])[0].text;
      return { error: !!reply.isError, data: JSON.parse(text), text };
    }
    try {
      expect((await call("judge")).data).toMatchObject({ skipped: true, reason: expect.stringMatching(/disabled/) });
      expect((await call("judge", { judges: [] })).data.skipped).toBe(true);
      expect((await call("judge", { judge_executor: "codex" })).error).toBe(true);
      expect((await call("judge", { judges: ["claude-readonly", "codex"] })).error).toBe(true);
      expect(loadWargameVerdict(legionId, home)).toBeNull();
      expect(run).not.toHaveBeenCalled();
      const first = await call("judge", {
        judges: [{ executor: "codex-readonly", model: "reviewer", effort: "high" }],
        instructions: "Check input validation.", wait_ms: 74, timeout_ms: 6500,
      });
      expect(first.error).toBe(false);
      expect(first.data).toMatchObject({ consensus: "single", panel_size: 1, verification_executed: true });
      expect(run.mock.calls[0][0]).toMatchObject({
        cwd: repo, sandbox: "read-only", worktree: false, model: "reviewer", effort: "high",
        waitMs: 74, timeoutMs: 6500, prompt: expect.stringContaining("Check input validation."),
      });
      const second = await call("judge", { judge_executor: "claude-readonly" });
      expect(second.data).toMatchObject({ panel_size: 1, verification_executed: false });
      expect(second.data.verdict_id).not.toBe(first.data.verdict_id);
      for (const action of ["status", "matrix"]) {
        const reply = await call(action);
        expect(reply.data.verdict).toMatchObject({ verdict_id: second.data.verdict_id, winner: second.data.winner });
        expect(reply.text).not.toMatch(/PRIVATE|blind_order|rationale|judge_executor|reviewer/);
      }
      vi.spyOn(engine, "getSessionContext").mockReturnValue({ role: "executor", depth: 1, maxDepth: 2, taskId: "worker" });
      expect((await call("judge", { judge_executor: "codex-readonly" })).error).toBe(true);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps the previous verdict on a bad ballot and refuses traversal, mismatched IDs and symlink reads or writes", async () => {
    const { engine, home, repo, legionId, respond } = await fixture();
    const params = { legionId, judgeExecutor: "codex-readonly" };
    const verdict = verdictOf(await engine.judgeWargame(params));
    const { verdictPath } = getLegionPaths(legionId, home);
    expect(fs.readFileSync(verdictPath, "utf8")).not.toMatch(/PRIVATE|rawLastMessage|outputPath|logPath|diff_text/);
    respond.mockReturnValueOnce(result(JSON.stringify(ballot("Entry unknown"))));
    await expect(engine.judgeWargame(params)).rejects.toThrow(/Unknown blind/);
    expect(loadWargameVerdict(legionId, home)).toEqual(verdict);
    expect(() => loadWargameVerdict("../escape", home)).toThrow(/Invalid/);
    expect(() => saveWargameVerdict("other", verdict, home)).toThrow(/Mismatched/);
    fs.writeFileSync(verdictPath, JSON.stringify({ ...verdict, legion_id: "other" }));
    expect(() => loadWargameVerdict(legionId, home)).toThrow(/Mismatched/);
    fs.unlinkSync(verdictPath);
    const outside = path.join(repo, "sentinel");
    fs.writeFileSync(outside, "untouched");
    fs.symlinkSync(outside, verdictPath);
    expect(() => loadWargameVerdict(legionId, home)).toThrow(/symlink/);
    expect(() => saveWargameVerdict(legionId, verdict, home)).toThrow(/symlink/);
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched");
  });
});
