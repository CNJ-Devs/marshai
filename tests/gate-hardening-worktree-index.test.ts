import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureGateBaseline,
  evaluateMonotonicRatchet,
  evaluateReviewGate,
  type PolicyResolutionOptions,
} from "../src/gate.js";
import type { TaskRecord } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-gate-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isolatedPolicyOptions(): PolicyResolutionOptions {
  return {
    marshaiHome: makeTempDir("marshai-iso-home-"),
    env: {},
  };
}

function git(repoDir: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initGitRepo(files: Record<string, string>): string {
  const repo = makeTempDir();
  git(repo, "init");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "initial"
  );
  return repo;
}

function makeTaskRecord(
  repo: string,
  overrides: Partial<TaskRecord> = {}
): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: "tsk_gate_hardening_test",
    kind: "run",
    executor: "codex",
    adapter: "codex",
    cwd: repo,
    status: "completed",
    createdAt: now,
    updatedAt: now,
    logPath: path.join(repo, "output.log"),
    outputPath: path.join(repo, "last-message.txt"),
    result: {
      status: "completed",
      summary: "Done",
      changed_files: [],
      commands_run: [],
      blockers: [],
      next_steps: [],
    },
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("gate & ratchet multi-pass hardening (worktree & index)", () => {
  it("enforces sixth-pass hardening for committed+reverted edits, unresolved worktrees, non-git init, caller-repo user policies, complete bundle schema, and special files", () => {
    const iso = isolatedPolicyOptions();

    // 1a. Committed edit to compose.yml later unstaged-reverted still triggers protected_paths
    const revertedComposeRepo = initGitRepo({
      "compose.yml": "services:\n  app:\n    image: node:20\n",
    });
    const composeBaseline = captureGateBaseline(revertedComposeRepo, iso);
    fs.writeFileSync(
      path.join(revertedComposeRepo, "compose.yml"),
      "services:\n  app:\n    image: node:22\n"
    );
    git(revertedComposeRepo, "add", "compose.yml");
    git(
      revertedComposeRepo,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "edit compose"
    );
    fs.writeFileSync(
      path.join(revertedComposeRepo, "compose.yml"),
      "services:\n  app:\n    image: node:20\n"
    );
    const composeRes = evaluateReviewGate({
      record: makeTaskRecord(revertedComposeRepo),
      policyOptions: {
        ...iso,
        ...composeBaseline,
      },
    });
    expect(composeRes.reviewGate.required).toBe(true);
    expect(
      composeRes.reviewGate.reasons.some((r) =>
        r.startsWith("protected_paths:") && r.includes("compose.yml")
      )
    ).toBe(true);

    // 1b. Committed .marshai-gate.json { enabled: false } later restored in working tree still triggers gateWeakening
    const revertedPolicyRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({ version: 1, enabled: true }),
    });
    const revPolBaseline = captureGateBaseline(revertedPolicyRepo, iso);
    fs.writeFileSync(
      path.join(revertedPolicyRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    git(revertedPolicyRepo, "add", ".marshai-gate.json");
    git(
      revertedPolicyRepo,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "commit disabled gate"
    );
    fs.writeFileSync(
      path.join(revertedPolicyRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, enabled: true })
    );
    const revPolRes = evaluateReviewGate({
      record: makeTaskRecord(revertedPolicyRepo),
      policyOptions: {
        ...iso,
        ...revPolBaseline,
      },
    });
    expect(revPolRes.gateWeakening.detected).toBe(true);
    expect(revPolRes.reviewGate.human_approval_required).toBe(true);

    // 2. worktree: true without resolved worktreePath fails closed even under MARSHAI_GATE_POLICY=off
    const cleanCallerRepo = initGitRepo({ "src/ok.ts": "export const ok = 1;\n" });
    const unresolvedWtRes = evaluateReviewGate({
      record: makeTaskRecord(cleanCallerRepo, {
        worktree: true,
        worktreePath: null,
      }),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: "off" },
      },
    });
    expect(unresolvedWtRes.reviewGate.required).toBe(true);
    expect(unresolvedWtRes.reviewGate.reasons[0]).toContain(
      "worktree_unavailable:"
    );

    // 3. Task starting in a non-Git dir that initializes git and commits still triggers new_files
    const nonGitDir = makeTempDir("marshai-nongit-");
    const nonGitBaseline = captureGateBaseline(nonGitDir, iso);
    expect(nonGitBaseline.baselineInGitRepo).toBe(false);
    git(nonGitDir, "init");
    fs.mkdirSync(path.join(nonGitDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(nonGitDir, "src/init.ts"),
      "export const init = true;\n"
    );
    git(nonGitDir, "add", "src/init.ts");
    git(
      nonGitDir,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "initial commit"
    );
    const nonGitRes = evaluateReviewGate({
      record: makeTaskRecord(nonGitDir),
      policyOptions: {
        ...iso,
        ...nonGitBaseline,
      },
    });
    expect(nonGitRes.reviewGate.required).toBe(true);
    expect(
      nonGitRes.reviewGate.reasons.some(
        (r) => r.startsWith("new_files:") && r.includes("src/init.ts")
      )
    ).toBe(true);

    // 4. Isolated worktree with absolute MARSHAI_GATE_POLICY pointing to caller repo catches pre-existing relaxation
    const callerPolicyRel = ".marshai/caller-policy.json";
    const callerCheckout = initGitRepo({
      [callerPolicyRel]: JSON.stringify({ version: 1, enabled: true }),
    });
    const callerPolicyAbs = path.join(callerCheckout, callerPolicyRel);
    fs.writeFileSync(
      callerPolicyAbs,
      JSON.stringify({ version: 1, enabled: false })
    );
    const isolatedBaseline = captureGateBaseline(
      callerCheckout,
      {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: callerPolicyAbs },
      },
      { isolatedWorktree: true }
    );
    const isolatedWtDir = path.join(makeTempDir("marshai-iso-wt-"), "wt");
    git(callerCheckout, "worktree", "add", "-b", "wt-caller-relaxed", isolatedWtDir);
    expect(isolatedBaseline.baselineCommittedUserPolicy?.config.enabled).toBe(true);
    const callerRelaxedRes = evaluateReviewGate({
      record: makeTaskRecord(callerCheckout, {
        worktree: true,
        worktreePath: isolatedWtDir,
      }),
      repoDir: isolatedWtDir,
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: callerPolicyAbs },
        ...isolatedBaseline,
      },
    });
    expect(callerRelaxedRes.gateWeakening.detected).toBe(true);
    expect(callerRelaxedRes.reviewGate.human_approval_required).toBe(true);

    // 5. Incomplete bundled policy ({ version: 1 }) fails closed with policy_load_error
    const incompleteBundlePath = path.join(
      makeTempDir("marshai-bad-bundle-"),
      "default-gate.json"
    );
    fs.writeFileSync(incompleteBundlePath, JSON.stringify({ version: 1 }));
    const incompleteBundleRes = evaluateReviewGate({
      record: makeTaskRecord(cleanCallerRepo),
      policyOptions: {
        ...iso,
        bundledPolicyPath: incompleteBundlePath,
      },
    });
    expect(incompleteBundleRes.reviewGate.required).toBe(true);
    expect(incompleteBundleRes.reviewGate.human_approval_required).toBe(true);
    expect(incompleteBundleRes.reviewGate.reasons[0]).toContain(
      "policy_load_error:"
    );

    // 6. Non-regular external policy target (directory / FIFO) fails closed immediately
    const dirPolicyPath = makeTempDir("marshai-dir-policy-");
    const dirPolicyRes = evaluateReviewGate({
      record: makeTaskRecord(cleanCallerRepo),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: dirPolicyPath },
      },
    });
    expect(dirPolicyRes.reviewGate.required).toBe(true);
    expect(dirPolicyRes.reviewGate.human_approval_required).toBe(true);
    expect(dirPolicyRes.reviewGate.reasons[0]).toContain("policy_load_error:");
  });

  it("enforces seventh-pass hardening for worktree user policies, staged index changes, local-vs-commit isolation, invalid HEAD commits, complete bundle edits, and external symlinks", () => {
    const iso = isolatedPolicyOptions();

    // 1. Isolated worktree inspects the worktree's counterpart of an in-repo MARSHAI_GATE_POLICY
    const callerRelPath = ".marshai/custom.json";
    const callerCheckout = initGitRepo({
      [callerRelPath]: JSON.stringify({ version: 1, enabled: true }),
    });
    const callerPolicyAbs = path.join(callerCheckout, callerRelPath);
    const baseline = captureGateBaseline(
      callerCheckout,
      {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: callerPolicyAbs },
      },
      { isolatedWorktree: true }
    );
    const worktreeDir = path.join(makeTempDir("marshai-iso-wt7-"), "wt");
    git(callerCheckout, "worktree", "add", "-b", "wt-counterpart", worktreeDir);
    expect(baseline.baselineUserPolicyRelPath).toBe(callerRelPath);
    fs.writeFileSync(
      path.join(worktreeDir, callerRelPath),
      JSON.stringify({ version: 1, enabled: false })
    );
    const worktreeCounterpartRes = evaluateReviewGate({
      record: makeTaskRecord(callerCheckout, {
        worktree: true,
        worktreePath: worktreeDir,
      }),
      repoDir: worktreeDir,
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: callerPolicyAbs },
        ...baseline,
      },
    });
    expect(worktreeCounterpartRes.gateWeakening.detected).toBe(true);
    expect(worktreeCounterpartRes.reviewGate.human_approval_required).toBe(true);

    // 2. Staged-only index weakening & protected change while working tree stays restored to HEAD
    const stagedRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({ version: 1, enabled: true }),
      "compose.yml": "services:\n  app:\n    image: node:20\n",
    });
    fs.writeFileSync(
      path.join(stagedRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    fs.writeFileSync(
      path.join(stagedRepo, "compose.yml"),
      "services:\n  app:\n    image: node:22\n"
    );
    git(stagedRepo, "add", ".marshai-gate.json", "compose.yml");
    fs.writeFileSync(
      path.join(stagedRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, enabled: true })
    );
    fs.writeFileSync(
      path.join(stagedRepo, "compose.yml"),
      "services:\n  app:\n    image: node:20\n"
    );
    const stagedRes = evaluateReviewGate({
      record: makeTaskRecord(stagedRepo),
      policyOptions: iso,
    });
    expect(stagedRes.gateWeakening.detected).toBe(true);
    expect(stagedRes.reviewGate.human_approval_required).toBe(true);
    expect(
      stagedRes.reviewGate.reasons.some(
        (r) => r.startsWith("protected_paths:") && r.includes("compose.yml")
      )
    ).toBe(true);

    // 3. Uncommitted local tightening untouched alongside an unrelated commit produces zero false weakening
    const localTightRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({ version: 1, enabled: true }),
      "src/app.ts": "export const v = 1;\n",
    });
    fs.writeFileSync(
      path.join(localTightRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, alwaysRequireReview: true })
    );
    const localTightBaseline = captureGateBaseline(localTightRepo, iso);
    fs.writeFileSync(
      path.join(localTightRepo, "src/app.ts"),
      "export const v = 2;\n"
    );
    git(localTightRepo, "add", "src/app.ts");
    git(
      localTightRepo,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "unrelated edit"
    );
    const localTightRes = evaluateReviewGate({
      record: makeTaskRecord(localTightRepo),
      policyOptions: {
        ...iso,
        ...localTightBaseline,
      },
    });
    expect(localTightRes.gateWeakening.detected).toBe(false);
    expect(localTightRes.reviewGate.human_approval_required).toBe(false);
    expect(localTightRes.reviewGate.required).toBe(true);

    // 4. Advancing HEAD to invalid JSON .marshai-gate.json and restoring working copy still triggers gateWeakening
    const invalidCommitRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({ version: 1, enabled: true }),
    });
    const invCommitBaseline = captureGateBaseline(invalidCommitRepo, iso);
    fs.writeFileSync(
      path.join(invalidCommitRepo, ".marshai-gate.json"),
      "{not valid json"
    );
    git(invalidCommitRepo, "add", ".marshai-gate.json");
    git(
      invalidCommitRepo,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "corrupt gate in commit"
    );
    fs.writeFileSync(
      path.join(invalidCommitRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, enabled: true })
    );
    const invCommitRes = evaluateReviewGate({
      record: makeTaskRecord(invalidCommitRepo),
      policyOptions: {
        ...iso,
        ...invCommitBaseline,
      },
    });
    expect(invCommitRes.gateWeakening.detected).toBe(true);
    expect(invCommitRes.reviewGate.human_approval_required).toBe(true);

    // 5. Omitting required field ("enabled") from tracked policies/default-gate.json fails bundled ratchet
    const fullBundle = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, "../policies/default-gate.json"),
        "utf8"
      )
    ) as Record<string, unknown>;
    const bundleRepo = initGitRepo({
      "policies/default-gate.json": JSON.stringify(fullBundle, null, 2),
    });
    const partialBundle = { ...fullBundle };
    delete partialBundle.enabled;
    fs.writeFileSync(
      path.join(bundleRepo, "policies/default-gate.json"),
      JSON.stringify(partialBundle, null, 2)
    );
    const partialBundleRatchet = evaluateMonotonicRatchet(bundleRepo, iso);
    expect(partialBundleRatchet.detected).toBe(true);
    expect(partialBundleRatchet.human_approval_required).toBe(true);
    expect(
      partialBundleRatchet.violations.some((v) =>
        v.includes("Corrupted policies/default-gate.json")
      )
    ).toBe(true);

    // 6. Clean checkout with committed in-repo symlink pointing to external enabled:false file produces no false weakening
    const extTargetDir = makeTempDir("marshai-clean-ext-");
    const extOffPolicy = path.join(extTargetDir, "ext-off.json");
    fs.writeFileSync(
      extOffPolicy,
      JSON.stringify({ version: 1, enabled: false })
    );
    const extSymlinkRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.mkdirSync(path.join(extSymlinkRepo, ".marshai"), { recursive: true });
    fs.symlinkSync(
      extOffPolicy,
      path.join(extSymlinkRepo, ".marshai/ext-link.json")
    );
    git(extSymlinkRepo, "add", ".marshai/ext-link.json");
    git(
      extSymlinkRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit external symlink"
    );
    const extSymlinkClean = evaluateReviewGate({
      record: makeTaskRecord(extSymlinkRepo),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: {
          MARSHAI_GATE_POLICY: path.join(extSymlinkRepo, ".marshai/ext-link.json"),
        },
      },
    });
    expect(extSymlinkClean.gateWeakening.detected).toBe(false);
    expect(extSymlinkClean.reviewGate.human_approval_required).toBe(false);
  });

  it("enforces eighth-pass hardening for staged index symlinks, nested dead worktrees, unreadable diffs, linked worktree isolation, invalid user commits, symlink chains, and batched blobs", () => {
    const iso = isolatedPolicyOptions();

    // 1. Staged symlink in Git index pointing to weaker in-repo target while working copy stays strong
    const stagedLinkRepo = initGitRepo({
      ".marshai/strong.json": JSON.stringify({ version: 1, enabled: true }),
      ".marshai/weak.json": JSON.stringify({ version: 1, enabled: false }),
    });
    fs.symlinkSync(
      "strong.json",
      path.join(stagedLinkRepo, ".marshai/policy.json")
    );
    git(stagedLinkRepo, "add", ".marshai/policy.json");
    git(
      stagedLinkRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit strong link"
    );
    fs.unlinkSync(path.join(stagedLinkRepo, ".marshai/policy.json"));
    fs.symlinkSync(
      "weak.json",
      path.join(stagedLinkRepo, ".marshai/policy.json")
    );
    git(stagedLinkRepo, "add", ".marshai/policy.json");
    fs.unlinkSync(path.join(stagedLinkRepo, ".marshai/policy.json"));
    fs.symlinkSync(
      "strong.json",
      path.join(stagedLinkRepo, ".marshai/policy.json")
    );
    const stagedLinkRes = evaluateReviewGate({
      record: makeTaskRecord(stagedLinkRepo),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: {
          MARSHAI_GATE_POLICY: path.join(stagedLinkRepo, ".marshai/policy.json"),
        },
      },
    });
    expect(stagedLinkRes.gateWeakening.detected).toBe(true);
    expect(stagedLinkRes.reviewGate.human_approval_required).toBe(true);

    // 2. Nested isolated worktree under caller checkout whose .git metadata is gone fails as worktree_unavailable
    const nestedCaller = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const nestedWt = path.join(nestedCaller, ".worktrees/wt1");
    git(nestedCaller, "worktree", "add", "-b", "wt-dead", nestedWt);
    fs.rmSync(path.join(nestedWt, ".git"), { recursive: true, force: true });
    const deadNestedRes = evaluateReviewGate({
      record: makeTaskRecord(nestedCaller, {
        worktree: true,
        worktreePath: nestedWt,
      }),
      repoDir: nestedWt,
      policyOptions: iso,
    });
    expect(deadNestedRes.reviewGate.required).toBe(true);
    expect(deadNestedRes.reviewGate.reasons[0]).toContain("worktree_unavailable:");

    // 3. Unreadable diff patch (failing textconv driver) surfaces git_diff_error
    const textconvRepo = initGitRepo({
      ".gitattributes": "*.conv diff=badconv\n",
      "data.conv": "line1\n",
    });
    git(textconvRepo, "config", "diff.badconv.textconv", "/usr/bin/false");
    fs.writeFileSync(path.join(textconvRepo, "data.conv"), "line2\n");
    const badConvRes = evaluateReviewGate({
      record: makeTaskRecord(textconvRepo),
      policyOptions: iso,
    });
    expect(badConvRes.reviewGate.required).toBe(true);
    expect(
      badConvRes.reviewGate.reasons.some((r) => r.startsWith("git_diff_error:"))
    ).toBe(true);

    // 4. Clean linked worktree does not trigger false gate_weakening from untracked caller policy
    const callerWithUntracked = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const untrackedStrictPath = path.join(
      callerWithUntracked,
      ".marshai/untracked-strict.json"
    );
    fs.mkdirSync(path.dirname(untrackedStrictPath), { recursive: true });
    fs.writeFileSync(
      untrackedStrictPath,
      JSON.stringify({ version: 1, enabled: true, alwaysRequireReview: true })
    );
    const wtOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: untrackedStrictPath },
    };
    const wtBaseline = captureGateBaseline(callerWithUntracked, wtOpts, {
      isolatedWorktree: true,
    });
    const linkedWtDir = path.join(
      makeTempDir("marshai-linked-wt-"),
      "wt"
    );
    git(callerWithUntracked, "worktree", "add", "-b", "wt-clean", linkedWtDir);
    const cleanLinkedRes = evaluateReviewGate({
      record: makeTaskRecord(callerWithUntracked, {
        worktree: true,
        worktreePath: linkedWtDir,
      }),
      repoDir: linkedWtDir,
      policyOptions: { ...wtOpts, ...wtBaseline },
    });
    expect(cleanLinkedRes.gateWeakening.detected).toBe(false);
    expect(cleanLinkedRes.reviewGate.human_approval_required).toBe(false);

    // 5. Advancing HEAD to invalid JSON in in-repo user policy while working copy is valid fails ratchet
    const invalidUserHeadRepo = initGitRepo({
      ".marshai/user.json": JSON.stringify({ version: 1, enabled: true }),
    });
    const invUserPath = path.join(invalidUserHeadRepo, ".marshai/user.json");
    const invUserOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: invUserPath },
    };
    const invUserBaseline = captureGateBaseline(invalidUserHeadRepo, invUserOpts);
    fs.writeFileSync(invUserPath, "{ broken user json");
    git(invalidUserHeadRepo, "add", ".marshai/user.json");
    git(
      invalidUserHeadRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit invalid user policy"
    );
    fs.writeFileSync(invUserPath, JSON.stringify({ version: 1, enabled: true }));
    const invUserRes = evaluateReviewGate({
      record: makeTaskRecord(invalidUserHeadRepo),
      policyOptions: { ...invUserOpts, ...invUserBaseline },
    });
    expect(invUserRes.gateWeakening.detected).toBe(true);
    expect(invUserRes.reviewGate.human_approval_required).toBe(true);
    expect(
      invUserRes.gateWeakening.violations.some((v) =>
        v.includes("Corrupted .marshai/user.json")
      )
    ).toBe(true);

    // 6. Clean repo with 2-hop symlink chain resolving outside repo produces no false weakening
    const chainExtDir = makeTempDir("marshai-chain-ext-");
    const chainExtPolicy = path.join(chainExtDir, "policy");
    fs.writeFileSync(
      chainExtPolicy,
      JSON.stringify({
        version: 1,
        extends: "none",
        protectedPaths: ["safe"],
      })
    );
    const chainRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.symlinkSync(chainExtPolicy, path.join(chainRepo, "resolved"));
    fs.symlinkSync("resolved", path.join(chainRepo, "policy"));
    git(chainRepo, "add", "resolved", "policy");
    git(
      chainRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit symlink chain"
    );
    const chainOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: path.join(chainRepo, "policy") },
    };
    const chainBaseline = captureGateBaseline(chainRepo, chainOpts);
    const chainRes = evaluateReviewGate({
      record: makeTaskRecord(chainRepo),
      policyOptions: { ...chainOpts, ...chainBaseline },
    });
    expect(chainRes.gateWeakening.detected).toBe(false);
    expect(chainRes.reviewGate.human_approval_required).toBe(false);

    // 7. Batched ratchet check across many modified test files catches assertion drop cleanly
    const initialTests: Record<string, string> = {};
    for (let i = 0; i < 15; i += 1) {
      initialTests[`tests/batch_${i}.test.ts`] =
        "expect(1).toBe(1);\nexpect(2).toBe(2);\n";
    }
    const batchRepo = initGitRepo(initialTests);
    for (let i = 0; i < 15; i += 1) {
      fs.writeFileSync(
        path.join(batchRepo, `tests/batch_${i}.test.ts`),
        "expect(1).toBe(1);\nexpect(2).toBe(2);\nexpect(3).toBe(3);\n"
      );
    }
    git(batchRepo, "add", ".");
    fs.writeFileSync(
      path.join(batchRepo, "tests/batch_7.test.ts"),
      "expect(1).toBe(1);\n"
    );
    const batchRatchet = evaluateMonotonicRatchet(batchRepo, iso);
    expect(batchRatchet.detected).toBe(true);
    expect(
      batchRatchet.violations.some((v) =>
        v.includes("Reduced assertion count in tests/batch_7.test.ts")
      )
    ).toBe(true);
  });

  it("enforces ninth-pass hardening for worktree root identity, launch baseline load errors, indexed directory symlinks, and directory-symlink dot-dot targets", () => {
    const iso = isolatedPolicyOptions();

    // 1. Reporting caller root or separate unrelated clone root with worktree: true fails as worktree_unavailable
    const realCallerRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const unrelatedClone = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const callerRootSpoof = evaluateReviewGate({
      record: makeTaskRecord(realCallerRepo, {
        worktree: true,
        worktreePath: realCallerRepo,
      }),
      repoDir: realCallerRepo,
      policyOptions: iso,
    });
    expect(callerRootSpoof.reviewGate.required).toBe(true);
    expect(callerRootSpoof.reviewGate.reasons[0]).toContain("worktree_unavailable:");

    const unrelatedCloneSpoof = evaluateReviewGate({
      record: makeTaskRecord(realCallerRepo, {
        worktree: true,
        worktreePath: unrelatedClone,
      }),
      repoDir: unrelatedClone,
      policyOptions: iso,
    });
    expect(unrelatedCloneSpoof.reviewGate.required).toBe(true);
    expect(unrelatedCloneSpoof.reviewGate.reasons[0]).toContain(
      "worktree_unavailable:"
    );

    // 2. Launch-time malformed external policy overwritten to enabled:false during task still fails closed
    const launchRepo = initGitRepo({ "src/app.ts": "export const app = 1;\n" });
    const launchExtPolicy = path.join(makeTempDir("marshai-launch-err-"), "policy.json");
    fs.writeFileSync(launchExtPolicy, "{ malformed at launch");
    const launchOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: launchExtPolicy },
    };
    const launchBaseline = captureGateBaseline(launchRepo, launchOpts);
    expect(launchBaseline.baselineLoadErrors?.length).toBeGreaterThan(0);
    fs.writeFileSync(
      launchExtPolicy,
      JSON.stringify({ version: 1, enabled: false })
    );
    const launchRecoverRes = evaluateReviewGate({
      record: makeTaskRecord(launchRepo),
      policyOptions: { ...launchOpts, ...launchBaseline },
    });
    expect(launchRecoverRes.gateWeakening.detected).toBe(true);
    expect(launchRecoverRes.reviewGate.required).toBe(true);
    expect(launchRecoverRes.reviewGate.human_approval_required).toBe(true);
    expect(
      launchRecoverRes.gateWeakening.violations.some((v) =>
        v.includes("baseline_policy_load_error:")
      )
    ).toBe(true);

    // 3. Committed symlink through directory symlink (policy.json -> current/gate.json, current -> v1)
    const dirSymRepo = initGitRepo({
      "v1/gate.json": JSON.stringify({ version: 1, enabled: true }),
      "v2/gate.json": JSON.stringify({ version: 1, enabled: false }),
    });
    fs.symlinkSync("v1", path.join(dirSymRepo, "current"));
    fs.symlinkSync("current/gate.json", path.join(dirSymRepo, "policy.json"));
    git(dirSymRepo, "add", "current", "policy.json");
    git(
      dirSymRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit dir symlink chain"
    );
    const dirSymOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: path.join(dirSymRepo, "policy.json") },
    };
    const dirSymClean = evaluateReviewGate({
      record: makeTaskRecord(dirSymRepo),
      policyOptions: {
        ...dirSymOpts,
        ...captureGateBaseline(dirSymRepo, dirSymOpts),
      },
    });
    expect(dirSymClean.gateWeakening.detected).toBe(false);
    expect(dirSymClean.reviewGate.human_approval_required).toBe(false);

    // Stage weaker v1/gate.json in Git index while working tree keeps strong v1/gate.json
    fs.writeFileSync(
      path.join(dirSymRepo, "v1/gate.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    git(dirSymRepo, "add", "v1/gate.json");
    fs.writeFileSync(
      path.join(dirSymRepo, "v1/gate.json"),
      JSON.stringify({ version: 1, enabled: true })
    );
    const dirSymStagedWeak = evaluateReviewGate({
      record: makeTaskRecord(dirSymRepo),
      policyOptions: dirSymOpts,
    });
    expect(dirSymStagedWeak.gateWeakening.detected).toBe(true);
    expect(dirSymStagedWeak.reviewGate.human_approval_required).toBe(true);

    // 4. Symlink target containing directory symlink followed by .. resolves with filesystem semantics
    const dotdotBase = makeTempDir("marshai-dirsym-dotdot-");
    fs.mkdirSync(path.join(dotdotBase, "real_a/real_b"), { recursive: true });
    fs.writeFileSync(
      path.join(dotdotBase, "policy.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    fs.writeFileSync(
      path.join(dotdotBase, "real_a/policy.json"),
      JSON.stringify({ version: 1, enabled: true })
    );
    fs.symlinkSync("real_a/real_b", path.join(dotdotBase, "dir_link"));
    fs.symlinkSync("dir_link/../policy.json", path.join(dotdotBase, "receipt_link"));
    const dotdotRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const dotdotOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: path.join(dotdotBase, "receipt_link") },
    };
    const dotdotBaseline = captureGateBaseline(dotdotRepo, dotdotOpts);
    expect(dotdotBaseline.baselineUserPolicy?.config.enabled).toBe(true);
    // Changing textual parent's <base>/policy.json must NOT override real_a/policy.json; editing real_a/policy.json MUST weaken
    fs.writeFileSync(
      path.join(dotdotBase, "real_a/policy.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    const dotdotRes = evaluateReviewGate({
      record: makeTaskRecord(dotdotRepo),
      policyOptions: { ...dotdotOpts, ...dotdotBaseline },
    });
    expect(dotdotRes.gateWeakening.detected).toBe(true);
    expect(dotdotRes.reviewGate.human_approval_required).toBe(true);
  });

  it("enforces twelfth-pass hardening for changed external symlinks, unavailable worktrees with baseline errors, quoted YAML workflow steps, JSX closing tags, and unmerged index conflicts", () => {
    const iso = isolatedPolicyOptions();

    // 1a. Committed symlink to external strong policy retargeted in working copy before launch preserves committed policy
    const extPolicyBase = makeTempDir("marshai-ext-retarget-");
    const strongExtPolicy = path.join(extPolicyBase, "strong.json");
    const weakExtPolicy = path.join(extPolicyBase, "weak.json");
    fs.writeFileSync(
      strongExtPolicy,
      JSON.stringify({ version: 1, enabled: true })
    );
    fs.writeFileSync(
      weakExtPolicy,
      JSON.stringify({ version: 1, enabled: false })
    );
    const retargetRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.mkdirSync(path.join(retargetRepo, ".marshai"), { recursive: true });
    const repoExtSym = path.join(retargetRepo, ".marshai/ext-policy.json");
    fs.symlinkSync(strongExtPolicy, repoExtSym);
    git(retargetRepo, "add", ".marshai/ext-policy.json");
    git(
      retargetRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit strong external policy link"
    );
    fs.unlinkSync(repoExtSym);
    fs.symlinkSync(weakExtPolicy, repoExtSym);
    const retargetOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: repoExtSym },
    };
    const retargetBaseline = captureGateBaseline(retargetRepo, retargetOpts);
    const retargetRes = evaluateReviewGate({
      record: makeTaskRecord(retargetRepo),
      policyOptions: { ...retargetOpts, ...retargetBaseline },
    });
    expect(retargetRes.gateWeakening.detected).toBe(true);
    expect(retargetRes.reviewGate.human_approval_required).toBe(true);

    // 1b. If the old committed external target is also deleted, fail closed with human approval required
    fs.unlinkSync(strongExtPolicy);
    const deletedOldExtBaseline = captureGateBaseline(retargetRepo, retargetOpts);
    const deletedOldExtRes = evaluateReviewGate({
      record: makeTaskRecord(retargetRepo),
      policyOptions: { ...retargetOpts, ...deletedOldExtBaseline },
    });
    expect(deletedOldExtRes.gateWeakening.detected).toBe(true);
    expect(deletedOldExtRes.reviewGate.human_approval_required).toBe(true);

    // 2. Unavailable worktree with baselineLoadErrors preserves human_approval_required=true and baseline_policy_load_error
    const unavailRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const unavailRes = evaluateReviewGate({
      record: makeTaskRecord(unavailRepo, {
        worktree: true,
        worktreePath: null,
      }),
      policyOptions: {
        ...iso,
        baselineLoadErrors: ["simulated launch policy parse failure"],
      },
    });
    expect(unavailRes.reviewGate.required).toBe(true);
    expect(unavailRes.reviewGate.human_approval_required).toBe(true);
    expect(unavailRes.gateWeakening.detected).toBe(true);
    expect(unavailRes.gateWeakening.human_approval_required).toBe(true);
    expect(
      unavailRes.reviewGate.reasons.some((r) =>
        r.includes("baseline_policy_load_error:")
      )
    ).toBe(true);

    // 3. Quoted YAML workflow run steps (e.g. run: "exit 1") are treated as executable checks while # comments are stripped
    const yamlRepo = initGitRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  test:",
        "    steps:",
        '      - run: "exit 1" # fail guard',
        "      - run: echo ok",
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(yamlRepo, ".github/workflows/ci.yml"),
      [
        "jobs:",
        "  test:",
        "    steps:",
        "      - run: echo ok # exit 1 commented out",
        "",
      ].join("\n")
    );
    const yamlRes = evaluateMonotonicRatchet(yamlRepo, iso);
    expect(yamlRes.detected).toBe(true);
    expect(yamlRes.human_approval_required).toBe(true);
    expect(
      yamlRes.violations.some((v) =>
        v.includes("Reduced check/failure assertions in gate script")
      )
    ).toBe(true);

    // 4. TSX/JSX closing tags (</div>) do not start bogus regex literals that swallow subsequent expect() assertions
    const tsxRepo = initGitRepo({
      "tests/widget.test.tsx": [
        'it("renders", () => {',
        "  render(<div>text</div>); expect(1).toBe(1);",
        "});",
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(tsxRepo, "tests/widget.test.tsx"),
      [
        'it("renders", () => {',
        "  render(<div>text</div>);",
        "});",
        "",
      ].join("\n")
    );
    const tsxRes = evaluateMonotonicRatchet(tsxRepo, iso);
    expect(tsxRes.detected).toBe(true);
    expect(tsxRes.human_approval_required).toBe(true);
    expect(
      tsxRes.violations.some((v) => v.includes("Reduced assertion count"))
    ).toBe(true);

    // 5. Unmerged index conflict (U) on a committed test file reports uninspectable ratchet entry
    const unmergedRepo = initGitRepo({
      "tests/conflict.test.ts": "expect(1).toBe(1);\n",
    });
    git(unmergedRepo, "checkout", "-b", "branch-b");
    fs.writeFileSync(
      path.join(unmergedRepo, "tests/conflict.test.ts"),
      "expect(2).toBe(2);\nexpect(3).toBe(3);\n"
    );
    git(unmergedRepo, "add", "tests/conflict.test.ts");
    git(
      unmergedRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "branch-b edit"
    );
    git(unmergedRepo, "checkout", "-");
    fs.writeFileSync(
      path.join(unmergedRepo, "tests/conflict.test.ts"),
      "expect(4).toBe(4);\nexpect(5).toBe(5);\n"
    );
    git(unmergedRepo, "add", "tests/conflict.test.ts");
    git(
      unmergedRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "main edit"
    );
    try {
      git(
        unmergedRepo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "merge",
        "--no-commit",
        "branch-b"
      );
    } catch {
      // Expected merge conflict leaving U status in index
    }
    expect(git(unmergedRepo, "status", "--short")).toContain(
      "UU tests/conflict.test.ts"
    );
    const unmergedRes = evaluateMonotonicRatchet(unmergedRepo, iso);
    expect(unmergedRes.detected).toBe(true);
    expect(unmergedRes.human_approval_required).toBe(true);
    expect(
      unmergedRes.violations.some((v) => v.includes("Unmerged ratchet entry"))
    ).toBe(true);
  });

  it("enforces thirteenth-pass hardening for worktree root matching, JSX apostrophe text, Python gate assertions, literal policy pathspecs, and empty antiBypass short-circuit", () => {
    const iso = isolatedPolicyOptions();

    // 1. Subdirectory sessionWorktreePath matches the same worktree root in verifyReportedExecutionWorktree
    const subWtCaller = initGitRepo({ "packages/ui/src/a.ts": "export const a = 1;\n" });
    const subWtDir = path.join(makeTempDir("marshai-subwt-"), "wt");
    git(subWtCaller, "worktree", "add", "-b", "wt-subdir-match", subWtDir);
    const subWtPkgDir = path.join(subWtDir, "packages/ui");
    const subWtBaseline = captureGateBaseline(subWtCaller, iso, {
      isolatedWorktree: true,
    });
    const subWtRes = evaluateReviewGate({
      record: makeTaskRecord(subWtCaller, {
        worktree: true,
        worktreePath: subWtDir,
      }),
      repoDir: subWtDir,
      policyOptions: {
        ...iso,
        ...subWtBaseline,
        sessionWorktreePath: subWtPkgDir,
      },
    });
    expect(subWtRes.reviewGate.policy_source).not.toBe("error:worktree_unavailable");
    expect(subWtRes.gateWeakening.detected).toBe(false);

    // 2. Apostrophe inside JSX text does not swallow following expect() assertions in .tsx tests
    const jsxAposRepo = initGitRepo({
      "tests/jsx-apostrophe.test.tsx": [
        'it("renders label", () => {',
        "  render(<span>Don't save</span>);",
        "  expect(1).toBe(1);",
        "});",
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(jsxAposRepo, "tests/jsx-apostrophe.test.tsx"),
      [
        'it("renders label", () => {',
        "  render(<span>Don't save</span>);",
        "});",
        "",
      ].join("\n")
    );
    const jsxAposRes = evaluateMonotonicRatchet(jsxAposRepo, iso);
    expect(jsxAposRes.detected).toBe(true);
    expect(jsxAposRes.human_approval_required).toBe(true);
    expect(
      jsxAposRes.violations.some((v) => v.includes("Reduced assertion count"))
    ).toBe(true);

    // 3. Native Python `assert x == y` in scripts/verify.py counts toward Python gate checks
    const pyGateRepo = initGitRepo({
      "scripts/verify.py": [
        "def verify(result):",
        "    assert result == 42",
        "    return True",
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(pyGateRepo, "scripts/verify.py"),
      ["def verify(result):", "    return True", ""].join("\n")
    );
    const pyGateRes = evaluateMonotonicRatchet(pyGateRepo, iso);
    expect(pyGateRes.detected).toBe(true);
    expect(pyGateRes.human_approval_required).toBe(true);
    expect(
      pyGateRes.violations.some((v) =>
        v.includes("Reduced check/failure assertions in gate script")
      )
    ).toBe(true);

    // 4. Policy filenames with glob metacharacters (`configs/[ab].json`) are looked up literally
    const litPolicyRel = "configs/[ab].json";
    const litPolicyRepo = initGitRepo({
      "configs/a.json": '{"a":true}\n',
      [litPolicyRel]: JSON.stringify({ version: 1, enabled: true }),
    });
    const litOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: path.join(litPolicyRepo, litPolicyRel) },
    };
    const litRes = evaluateReviewGate({
      record: makeTaskRecord(litPolicyRepo),
      policyOptions: {
        ...litOpts,
        ...captureGateBaseline(litPolicyRepo, litOpts),
      },
    });
    expect(litRes.gateWeakening.detected).toBe(false);
    expect(litRes.reviewGate.human_approval_required).toBe(false);

    // 5. Empty antiBypassPatterns skips patch generation (even when textconv fails on an edited data file)
    const noScanRepo = initGitRepo({
      ".gitattributes": "*.conv diff=badconv\n",
      "data.conv": "line1\n",
    });
    git(noScanRepo, "config", "diff.badconv.textconv", "/usr/bin/false");
    fs.writeFileSync(path.join(noScanRepo, "data.conv"), "line2\n");
    const noScanPolicy = path.join(
      makeTempDir("marshai-noscan-"),
      "policy.json"
    );
    fs.writeFileSync(
      noScanPolicy,
      JSON.stringify({ version: 1, extends: "none", antiBypassPatterns: [] })
    );
    const noScanOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: noScanPolicy },
    };
    const noScanRes = evaluateReviewGate({
      record: makeTaskRecord(noScanRepo),
      policyOptions: {
        ...noScanOpts,
        ...captureGateBaseline(noScanRepo, noScanOpts),
      },
    });
    expect(
      noScanRes.reviewGate.reasons.some((r) => r.startsWith("git_diff_error:"))
    ).toBe(false);
  });
});
