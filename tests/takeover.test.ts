import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { getPromptPath, getTaskPaths, listTasks, loadTask, saveTask } from "../src/store.js";
import {
  classifyHumanIntervention, getCliWorkspaceTrustPolicy, getHumanTakeover, listHumanTakeovers,
  resumeHumanTakeover, startHumanTakeover,
} from "../src/takeover.js";
import type { StructuredTaskResult, TaskRecord } from "../src/types.js";
import {
  acquireTrustStoreLock, acquireWorktreeLease, inspectWorktreeLease, releaseHumanWorktreeLease,
  WorktreeLeaseConflictError,
} from "../src/worktree-lease.js";
import { previewWorktreeMerge, promoteWorktree } from "../src/worktree-promote.js";
import { cleanManagedWorktrees } from "../src/worktree.js";
import {
  cleanupRepoTemplate, createTempTracker, gitCmd, initRepo, isolatedRunnerEnv, setupWorktreeRunner,
} from "./runner-lifecycle-fixture.js";

const { makeTempDir, cleanupTempDirs } = createTempTracker();
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanupTempDirs();
});
afterAll(cleanupRepoTemplate);

function plainTask(home: string): TaskRecord {
  const taskId = "tsk_example";
  const { logPath, outputPath } = getTaskPaths(taskId, home);
  const now = new Date().toISOString();
  return {
    taskId, adapter: "codex", executor: "codex", kind: "run", cwd: home, logPath, outputPath,
    status: "failed", createdAt: now, updatedAt: now,
  };
}

function blocked(...blockers: string[]): StructuredTaskResult {
  return { status: "blocked", summary: "Waiting", blockers, next_steps: [], changed_files: [], commands_run: [] };
}

async function checkout() {
  const { home, runner, repo } = setupWorktreeRunner(makeTempDir);
  initRepo(repo);
  const task = await runner.run({ cwd: repo, worktree: true, prompt: "Continue the draft", waitMs: 5000 });
  expect(task.status).toBe("completed");
  const options = { taskId: task.taskId, marshaiHome: home };
  return { home, runner, repo, task, options, wt: task.worktreePath! };
}

const cli = (home: string, ...args: string[]) => spawnSync(
  process.execPath, ["--import", "tsx", "src/index.ts", "takeover", ...args, "--json"],
  { env: { ...isolatedRunnerEnv(home), MARSHAI_HOME: home }, encoding: "utf8", timeout: 15_000 }
);

describe("persistent worktree claims", () => {
  it.each(["agent", "promote", "clean"] as const)("rejects persistent %s claims on acquisition and disk", role => {
    const home = makeTempDir();
    const worktreePath = path.join(home, "worktrees", "task");
    fs.mkdirSync(worktreePath, { recursive: true });
    const input = { role, worktreePath, marshaiHome: home };
    expect(() => acquireWorktreeLease({ ...input, persistent: true })).toThrow(/human/);
    const lease = acquireWorktreeLease(input);
    expect(releaseHumanWorktreeLease(worktreePath, home, lease.token)).toBe(false);
    lease.assertHeld();
    const root = path.join(home, "leases");
    const file = path.join(root, fs.readdirSync(root)[0], lease.token + ".json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), persistent: true }));
    expect(() => inspectWorktreeLease(worktreePath, home)).toThrow(/Invalid worktree lease/);
    expect(() => releaseHumanWorktreeLease(worktreePath, home)).toThrow(/Invalid worktree lease/);
    expect(fs.existsSync(file)).toBe(true);
  });

  it("recovers a dead trust-store owner and refuses release of temporary human claims", () => {
    const home = fs.realpathSync.native(makeTempDir());
    const worktreePath = path.join(home, "worktrees", "task");
    fs.mkdirSync(worktreePath, { recursive: true });
    const owner = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      'import { acquireTrustStoreLock } from "./src/worktree-lease.ts"; acquireTrustStoreLock(process.argv[1]);', home]);
    expect(owner.status, owner.stderr.toString()).toBe(0);
    const lock = acquireTrustStoreLock(home);
    lock.assertHeld();
    lock.release();
    const temporary = acquireWorktreeLease({ marshaiHome: home, worktreePath, role: "human" });
    expect(releaseHumanWorktreeLease(worktreePath, home)).toBe(false);
    temporary.assertHeld();
    temporary.release();
  });

  it("keeps a CLI claim after exit, rejects every writer, and only releases the exact generation", async () => {
    const { home, runner, repo, task, options, wt } = await checkout();
    const start = cli(home, task.taskId, "--reason", "Review changes");
    expect(start.status, start.stderr || start.stdout).toBe(0);
    const record = JSON.parse(start.stdout);
    expect(record).toMatchObject({ status: "waiting_for_human", tier: "deep_takeover", reason: "Review changes" });
    expect(inspectWorktreeLease(wt, home)).toMatchObject({
      active: true, role: "human", persistent: true, token: record.leaseToken, acquiredAt: expect.any(String),
    });
    expect(JSON.parse(cli(home, "status", task.taskId).stdout)).toEqual(record);
    expect(JSON.parse(cli(home, "status").stdout)).toEqual([record]);
    const conflict = { name: "WorktreeLeaseConflictError", role: "human" };
    for (const role of ["agent", "promote", "clean", "human"] as const) {
      expect(() => acquireWorktreeLease({ role, worktreePath: wt, marshaiHome: home })).toThrow(WorktreeLeaseConflictError);
    }
    await expect(runner.run({ cwd: wt, prompt: "edit" })).rejects.toMatchObject(conflict);
    await expect(runner.resume({ taskId: task.taskId, prompt: "edit" })).rejects.toMatchObject(conflict);
    await expect(runner.steer({ taskId: task.taskId, instruction: "edit" })).rejects.toMatchObject(conflict);
    const location = { ...options, repoDir: repo };
    await expect(promoteWorktree({ ...location, mode: "merge", expectedPreviewHash: "any" })).rejects.toMatchObject(conflict);
    const clean = { marshaiHome: home, taskIds: [task.taskId], force: true };
    expect(() => cleanManagedWorktrees(clean)).toThrow(new WorktreeLeaseConflictError("human"));
    expect(cleanManagedWorktrees({ ...clean, dryRun: true })).toMatchObject({ skipped_count: 1, removed_count: 0 });
    expect(releaseHumanWorktreeLease(wt, home, "wrong")).toBe(false);
    expect(inspectWorktreeLease(wt, home).active).toBe(true);
    const finish = cli(home, "resume", task.taskId, "--no-continue");
    expect(finish.status, finish.stderr || finish.stdout).toBe(0);
    expect(JSON.parse(finish.stdout)).toMatchObject({ takeover: { status: "resumed" } });
    expect(listTasks(10, home)).toHaveLength(1);
    expect(inspectWorktreeLease(wt, home)).toEqual({ active: false });
    const next = acquireWorktreeLease({ worktreePath: wt, marshaiHome: home, role: "human", persistent: true });
    expect(releaseHumanWorktreeLease(wt, home, record.leaseToken)).toBe(false);
    next.assertHeld();
    expect(releaseHumanWorktreeLease(wt, home, next.token)).toBe(true);
    expect(await runner.resume({ taskId: task.taskId, prompt: "go", waitMs: 5000 })).toMatchObject({ status: "completed" });
    fs.writeFileSync(path.join(wt, "reviewed"), "ready");
    gitCmd(wt, "add", "reviewed");
    gitCmd(wt, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "reviewed");
    const preview = previewWorktreeMerge(location);
    expect(await promoteWorktree({
      ...location, mode: "merge", expectedPreviewHash: preview.preview_hash, confirm: true, strategy: "ff",
    })).toMatchObject({ promoted: true });
    expect(cleanManagedWorktrees(clean)).toMatchObject({ removed_count: 1 });
  }, 25_000);
});

describe("non-intrusive intervention detection", () => {
  it.each([
    ["codex", "codex login", false],
    ["claude", "claude auth login", false],
    ["antigravity", "agy", false],
    ["cursor", "cursor-agent login", true],
    ["opencode", "opencode auth login", false],
    ["custom", "marshai doctor", false],
  ] as const)("selects an explicit %s policy and auth action", (adapter, command, trusted) => {
    const home = makeTempDir();
    const policy = getCliWorkspaceTrustPolicy(adapter);
    expect(policy.nonInteractiveTrustSupported).toBe(trusted);
    if (adapter === "codex") expect(policy.skipGitRepoCheckIsNotTrust).toBe(true);
    if (adapter === "cursor") expect(policy.trustCommand).toContain("--trust --workspace");
    const task = { ...plainTask(home), adapter, error: "HTTP 401 Unauthorized" };
    expect(classifyHumanIntervention(task, { marshaiHome: home })).toMatchObject({
      waitingForHuman: true, status: "waiting_for_human", tier: "lightweight_auth_trust",
      reasonCode: "needs_auth", remediation: { command, message: expect.any(String) },
    });
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it.each([
    ["codex", "Not inside a trusted directory: untrusted directory"],
    ["claude", "Do you trust the files in this folder?"],
    ["claude", "Do you trust the authors of the files in this folder?"],
    ["codex", "Do you trust the contents of this directory?"],
    ["antigravity", "Trust the workspace to continue"],
    ["opencode", "Workspace trust required"],
    ["cursor", "Can you trust this folder?"],
  ] as const)("routes %s trust prompts ahead of blocked questions", (adapter, question) => {
    const home = makeTempDir();
    const task = { ...plainTask(home), adapter, result: blocked(question) };
    const result = classifyHumanIntervention(task, { marshaiHome: home });
    expect(result).toMatchObject({
      waitingForHuman: true, status: "waiting_for_human", tier: "lightweight_auth_trust",
      reasonCode: "workspace_trust", remediation: { command: getCliWorkspaceTrustPolicy(adapter).trustCommand },
    });
    expect(JSON.stringify(result)).not.toContain("--skip-git-repo-check");
    for (const direct of [blocked(question), { ...blocked(), summary: question }]) {
      expect(classifyHumanIntervention({
        ...task, status: "completed", result: direct,
      }, { marshaiHome: home })).toMatchObject({ tier: "lightweight_auth_trust", reasonCode: "workspace_trust" });
    }
  });

  it.each([
    "Error: Workspace trust required", "Error: Do you trust the files in this folder?",
    "Workspace Trust", "Workspace trust.", "Workspace trust is required",
    "Workspace trust is required to continue.", "Workspace trust required to proceed.",
    "Workspace trust required for this project.", "Workspace trust is required before editing.",
    "Workspace trust: required", "Workspace trust: untrusted directory", "Workspace trust: Do you trust this folder?",
  ])("recognizes direct workspace trust diagnostics in blocked completions: %s", prompt => {
    const home = makeTempDir();
    expect(classifyHumanIntervention({
      ...plainTask(home), status: "completed", result: blocked(prompt),
    }, { marshaiHome: home })).toMatchObject({ tier: "lightweight_auth_trust", reasonCode: "workspace_trust" });
  });

  it.each([
    "HTTP 401 Unauthorized", "Not logged in", "Auth required.", "Error: Unauthorized", "Code: 401",
    "Error: Authentication required", "Error: HTTP 401 Unauthorized", "Fatal: Not logged in",
    "Warning: Status code = 401", "401 Unauthorized", "Unauthorized", "Unauthorized.",
    "Unauthorized: missing credentials", "Not logged in. Please run /login.", "Not logged in: sign in first",
    "Fixture:\n```text\nWorkspace trust required\n```\nError: HTTP/1.1 401 Unauthorized",
  ])(
    "recognizes direct auth prompts in structured blocked completions: %s", prompt => {
      const home = makeTempDir();
      for (const result of [blocked(`Cannot proceed. ${prompt}`), { ...blocked(), summary: `Stopped.\n${prompt}` }]) {
        expect(classifyHumanIntervention({
          ...plainTask(home), status: "completed", result,
        }, { marshaiHome: home })).toMatchObject({ tier: "lightweight_auth_trust", reasonCode: "needs_auth" });
      }
    }
  );

  it.each([
    "Not logged in · Please run /login", "Error: unauthenticated request (401)",
    "Not logged in — sign in again", "Not logged in, please retry", "Not logged in; retry later",
    "Sign-in failed - Please run /login", "Unauthorized (401)", "401 Unauthenticated",
    "Invalid API key provided", "Login required for this account", "401 Unauthorized: access denied",
    "HTTP 401", "Code: 401", "(401)", "401",
    "401.", "401!", "401?", "Error: Invalid API key (401)", "Not logged in (401)",
    "HTTP 401 (Unauthorized)", "401 (Unauthenticated)", "Warning: Unauthorized request.",
    "HTTP 401 - Unauthorized", "Error: 401 Invalid API key", "Login required to continue.",
    "401 – Unauthenticated", "401—Not logged in", "(401) - Login required",
    "Authentication required.", "Error: Authentication required", "Sign-in required to continue.",
    "Auth required for this account.", "Sign in required before continuing.",
    "- ~~~text\n  Workspace trust required\n  ~~~\nError: Not logged in",
  ])("recognizes adapter auth diagnostics in both completion formats: %s", diagnostic => {
    const home = makeTempDir();
    for (const fields of [{ rawLastMessage: diagnostic }, { result: blocked(diagnostic) }]) {
      expect(classifyHumanIntervention({
        ...plainTask(home), status: "completed", ...fields,
      }, { marshaiHome: home })).toMatchObject({ tier: "lightweight_auth_trust", reasonCode: "needs_auth" });
    }
  });

  it.each([
    "401.5 ms elapsed. All tests passed.", "401 files checked.", "HTTP 401.5 ms elapsed.",
    "401:1 compression ratio.", "Code: 401:1 compression ratio.", "401: compression measurements.",
    "Warning: Unauthorized request tests differ.", "Error: Unauthenticated request tests differ.",
    "Error: Workspace trust required tests differ.", "Workspace trust is required tests differ.",
    "Error: Authentication required message differs from the expected text.",
    "Sign-in required tests differ.", "HTTP 401 - Unauthorized responses differ.",
    "Not inside a trusted directory and --skip-git-repo-check was not specified.",
    "Invalid API key tests differ.", "401 Unauthorized responses differ.", "Login required tests differ.",
  ])("ignores measurements and auth references in completed prose: %s", prose => {
    const home = makeTempDir();
    const task = { ...plainTask(home), status: "completed" as const };
    const options = { marshaiHome: home };
    expect(classifyHumanIntervention({ ...task, rawLastMessage: prose }, options)).toEqual({ waitingForHuman: false });
    expect(classifyHumanIntervention({
      ...task, result: blocked(`${prose} Which behavior should we keep?`),
    }, options)).toMatchObject({ tier: "inline_reply", reasonCode: "blocked" });
  });

  it.each([
    ["list item", "- ~~~text\n  Workspace trust required\n  ~~~"],
    ["quoted list", "> 1. ```text\n  Not logged in\n>    ```"],
    ["numbered list", "2) ~~~\n  Error: Authentication required\n  ~~~"],
    ["four backticks", "````text\n```\nWorkspace trust required\n````"],
    ["tildes", "~~~\n```\nNot logged in\n~~~~"],
    ["unclosed fence", "~~~~text\n~~~\nHTTP 401 Unauthorized"],
    ["long fence", "```text\n" + "x".repeat(9000) + "\nWorkspace trust required\n```"],
  ])("removes fenced examples before bounding each completed field (%s)", (_, fixture) => {
    const home = makeTempDir();
    const task = { ...plainTask(home), status: "completed" as const };
    const options = { marshaiHome: home };
    expect(classifyHumanIntervention({ ...task, rawLastMessage: fixture }, options)).toEqual({ waitingForHuman: false });
    for (const fields of [{ error: fixture }, { result: blocked(fixture) }, { result: { ...blocked(), summary: fixture } }]) {
      expect(classifyHumanIntervention({ ...task, result: blocked(), ...fields }, options))
        .toMatchObject({ tier: "inline_reply", reasonCode: "blocked" });
    }
  });

  it("recognizes the explicit untrusted-directory diagnostic in both completion formats", () => {
    const home = makeTempDir();
    const diagnostic = "Error: Not inside a trusted directory: untrusted directory";
    for (const fields of [{ rawLastMessage: diagnostic }, { result: blocked(diagnostic) }]) {
      expect(classifyHumanIntervention({
        ...plainTask(home), status: "completed", ...fields,
      }, { marshaiHome: home })).toMatchObject({ tier: "lightweight_auth_trust", reasonCode: "workspace_trust" });
    }
  });

  it("keeps direct prompts outside closed fences and in separate fields after an unclosed fence", () => {
    const home = makeTempDir();
    const result = { ...blocked("~~~~\nWorkspace trust required"), summary: "````\nExample\n`````\nNot logged in" };
    expect(classifyHumanIntervention({
      ...plainTask(home), status: "completed", result,
    }, { marshaiHome: home })).toMatchObject({ reasonCode: "needs_auth" });
  });

  it.each([
    ["Workspace trust required", "workspace_trust"],
    ["Not logged in", "needs_auth"],
    ["HTTP 401 Unauthorized", "needs_auth"],
  ])("ignores logged prompts only after a structured blocked completion: %s", (log, reasonCode) => {
    const home = makeTempDir();
    const result = {
      ...blocked("tests/takeover.test.ts explicitly expects waitingForHuman: false. Should I change the test?"),
      summary: "Stopped because an existing test rejects the behavior requested by #84.",
    };
    const task = { ...plainTask(home), status: "completed" as const, result };
    const options = { marshaiHome: home };
    saveTask(task, home);
    fs.writeFileSync(task.logPath, `Test output:\n${log}\n`);
    expect(classifyHumanIntervention(task, options)).toMatchObject({
      waitingForHuman: true, tier: "inline_reply", reasonCode: "blocked",
    });
    expect(classifyHumanIntervention({ ...task, status: "failed" }, options)).toMatchObject({ reasonCode });
    expect(classifyHumanIntervention({
      ...task, result: { ...result, status: "failed" },
    }, options)).toMatchObject({ reasonCode });
  });

  it.each([
    { summary: "Stopped because tests/takeover.test.ts rejects the workspace trust change." },
    { blockers: ["Blocked on reviewing the unauthorized login error test."] },
    { summary: "Code review is blocked on the unauthorized login test." },
    { blockers: ["Error handling for unauthorized login needs a decision."] },
    { summary: "Workspace trust: should we change the test?" },
    { blockers: ["Unauthorized login tests differ. Which behavior should we keep?"] },
    { summary: "Unauthenticated login tests differ." },
    { blockers: ["Not logged in messages differ. Which should we use?"] },
    { summary: "Review this fixture:\n```text\nWorkspace trust required\n```\nShould we update it?" },
    { blockers: ["Fixture:\n```\nError: HTTP 401 Unauthorized\n```"] },
    { next_steps: ["Review the test. Workspace trust required."] },
  ])("keeps structured blocked decisions inline despite diagnostic references in %j", fields => {
    const home = makeTempDir();
    const result = { ...blocked("Which behavior should we keep?"), ...fields };
    expect(classifyHumanIntervention({
      ...plainTask(home), status: "completed", result, rawLastMessage: JSON.stringify(result),
    }, { marshaiHome: home })).toMatchObject({ waitingForHuman: true, tier: "inline_reply", reasonCode: "blocked" });
  });

  it.each([
    "Implemented workspace trust diagnostics and updated the tests.",
    "Fixed the unauthorized error in the login flow.",
    "Added coverage for the 'User input required' fallback.",
    "Workspace trust checks now pass.",
    "Test fixture:\n```text\nWorkspace trust required\nNot logged in\n```",
  ])("does not treat a successful summary as an outstanding prompt: %s", rawLastMessage => {
    const home = makeTempDir();
    const task = { ...plainTask(home), status: "completed" as const, rawLastMessage };
    expect(classifyHumanIntervention(task, { marshaiHome: home })).toEqual({ waitingForHuman: false });
  });

  it.each([
    ["Do you trust the contents of this directory?", "workspace_trust"],
    ["Can you trust this folder?", "workspace_trust"],
    ["Workspace Trust", "workspace_trust"],
    ["This workspace is not trusted.", "workspace_trust"],
    ["HTTP 401 Unauthorized", "needs_auth"],
    ["Auth required.", "needs_auth"],
    ["Confirmation needed.", "confirmation_required"],
    ["User input required.", "confirmation_required"],
    ["Human input needed.", "confirmation_required"],
    ["Implemented workspace trust diagnostics.\nPlease confirm the destination.", "confirmation_required"],
    ["Fixed the unauthorized error. Shall I proceed?", "confirmation_required"],
    ["Fixture:\n```\nWorkspace trust required\n```\nFatal: Not logged in", "needs_auth"],
  ])("recognizes an outstanding prompt in a successful free-form response: %s", (rawLastMessage, reasonCode) => {
    const home = makeTempDir();
    const task = { ...plainTask(home), status: "completed" as const, rawLastMessage };
    expect(classifyHumanIntervention(task, { marshaiHome: home })).toMatchObject({ reasonCode });
  });

  it("uses bounded, contained tails and ignores stale diagnostics after clean completion", () => {
    const home = makeTempDir();
    const task = plainTask(home);
    const options = { marshaiHome: home };
    saveTask(task, home);
    fs.writeFileSync(task.logPath, "needs_auth\n" + "x".repeat(100_000));
    expect(classifyHumanIntervention(task, options)).toEqual({ waitingForHuman: false });
    fs.appendFileSync(task.logPath, "\n\x1b[31mNot logged in\x1b[0m\n");
    expect(classifyHumanIntervention(task, options)).toMatchObject({ reasonCode: "needs_auth" });
    expect(classifyHumanIntervention({
      ...task, status: "completed", result: { ...blocked(), status: "completed" },
    }, options)).toEqual({ waitingForHuman: false });
    const outside = path.join(makeTempDir(), "log");
    fs.renameSync(task.logPath, outside);
    fs.symlinkSync(outside, task.logPath);
    expect(classifyHumanIntervention({ ...task, logPath: outside }, options)).toEqual({ waitingForHuman: false });
    expect(classifyHumanIntervention({ ...task, rawLastMessage: "needs_auth" }, options)).toMatchObject({ reasonCode: "needs_auth" });
    expect(classifyHumanIntervention({ ...task, rawLastMessage: "needs_auth " + "x".repeat(100_000) }, options))
      .toEqual({ waitingForHuman: false });
  });

  it("keeps structured questions and in-place confirmations inline without creating state", () => {
    const home = makeTempDir();
    const task = plainTask(home);
    for (const input of [
      { ...task, status: "completed" as const, result: blocked("Which branch should I use?") },
      { ...task, rawLastMessage: "Please confirm the destination." },
      { ...task, rawLastMessage: "Would you like me to proceed?" },
    ]) {
      expect(classifyHumanIntervention(input, { marshaiHome: home })).toMatchObject({
        tier: "inline_reply", waitingForHuman: true,
      });
    }
    expect(classifyHumanIntervention({ ...task, status: "completed" }, { marshaiHome: home }))
      .toEqual({ waitingForHuman: false });
    expect(classifyHumanIntervention({
      ...task, error: "Not inside a trusted directory and --skip-git-repo-check was not specified.",
    }, { marshaiHome: home })).toEqual({ waitingForHuman: false });
    expect(fs.readdirSync(home)).toEqual([]);
  });
});

describe("handoff lifecycle", () => {
  it("recovers a retry between lease and record writes in either direction", async () => {
    const { home, task, options, wt } = await checkout();
    const held = acquireWorktreeLease({
      worktreePath: wt, marshaiHome: home, role: "human", persistent: true, takeoverTaskId: task.taskId,
    });
    const record = await startHumanTakeover(options);
    expect(record.leaseToken).toBe(held.token);
    held.assertHeld();
    const file = path.join(home, "takeovers", task.taskId + ".json");
    fs.writeFileSync(file, JSON.stringify({ ...record, status: "resumed", remediation: { message: "Completed." } }));
    const pending = getHumanTakeover(task.taskId, home);
    expect(pending).toMatchObject({
      status: "waiting_for_human", leaseToken: held.token,
      remediation: { command: `marshai takeover resume ${task.taskId}`, message: expect.stringContaining("still reserved") },
    });
    expect(listHumanTakeovers(home)).toEqual([pending]);
    await resumeHumanTakeover(options);
    expect(inspectWorktreeLease(wt, home).active).toBe(false);
    expect(getHumanTakeover(task.taskId, home)?.status).toBe("resumed");
    expect(cleanManagedWorktrees({ marshaiHome: home, taskIds: [task.taskId], force: true }).removed_count).toBe(1);
    expect(listHumanTakeovers(home)).toEqual([]);
  });

  it("escalates an inline reply only on explicit takeover and never downgrades a live claim", async () => {
    const { home, options, wt } = await checkout();
    await startHumanTakeover({ ...options, tier: "inline_reply" });
    expect(inspectWorktreeLease(wt, home).active).toBe(false);
    const takeover = await startHumanTakeover(options);
    expect(takeover.tier).toBe("deep_takeover");
    await expect(startHumanTakeover({ ...options, tier: "inline_reply" })).rejects.toThrow(/resume/i);
    expect(inspectWorktreeLease(wt, home)).toMatchObject({ persistent: true, token: takeover.leaseToken });
  });

  it("checks a non-agent lease before attempting cancellation", async () => {
    const { home, task, runner, options, wt } = await checkout();
    saveTask({ ...task, status: "running" }, home);
    const cancel = vi.spyOn(runner, "cancel");
    for (const role of ["promote", "clean", "human"] as const) {
      const lease = acquireWorktreeLease({ worktreePath: wt, marshaiHome: home, role });
      await expect(startHumanTakeover({ ...options, runner })).rejects.toMatchObject({
        name: "WorktreeLeaseConflictError", role,
      });
      expect(cancel).not.toHaveBeenCalled();
      lease.assertHeld();
      lease.release();
    }
  });

  it("bounds Git status and leaves shared checkouts unlocked", async () => {
    const home = makeTempDir();
    const repo = makeTempDir("shared repo #");
    initRepo(repo);
    const task = { ...plainTask(home), cwd: repo };
    saveTask(task, home);
    const options = { taskId: task.taskId, marshaiHome: home };
    const record = await startHumanTakeover(options);
    expect(record.leaseToken).toBeUndefined();
    expect(record.remediation.message).toContain("no exclusive lease");
    expect(classifyHumanIntervention(task, { ...options, editorScheme: "cursor" })).toMatchObject({
      editorUrl: expect.stringContaining("shared%20repo%20%23"),
    });
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(repo, `${i}-${"x".repeat(100)}`), "draft");
    const result = await resumeHumanTakeover(options);
    expect(result.gitStatus).toContain("[Git status truncated]");
    expect(Buffer.byteLength(result.gitStatus)).toBeLessThan(8300);
    expect(fs.existsSync(path.join(home, "leases"))).toBe(false);
  });

  it("persists a private record, preserves edits and index.lock, and resumes the captured session", async () => {
    const { home, runner, task, options, wt } = await checkout();
    const record = await startHumanTakeover({ ...options, reason: "Fix the config" });
    expect(record).toEqual(getHumanTakeover(task.taskId, home));
    expect(listHumanTakeovers(home)).toEqual([record]);
    expect(await startHumanTakeover(options)).toEqual(record);
    const file = path.join(home, "takeovers", task.taskId + ".json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(classifyHumanIntervention(task, { marshaiHome: home, editorScheme: "vscode" })).toMatchObject({
      waitingForHuman: true, tier: "deep_takeover", editorUrl: expect.stringMatching(/^vscode:\/\/file\//),
    });
    expect(classifyHumanIntervention(task, { marshaiHome: home, editorScheme: "javascript" }))
      .not.toHaveProperty("editorUrl");
    const edit = path.join(wt, "handwritten");
    fs.writeFileSync(edit, "keep this");
    await expect(runner.run({ cwd: wt, prompt: "edit" })).rejects.toThrow(WorktreeLeaseConflictError);
    const lock = path.join(gitCmd(wt, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lock, "owned by Git", { flag: "wx" });
    const outcome = await resumeHumanTakeover({ ...options, runner, waitMs: 5000 });
    expect(outcome).toMatchObject({
      git_index_lock_detected: true, warning: expect.stringContaining(lock), gitStatus: expect.stringContaining("handwritten"),
      takeover: { status: "resumed" },
      task: { kind: "resume", status: "completed", sessionId: task.sessionId, worktreePath: wt, parentTaskId: task.taskId },
    });
    const prompt = fs.readFileSync(getPromptPath(outcome.task!.taskId, home), "utf8");
    expect(prompt).toContain("Human edits completed; inspect git status and continue.");
    expect(prompt).toContain("handwritten");
    expect(prompt).toContain(outcome.warning);
    expect(fs.readFileSync(lock, "utf8")).toBe("owned by Git");
    expect(fs.readFileSync(edit, "utf8")).toBe("keep this");
    expect(inspectWorktreeLease(wt, home)).toEqual({ active: false });
    expect(listHumanTakeovers(home)).toEqual([]);
    expect(getHumanTakeover(task.taskId, home)?.status).toBe("resumed");
    await expect(resumeHumanTakeover(options)).rejects.toThrow(/no active takeover/i);
  }, 15_000);

  it("keeps terminal sessionless continuations bound to the same checkout and original parent", async () => {
    const { home, runner, task, options, wt } = await checkout();
    saveTask({ ...task, sessionId: undefined, status: "failed" }, home);
    const fallback = { steerFromTaskId: task.taskId, prompt: "go", cwd: wt, executor: task.executor };
    await expect(runner.run(fallback)).rejects.toThrow(/interrupted task/);
    await startHumanTakeover(options);
    const outcome = await resumeHumanTakeover({ ...options, runner, instruction: "Read my patch.", waitMs: 5000 });
    expect(outcome.task).toMatchObject({
      kind: "run", parentTaskId: task.taskId, worktreePath: wt, status: "completed",
      gitSnapshot: { base_commit: task.gitSnapshot!.base_commit },
    });
    expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([task.taskId]);
    expect(fs.readFileSync(getPromptPath(outcome.task!.taskId, home), "utf8")).toContain("Read my patch.");
  }, 15_000);

  it.each(["inline_reply", "lightweight_auth_trust"] as const)("records %s without claiming the checkout", async tier => {
    const { home, task, options, wt } = await checkout();
    saveTask({ ...task, result: blocked(tier === "inline_reply" ? "Which file?" : "login required") }, home);
    const record = await startHumanTakeover({ ...options, tier });
    expect(record.tier).toBe(tier);
    expect(record.leaseToken).toBeUndefined();
    expect(inspectWorktreeLease(wt, home)).toEqual({ active: false });
    expect((await resumeHumanTakeover(options)).takeover.status).toBe("resumed");
  });

  it("never releases a replaced generation or an agent claim via stale takeover metadata", async () => {
    const { home, task, options, wt } = await checkout();
    const record = await startHumanTakeover(options);
    expect(releaseHumanWorktreeLease(wt, home, record.leaseToken)).toBe(true);
    for (const role of ["agent", "human"] as const) {
      const lease = acquireWorktreeLease({ worktreePath: wt, marshaiHome: home, role, persistent: role === "human" });
      expect(getHumanTakeover(task.taskId, home)).toBeNull();
      expect(listHumanTakeovers(home)).toEqual([]);
      expect(classifyHumanIntervention(task, { marshaiHome: home, editorScheme: "cursor" }))
        .toEqual({ waitingForHuman: false });
      await expect(resumeHumanTakeover(options)).rejects.toThrow(/no active takeover/i);
      await expect(startHumanTakeover(options)).rejects.toThrow(WorktreeLeaseConflictError);
      lease.assertHeld();
      lease.release();
    }
    const file = path.join(home, "takeovers", task.taskId + ".json");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(record);
    const next = await startHumanTakeover(options);
    expect(next.leaseToken).not.toBe(record.leaseToken);
    expect(inspectWorktreeLease(wt, home).token).toBe(next.leaseToken);
  });

  it("rolls back a failed start and keeps the lease on invalid input or a failed resume write", async () => {
    const { home, task, options, wt } = await checkout();
    const root = path.join(home, "takeovers");
    const rename = fs.renameSync;
    const fail = () => vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.dirname(String(to)) === fs.realpathSync.native(root)) throw new Error("disk full");
      rename(from, to);
    });
    fs.mkdirSync(root);
    const first = fail();
    await expect(startHumanTakeover(options)).rejects.toThrow("disk full");
    expect(inspectWorktreeLease(wt, home)).toEqual({ active: false });
    expect(fs.readdirSync(root)).toEqual([]);
    first.mockRestore();
    const record = await startHumanTakeover(options);
    await expect(resumeHumanTakeover({ ...options, waitMs: -1 })).rejects.toThrow(/waitMs/);
    await expect(resumeHumanTakeover({ ...options, instruction: "  " })).rejects.toThrow(/instruction/);
    fail();
    await expect(resumeHumanTakeover(options)).rejects.toThrow("disk full");
    expect(getHumanTakeover(task.taskId, home)).toEqual(record);
    expect(inspectWorktreeLease(wt, home)).toMatchObject({ active: true, token: record.leaseToken });
    expect(fs.readdirSync(root)).toEqual([task.taskId + ".json"]);
  });

  it.runIf(process.platform !== "win32")("cancels a live supervisor and continues via CLI in the edited checkout", async () => {
    const home = makeTempDir();
    const repo = makeTempDir();
    initRepo(repo);
    const script = `
      const fs = require("node:fs");
      const prompt = fs.readFileSync(0, "utf8");
      if (!fs.existsSync("human.txt")) {
        process.on("SIGTERM", () => { fs.writeFileSync("stopped", "clean"); process.exit(0); });
        fs.writeFileSync("draft", "partial");
        setTimeout(() => process.exit(2), 30000);
      } else {
        fs.writeFileSync("received", prompt);
        process.stdout.write("private raw output");
      }
    `;
    saveConfig({
      ...getDefaultConfig(), defaultExecutor: "custom",
      executors: { custom: { adapter: "custom", enabled: true, command: process.execPath, runArgs: ["-e", script] } },
    }, path.join(home, "config.json"));
    const runner = new TaskRunner({ marshaiHome: home, supervision: "dispatch" });
    const task = await runner.run({ cwd: repo, prompt: "Finish the draft", worktree: true, waitMs: 0 });
    const wt = task.worktreePath!;
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(wt, "draft"))).toBe(true), { timeout: 5000 });
      const start = cli(home, task.taskId);
      expect(start.status, start.stderr || start.stdout).toBe(0);
      expect(loadTask(task.taskId, home)?.status).toBe("cancelled");
      expect(fs.readFileSync(path.join(wt, "stopped"), "utf8")).toBe("clean");
      expect(inspectWorktreeLease(wt, home)).toMatchObject({ active: true, role: "human", persistent: true });
      fs.writeFileSync(path.join(wt, "human.txt"), "edit");
      const invalid = cli(home, "resume", task.taskId, "--wait-ms=oops");
      expect(invalid.status).toBe(1);
      expect(JSON.parse(invalid.stdout).error).toContain("--wait-ms");
      expect(inspectWorktreeLease(wt, home).active).toBe(true);
      const result = cli(home, "resume", task.taskId, "Verify my edits", "--wait-ms", "5000");
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        takeover: { status: "resumed" }, gitStatus: expect.stringContaining("human.txt"),
        task: { kind: "run", status: "completed", parent_task_id: task.taskId, worktree_path: wt },
      });
      expect(result.stdout).not.toContain("private raw output");
      expect(fs.readFileSync(path.join(wt, "received"), "utf8")).toContain("Verify my edits");
      expect(fs.readFileSync(path.join(wt, "draft"), "utf8")).toBe("partial");
      expect(fs.readdirSync(path.join(home, "worktrees"))).toEqual([task.taskId]);
    } finally {
      if (loadTask(task.taskId, home)?.status === "running") await runner.cancel(task.taskId);
    }
  }, 30_000);
});

describe("takeover storage containment", () => {
  it.each(["../victim", ".", "..", "x/y", "x\\y", "x\0y"])("rejects invalid task ID %j on every path", async taskId => {
    const marshaiHome = makeTempDir();
    expect(() => getHumanTakeover(taskId, marshaiHome)).toThrow(/Invalid task_id/);
    await expect(startHumanTakeover({ taskId, marshaiHome })).rejects.toThrow(/Invalid task_id/);
    await expect(resumeHumanTakeover({ taskId, marshaiHome })).rejects.toThrow(/Invalid task_id/);
    expect(fs.readdirSync(marshaiHome)).toEqual([]);
  });

  it.each(["home", "root", "file", "hardlink"] as const)("refuses a redirected %s on read, write, list and resume", async part => {
    const home = makeTempDir();
    const task = plainTask(home);
    saveTask(task, home);
    const root = path.join(home, "takeovers");
    fs.mkdirSync(root);
    const file = path.join(root, task.taskId + ".json");
    const other = makeTempDir();
    const outside = path.join(other, "victim");
    fs.writeFileSync(outside, "unchanged");
    let marshaiHome = home;
    if (part === "home") {
      marshaiHome = path.join(other, "redirect");
      fs.symlinkSync(home, marshaiHome, "dir");
    } else if (part === "root") {
      fs.rmdirSync(root);
      fs.symlinkSync(other, root, "dir");
    } else if (part === "file") fs.symlinkSync(outside, file);
    else fs.linkSync(outside, file);
    const options = { taskId: task.taskId, marshaiHome };
    expect(() => getHumanTakeover(task.taskId, marshaiHome)).toThrow(/unsafe|symlink/i);
    expect(() => listHumanTakeovers(marshaiHome)).toThrow(/unsafe|symlink/i);
    await expect(startHumanTakeover(options)).rejects.toThrow(/unsafe|symlink/i);
    await expect(resumeHumanTakeover(options)).rejects.toThrow(/unsafe|symlink/i);
    expect(fs.readFileSync(outside, "utf8")).toBe("unchanged");
    expect(fs.readdirSync(other).sort()).toEqual(part === "home" ? ["redirect", "victim"] : ["victim"]);
  });

  it("refuses unverified worktrees and tampered checkout metadata before release", async () => {
    const { home, task, options, wt } = await checkout();
    saveTask({ ...task, worktreePathVerified: false }, home);
    await expect(startHumanTakeover(options)).rejects.toThrow(/verified worktree/);
    saveTask({ ...task, worktreePath: makeTempDir() }, home);
    await expect(startHumanTakeover(options)).rejects.toThrow(/invalid worktree/);
    saveTask(task, home);
    const record = await startHumanTakeover(options);
    const file = path.join(home, "takeovers", task.taskId + ".json");
    fs.writeFileSync(file, JSON.stringify({ ...record, worktreePath: makeTempDir() }));
    await expect(resumeHumanTakeover(options)).rejects.toThrow(/checkout changed/);
    expect(inspectWorktreeLease(wt, home)).toMatchObject({ active: true, token: record.leaseToken });
    fs.writeFileSync(file, JSON.stringify({ ...record, taskId: "another" }));
    expect(() => getHumanTakeover(task.taskId, home)).toThrow(/mismatched/i);
  });
});
