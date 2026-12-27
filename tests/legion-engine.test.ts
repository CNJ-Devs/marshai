import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { LegionEngine } from "../src/legion/engine.js";
import { assertSafeLegionId, getLegionPaths } from "../src/legion/store.js";
import { removeManagedWorktreeSafe } from "../src/worktree.js";
import type { SpawnFn } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-legion-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(signal?: NodeJS.Signals | number): boolean {
    this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
    this.stdout.end();
    this.stderr.end();
    this.emit("close", null);
    return true;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("LegionEngine & store safety", () => {
  it("rejects path traversal and symlink escapes in legion store", () => {
    const home = makeTempDir("marshai-legion-sec-");
    expect(() => assertSafeLegionId("../escape")).toThrow();
    expect(() => assertSafeLegionId("a/b")).toThrow();
    expect(() => assertSafeLegionId("..")).toThrow();

    const legionsRoot = path.join(home, "legions");
    fs.mkdirSync(legionsRoot, { recursive: true });
    const outside = makeTempDir("marshai-outside-");
    fs.symlinkSync(outside, path.join(legionsRoot, "lgn_sym"));

    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);
    const runner = new TaskRunner({ marshaiHome: home, configPath });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    expect(() => engine.getStatus("lgn_sym")).toThrow(/symlink/i);
    expect(getLegionPaths("lgn_ok", home).legionDir).toContain(path.join("legions", "lgn_ok"));

    // Symlinked legions root itself must be rejected
    const homeSymRoot = makeTempDir("marshai-legion-root-sym-");
    fs.symlinkSync(outside, path.join(homeSymRoot, "legions"));
    const runner2 = new TaskRunner({ marshaiHome: homeSymRoot, configPath });
    const engine2 = new LegionEngine({ marshaiHome: homeSymRoot, configPath, runner: runner2 });
    expect(() => engine2.getStatus("lgn_any")).toThrow(/symlink/i);
  });

  it("supports create, sharded add, warm resume post, switchModel, channels, plan, fork, overview, and finish", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    initGitRepo(repo);
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const spawnedArgs: string[][] = [];
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      spawnedArgs.push([...args]);
      const child = new FakeChildProcess();
      const outIdx = args.indexOf("-o");
      const outputPath = outIdx >= 0 ? args[outIdx + 1] : "";
      let promptText = "";
      child.stdin.on("data", (chunk) => {
        promptText += chunk.toString("utf8");
      });
      child.stdin.on("end", () => {
        const isResume = args.includes("resume");
        const sessionId = isResume ? args[args.indexOf("resume") + 6] ?? "ses_resumed" : `ses_${spawnedArgs.length}`;
        child.stdout.write(`${JSON.stringify({ thread_id: sessionId })}\n`);
        if (outputPath) {
          fs.writeFileSync(
            outputPath,
            JSON.stringify({
              status: "completed",
              summary: isResume
                ? `Resumed ok for: ${promptText.slice(0, 40)}`
                : `Completed slice`,
              changed_files: [],
              commands_run: [],
              blockers: [],
              next_steps: [],
            }),
            "utf8"
          );
        }
        child.stdout.end();
        child.stderr.end();
        child.exitCode = 0;
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });

    const { legion } = engine.createLegion({
      title: "Demo Legion",
      goal: "Ship Legion",
      cwd: repo,
    });
    expect(engine.listLegions()).toHaveLength(1);
    expect(engine.setTitle(legion.legionId, "Renamed Legion").title).toBe("Renamed Legion");
    expect((await engine.listModels()).default_executor).toBe("codex");

    // Sharded add (2 workers)
    const addRes = await engine.addWorker({
      legionId: legion.legionId,
      name: "coder",
      brief: "Implement core module",
      tasks: ["part A", "part B"],
      channels: ["backend"],
      waitMs: 5000,
    });
    expect(addRes.added.map((m) => m.name)).toEqual(["coder-1", "coder-2"]);
    await engine.flushBackgroundWatchers();

    const firstSession = engine.getStatus(legion.legionId).members.find((m) => m.name === "coder-1")?.sessionId;
    expect(firstSession).toBeTruthy();

    // Switch model preserves sessionId on same-executor switch
    const switched = await engine.switchModel({
      legionId: legion.legionId,
      name: "coder-1",
      model: "gpt-custom",
      effort: "xhigh",
    });
    expect(switched.member.model).toBe("gpt-custom");
    expect(switched.member.effort).toBe("xhigh");
    expect(switched.member.sessionId).toBe(firstSession);
    expect(switched.woken).toEqual([]);

    // Reject @#main
    await expect(
      engine.postMessage({ legionId: legion.legionId, author: "coordinator", text: "@#main hello" })
    ).rejects.toThrow(/@#main/);

    // Post @coder-1 triggers warm resume with switched model
    const postRes = await engine.postMessage({
      legionId: legion.legionId,
      author: "coordinator",
      text: "@coder-1 please polish tests\nScreenshot: /tmp/snap.png | UI ready",
    });
    expect(postRes.woken).toEqual(["coder-1"]);
    await engine.flushBackgroundWatchers();
    const resumeCall = spawnedArgs.find((a) => a.includes("resume"));
    expect(resumeCall).toBeTruthy();
    expect(resumeCall).toContain("gpt-custom");

    // Fork from coder-1
    const forked = await engine.addWorker({
      legionId: legion.legionId,
      name: "reviewer",
      role: "worker",
      brief: "Audit coder-1 work",
      fork: "coder-1",
      waitMs: 5000,
    });
    expect(forked.added[0]?.forkedFrom).toBe("coder-1");
    await engine.flushBackgroundWatchers();

    // Channel lifecycle
    const ch = engine.manageChannel({
      legionId: legion.legionId,
      action: "create",
      name: "ui",
      member: "reviewer",
    });
    expect(ch.channel?.name).toBe("ui");
    engine.manageChannel({ legionId: legion.legionId, action: "unsubscribe", name: "ui", member: "reviewer" });
    engine.manageChannel({ legionId: legion.legionId, action: "archive", name: "ui" });

    // Plan & overview
    engine.updatePlan({
      legionId: legion.legionId,
      goal: "Ship Legion",
      steps: [
        { title: "Build engine", status: "done", owner: "coder-1" },
        { title: "Review", status: "in_progress", owner: "reviewer" },
      ],
    });
    const overview = engine.buildOverview(legion.legionId);
    expect(overview.progressPct).toBe(50);
    expect(overview.recentScreenshots).toEqual([{ path: "/tmp/snap.png", caption: "UI ready" }]);

    // waitBoard immediate hit
    const waitRes = await engine.waitBoard({
      legionId: legion.legionId,
      sinceSeq: 0,
      timeoutMs: 200,
    });
    expect(waitRes.timedOut).toBe(false);
    expect(waitRes.messages.length).toBeGreaterThan(0);

    // Finish
    const finished = engine.finishLegion(legion.legionId, "All slices complete");
    expect(finished.status).toBe("finished");
  });

  it("refuses to kill a worker with a dirty managed worktree unless force=true", async () => {
    const home = makeTempDir("marshai-home-dirty-");
    const repo = makeTempDir("marshai-repo-dirty-");
    initGitRepo(repo);
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const fakeSpawn: SpawnFn = () => {
      const child = new FakeChildProcess();
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.write('{"thread_id":"ses_wt_1"}\n');
        child.stdout.end();
        child.stderr.end();
        child.exitCode = 0;
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });
    const { legion } = engine.createLegion({ title: "WT Legion", cwd: repo });

    const added = await engine.addWorker({
      legionId: legion.legionId,
      name: "wt-worker",
      brief: "Edit in worktree",
      workspace: "share",
      waitMs: 5000,
    });
    await engine.flushBackgroundWatchers();
    const wtPath = added.tasks[0]?.worktreePath;
    expect(wtPath).toBeTruthy();

    // Dirty the managed worktree
    fs.writeFileSync(path.join(wtPath!, "untracked.txt"), "dirty\n", "utf8");

    await expect(
      engine.killMember({ legionId: legion.legionId, name: "wt-worker" })
    ).rejects.toThrow(/uncommitted changes/);

    const forced = await engine.killMember({
      legionId: legion.legionId,
      name: "wt-worker",
      force: true,
    });
    expect(forced.member.status).toBe("killed");
    expect(forced.worktreeCleaned).toBe(true);
    expect(forced.member.worktreePath).toBeNull();
    expect(fs.existsSync(wtPath!)).toBe(false);
  });

  it("hardens concurrent completions, cross-adapter handoff, primary channel routing, branch worktrees, event-driven wait & stall monitor", async () => {
    const home = makeTempDir("marshai-home-hardened-");
    const repo = makeTempDir("marshai-repo-hardened-");
    initGitRepo(repo);
    const configPath = path.join(home, "config.json");
    saveConfig(getDefaultConfig(), configPath);

    const capturedPrompts: string[] = [];
    const capturedEnvs: NodeJS.ProcessEnv[] = [];
    const pendingChildren: Array<{ child: FakeChildProcess; outPath: string; idx: number; isClaude: boolean }> = [];
    let callSeq = 0;

    const fakeSpawn: SpawnFn = (cmd, args, opts) => {
      callSeq += 1;
      const myIdx = callSeq;
      capturedEnvs.push({ ...(opts?.env ?? {}) });
      const child = new FakeChildProcess();
      const outIdx = args.indexOf("-o");
      const outPath = outIdx >= 0 ? args[outIdx + 1] ?? "" : "";
      const isClaude = String(cmd).includes("claude");
      let prompt = "";
      child.stdin.on("data", (d) => {
        prompt += d.toString("utf8");
      });
      child.stdin.on("end", () => {
        capturedPrompts.push(prompt);
        if (prompt.includes("HOLD_OPEN") && !prompt.includes("Cross-adapter handoff")) {
          pendingChildren.push({ child, outPath, idx: myIdx, isClaude });
          return;
        }
        if (isClaude) {
          child.stdout.write(
            JSON.stringify({
              session_id: `cl_ses_${myIdx}`,
              structured_output: {
                status: "completed",
                summary: `Claude handoff completed`,
                changed_files: ["src/a.ts"],
                commands_run: [],
                blockers: [],
                next_steps: [],
              },
            }) + "\n"
          );
        } else {
          child.stdout.write(`${JSON.stringify({ thread_id: `cx_ses_${myIdx}` })}\n`);
          if (outPath) {
            // Write a long non-structured raw output when requested to test full-output link preservation
            if (prompt.includes("LONG_RAW")) {
              fs.writeFileSync(outPath, "L".repeat(2200), "utf8");
            } else {
              fs.writeFileSync(
                outPath,
                JSON.stringify({
                  status: "completed",
                  summary: `Done worker #${myIdx}`,
                  changed_files: [`file_${myIdx}.ts`],
                  commands_run: [],
                  blockers: [],
                  next_steps: [],
                }),
                "utf8"
              );
            }
          }
        }
        child.stdout.end();
        child.stderr.end();
        child.exitCode = 0;
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const engine = new LegionEngine({ marshaiHome: home, configPath, runner });

    try {
      const { legion } = engine.createLegion({
        title: "Hardened Legion",
        goal: "Verify all 7 hardening invariants",
        cwd: repo,
      });

      // 1. Concurrent 4-worker batch with HOLD_OPEN + custom channel "audit"
      const batch = await engine.addWorker({
        legionId: legion.legionId,
        name: "auditor",
        brief: "HOLD_OPEN inspect module",
        tasks: ["m1", "m2", "m3", "m4"],
        channels: ["audit"],
        waitMs: 0,
      });
      expect(batch.added).toHaveLength(4);
      // Verify env vars MARSHAI_LEGION_ID & MARSHAI_MEMBER_NAME were injected
      expect(capturedEnvs[0]?.MARSHAI_LEGION_ID).toBe(legion.legionId);
      expect(capturedEnvs.map((e) => e.MARSHAI_MEMBER_NAME).sort()).toEqual([
        "auditor-1",
        "auditor-2",
        "auditor-3",
        "auditor-4",
      ]);

      // Wait for all 4 fake stdin streams to finish receiving prompts
      const waitUntil = Date.now() + 2000;
      while (pendingChildren.length < 4 && Date.now() < waitUntil) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(pendingChildren).toHaveLength(4);

      // Reject switchModel while working!
      await expect(
        engine.switchModel({
          legionId: legion.legionId,
          name: "auditor-1",
          executor: "claude",
        })
      ).rejects.toThrow(/actively working/i);

      // Complete all 4 workers simultaneously to stress-test per-legion lock (no lost updates!)
      for (const item of pendingChildren.splice(0)) {
        item.child.stdout.write(`${JSON.stringify({ thread_id: `cx_race_${item.idx}` })}\n`);
        if (item.outPath) {
          fs.writeFileSync(
            item.outPath,
            JSON.stringify({
              status: "completed",
              summary: `Race-safe finish #${item.idx}`,
              changed_files: [`src/mod-${item.idx}.ts`],
              commands_run: [],
              blockers: [],
              next_steps: [],
            }),
            "utf8"
          );
        }
        item.child.stdout.end();
        item.child.stderr.end();
        item.child.exitCode = 0;
        item.child.emit("close", 0);
      }
      await engine.flushBackgroundWatchers();

      const statusAfterRace = engine.getStatus(legion.legionId);
      for (const name of ["auditor-1", "auditor-2", "auditor-3", "auditor-4"]) {
        const m = statusAfterRace.members.find((x) => x.name === name);
        expect(m?.status).toBe("waiting");
        expect(m?.sessionId).toMatch(/^cx_race_/);
        expect(m?.lastTaskId).toBeTruthy();
      }
      // Completion messages routed to worker's primary channel ("audit"), not hardcoded "main"
      const auditMsgs = engine.readBoard({ legionId: legion.legionId, channel: "audit" }).messages;
      expect(auditMsgs.filter((m) => m.kind === "completion")).toHaveLength(4);

      // 2. Cross-adapter switchModel (codex -> claude) prepares handoff & wakes with full prior context
      const promptCountBeforeSwitch = capturedPrompts.length;
      const crossSwitched = await engine.switchModel({
        legionId: legion.legionId,
        name: "auditor-1",
        executor: "claude",
        model: "claude-sonnet",
        wake: true,
        reason: "Codex quota exhausted, handing off to Claude",
      });
      expect(crossSwitched.woken).toEqual(["auditor-1"]);
      await engine.flushBackgroundWatchers();
      const handoffPrompt = capturedPrompts[promptCountBeforeSwitch] ?? "";
      expect(handoffPrompt).toContain("Cross-adapter handoff context for @auditor-1");
      expect(handoffPrompt).toContain("HOLD_OPEN inspect module");
      expect(handoffPrompt).toContain("src/mod-");

      // 3. Long raw output preserves up to 1500 chars + Full output path (no 600-char loss)
      const rawWorker = await engine.addWorker({
        legionId: legion.legionId,
        name: "writer",
        brief: "LONG_RAW produce long report",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      const writerPost = engine
        .readBoard({ legionId: legion.legionId, author: "writer" })
        .messages.find((m) => m.kind === "completion");
      expect(writerPost?.text.length).toBeGreaterThan(1400);
      expect(writerPost?.text).toContain("Full output:");
      expect(rawWorker.added[0]?.name).toBe("writer");

      // 4. workspace="branch" creates a dedicated named branch distinct from detached "share"
      const branchWorker = await engine.addWorker({
        legionId: legion.legionId,
        name: "brancher",
        brief: "Work on named branch",
        workspace: "branch",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      const branchWt = branchWorker.added[0]?.worktreePath;
      const branchName = branchWorker.added[0]?.worktreeBranch;
      expect(branchWt).toBeTruthy();
      expect(branchName).toMatch(/^marshai\/brancher-/);
      const actualBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: branchWt!,
        encoding: "utf8",
      }).trim();
      expect(actualBranch).toBe(branchName);
      // Clean kill automatically removes the managed worktree directory
      const killedBranch = await engine.killMember({
        legionId: legion.legionId,
        name: "brancher",
      });
      expect(killedBranch.worktreeCleaned).toBe(true);
      expect(fs.existsSync(branchWt!)).toBe(false);

      // 5. Event-driven waitBoard with onProgress heartbeats + mentionsOnly filter
      const baseline = engine.readBoard({ legionId: legion.legionId }).latestSeq;
      const progressEvents: number[] = [];
      const waitPromise = engine.waitBoard({
        legionId: legion.legionId,
        sinceSeq: baseline,
        mentionsOnly: true,
        timeoutMs: 3000,
        pollIntervalMs: 100,
        progressIntervalMs: 60,
        onProgress: (ev) => progressEvents.push(ev.progress),
      });
      setTimeout(() => {
        void engine.postMessage({
          legionId: legion.legionId,
          author: "coordinator",
          text: "No mention noise",
          wake: false,
        });
      }, 40);
      setTimeout(() => {
        void engine.postMessage({
          legionId: legion.legionId,
          author: "coordinator",
          text: "@writer targeted ping",
          wake: false,
        });
      }, 140);
      const waited = await waitPromise;
      expect(waited.timedOut).toBe(false);
      expect(waited.messages).toHaveLength(1);
      expect(waited.messages[0]?.text).toContain("@writer targeted ping");
      expect(progressEvents.length).toBeGreaterThanOrEqual(1);

      // 6. Active background stall monitor posts deduplicated [stall] alert
      engine.startStallMonitor(legion.legionId, {
        intervalMs: 50,
        thresholds: {
          stuckWaitThresholdMs: 1,
          coordinatorIdleThresholdMs: 999_999_999,
          unansweredMentionThresholdMs: 999_999_999,
          workingSilentThresholdMs: 999_999_999,
        },
      });
      await new Promise((r) => setTimeout(r, 180));
      engine.finishLegion(legion.legionId, "Done");
      const stallMsgs = engine
        .readBoard({ legionId: legion.legionId, author: "monitor" })
        .messages.filter((m) => m.tags.includes("stall"));
      expect(stallMsgs.length).toBeGreaterThanOrEqual(1);
      // Verify deduplication: no duplicate stall alerts for the same stuck member
      const auditor1Alerts = stallMsgs.filter((m) => m.text.includes('"auditor-1"'));
      expect(auditor1Alerts).toHaveLength(1);
      // Monitor alerts must NOT trigger recursive no_coordinator_activity or unanswered_mention loops
      expect(stallMsgs.some((m) => m.text.includes("Coordinator has not responded"))).toBe(false);

      // 7. Regression guards: symlinked worktrees root rejection, invalid executor rejection, AbortSignal cleanup
      const symHome = makeTempDir("marshai-sym-wt-home-");
      const victimDir = makeTempDir("marshai-victim-");
      const victimChild = path.join(victimDir, "tsk_1");
      fs.mkdirSync(victimChild);
      fs.symlinkSync(victimDir, path.join(symHome, "worktrees"));
      expect(() => removeManagedWorktreeSafe(victimChild, repo, symHome)).toThrow(/symlink/i);
      expect(fs.existsSync(victimChild)).toBe(true);

      const { legion: l2 } = engine.createLegion({ title: "Switch Guard", cwd: repo });
      await engine.addWorker({
        legionId: l2.legionId,
        name: "claude-dev",
        executor: "claude",
        model: "claude-opus-4-6",
        effort: "max",
        brief: "Initial Claude task",
        waitMs: 5000,
      });
      await engine.flushBackgroundWatchers();
      await expect(
        engine.switchModel({ legionId: l2.legionId, name: "claude-dev", executor: "nonexistent" })
      ).rejects.toThrow(/Unknown executor/i);
      // Switching claude (effort="max") -> codex without specifying effort must adopt codex profile default (NOT leak effort="max")
      const switchedToCodex = await engine.switchModel({
        legionId: l2.legionId,
        name: "claude-dev",
        executor: "codex",
      });
      expect(switchedToCodex.member.effort).toBeUndefined();
      expect(switchedToCodex.member.model).toBeUndefined();

      // AbortSignal cancels waitBoard cleanly without hanging
      const ac = new AbortController();
      const abortWait = engine.waitBoard({
        legionId: l2.legionId,
        timeoutMs: 0,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 30);
      const aborted = await abortWait;
      expect(aborted.timedOut).toBe(true);

      // Concurrent async + sync locked legion ops in the same process must never self-deadlock
      const lockStart = Date.now();
      await Promise.all([
        engine.postMessage({
          legionId: l2.legionId,
          author: "coordinator",
          text: "lock concurrency check",
          wake: false,
        }),
        Promise.resolve().then(() => engine.setTitle(l2.legionId, "Switch Guard Verified")),
      ]);
      expect(Date.now() - lockStart).toBeLessThan(1500);
      expect(engine.getStatus(l2.legionId).legion.title).toBe("Switch Guard Verified");
    } finally {
      engine.dispose();
    }
  });
});
