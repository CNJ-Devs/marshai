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

describe("gate & ratchet multi-pass hardening", () => {
  it("enforces second-pass hardening across nested paths, symlinks, no-HEAD repos, extends:none, bad regexes, and overlapping patterns", () => {
    const iso = isolatedPolicyOptions();

    // 1. Nested migrations, gate scripts/helpers, and versioned schemas match default protectedPaths
    const nestedRepo = initGitRepo({
      "db/migrations/001_add_users.ts": "export const up = () => {};\n",
      "scripts/check.sh": "#!/bin/sh\nexit 1\n",
      "scripts/verify/helpers.ts": "export const ok = true;\n",
      "packages/api/schemas/v1/task.schema.json": "{}\n",
    });
    fs.writeFileSync(
      path.join(nestedRepo, "db/migrations/001_add_users.ts"),
      "export const up = () => 1;\n"
    );
    fs.writeFileSync(
      path.join(nestedRepo, "scripts/check.sh"),
      "#!/bin/sh\nexit 1\n# tweak\n"
    );
    fs.writeFileSync(
      path.join(nestedRepo, "scripts/verify/helpers.ts"),
      "export const ok = false;\n"
    );
    fs.writeFileSync(
      path.join(nestedRepo, "packages/api/schemas/v1/task.schema.json"),
      '{"type":"object"}\n'
    );
    const nestedRes = evaluateReviewGate({
      record: makeTaskRecord(nestedRepo),
      policyOptions: iso,
    });
    expect(nestedRes.reviewGate.required).toBe(true);
    const protectedReason =
      nestedRes.reviewGate.reasons.find((r) =>
        r.startsWith("protected_paths:")
      ) ?? "";
    expect(protectedReason).toContain("db/migrations/001_add_users.ts");
    expect(protectedReason).toContain("scripts/check.sh");
    expect(protectedReason).toContain("scripts/verify/helpers.ts");
    expect(protectedReason).toContain("packages/api/schemas/v1/task.schema.json");

    // 2a. In-repo MARSHAI_GATE_POLICY weakened in working tree against HEAD is caught as gate_weakening
    const inRepoPolicyPath = ".marshai/custom-policy.json";
    const repoInRepoPolicy = initGitRepo({
      [inRepoPolicyPath]: JSON.stringify({ version: 1, enabled: true }),
    });
    fs.writeFileSync(
      path.join(repoInRepoPolicy, inRepoPolicyPath),
      JSON.stringify({ version: 1, enabled: false })
    );
    const inRepoWeak = evaluateReviewGate({
      record: makeTaskRecord(repoInRepoPolicy),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: {
          MARSHAI_GATE_POLICY: path.join(repoInRepoPolicy, inRepoPolicyPath),
        },
      },
    });
    expect(inRepoWeak.gateWeakening.detected).toBe(true);
    expect(inRepoWeak.reviewGate.human_approval_required).toBe(true);
    expect(
      inRepoWeak.reviewGate.reasons.some((r) => r.startsWith("gate_weakening:"))
    ).toBe(true);

    // 2b. Untracked in-repo MARSHAI_GATE_POLICY mutated after baseline capture is also caught
    const repoBaselinePolicy = initGitRepo({ "src/index.ts": "export const a = 1;\n" });
    const untrackedPolicyAbs = path.join(repoBaselinePolicy, ".marshai-tmp-policy.json");
    fs.writeFileSync(untrackedPolicyAbs, JSON.stringify({ version: 1, enabled: false }));
    const baselineWeak = evaluateReviewGate({
      record: makeTaskRecord(repoBaselinePolicy),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: untrackedPolicyAbs },
        baselineUserPolicy: {
          config: { version: 1, enabled: true },
          source: `env:MARSHAI_GATE_POLICY(${untrackedPolicyAbs})`,
          filePath: untrackedPolicyAbs,
        },
      },
    });
    expect(baselineWeak.gateWeakening.detected).toBe(true);
    expect(baselineWeak.reviewGate.human_approval_required).toBe(true);

    // 3. Git type change T replacing tests/*.test.ts with live or dangling symlinks triggers human approval
    const repoTypeChange = initGitRepo({
      "tests/live.test.ts": 'expect(1).toBe(1);\n',
      "tests/dangling.test.ts": 'expect(2).toBe(2);\n',
      "src/real.ts": "export const x = 1;\n",
    });
    fs.unlinkSync(path.join(repoTypeChange, "tests/live.test.ts"));
    fs.symlinkSync("../src/real.ts", path.join(repoTypeChange, "tests/live.test.ts"));
    fs.unlinkSync(path.join(repoTypeChange, "tests/dangling.test.ts"));
    fs.symlinkSync(
      "./nonexistent-target.ts",
      path.join(repoTypeChange, "tests/dangling.test.ts")
    );
    const typeChangeRatchet = evaluateMonotonicRatchet(repoTypeChange, iso);
    expect(typeChangeRatchet.detected).toBe(true);
    expect(typeChangeRatchet.human_approval_required).toBe(true);
    expect(
      typeChangeRatchet.violations.some((v) => v.includes("tests/live.test.ts"))
    ).toBe(true);
    expect(
      typeChangeRatchet.violations.some((v) => v.includes("tests/dangling.test.ts"))
    ).toBe(true);

    // 4. Brand-new git init repo (no HEAD) disabling gate via .marshai-gate.json fails closed
    const noHeadRepo = makeTempDir("marshai-no-head-");
    git(noHeadRepo, "init");
    fs.writeFileSync(
      path.join(noHeadRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    const noHeadRes = evaluateReviewGate({
      record: makeTaskRecord(noHeadRepo),
      policyOptions: iso,
    });
    expect(noHeadRes.gateWeakening.detected).toBe(true);
    expect(noHeadRes.reviewGate.human_approval_required).toBe(true);

    // 5. extends: "none" in repo config preserves inherited user alwaysRequireReview & blastRadius scalars
    const strictUserHome = makeTempDir("marshai-strict-home-");
    fs.writeFileSync(
      path.join(strictUserHome, "gate-policy.json"),
      JSON.stringify({
        version: 1,
        alwaysRequireReview: true,
        blastRadius: { maxFiles: 1, maxChangedLines: 5 },
      })
    );
    const extendsNoneRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({
        version: 1,
        extends: "none",
        protectedPaths: [],
        antiBypassPatterns: [],
      }),
      "src/app.ts": "export const v = 1;\n",
    });
    fs.writeFileSync(
      path.join(extendsNoneRepo, "src/app.ts"),
      "export const v = 2;\n"
    );
    const extendsNoneRes = evaluateReviewGate({
      record: makeTaskRecord(extendsNoneRepo),
      policyOptions: { marshaiHome: strictUserHome, env: {} },
    });
    expect(extendsNoneRes.gateWeakening.detected).toBe(false);
    expect(extendsNoneRes.reviewGate.required).toBe(true);
    expect(
      extendsNoneRes.reviewGate.reasons.some((r) =>
        r.startsWith("always_require_review:")
      )
    ).toBe(true);

    // 6. Malformed regex in antiBypassPatterns fails closed with policy_load_error
    const badRegexRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({
        version: 1,
        antiBypassPatterns: ["[unclosed"],
      }),
    });
    const badRegexRes = evaluateReviewGate({
      record: makeTaskRecord(badRegexRepo),
      policyOptions: iso,
    });
    expect(badRegexRes.reviewGate.required).toBe(true);
    expect(badRegexRes.reviewGate.human_approval_required).toBe(true);
    expect(badRegexRes.reviewGate.reasons[0]).toContain("policy_load_error:");

    // 7. Overlapping test+gate file removes process.exitCode = 1 while keeping expect() intact
    const overlapRepo = initGitRepo({
      "scripts/verify.test.ts":
        'expect(1).toBe(1);\nif (failed) { process.exitCode = 1; }\n',
    });
    fs.writeFileSync(
      path.join(overlapRepo, "scripts/verify.test.ts"),
      "expect(1).toBe(1);\n// removed exitCode assignment\n"
    );
    const overlapRatchet = evaluateMonotonicRatchet(overlapRepo, iso);
    expect(overlapRatchet.detected).toBe(true);
    expect(overlapRatchet.human_approval_required).toBe(true);
    expect(
      overlapRatchet.violations.some((v) => v.includes("scripts/verify.test.ts"))
    ).toBe(true);
  });

  it("enforces third-pass hardening for prefixed gate dirs, subdirectory cwd, symlinks, pre-weakened in-repo policies, bundled pack edits, and dot-dot path prefixes", () => {
    const iso = isolatedPolicyOptions();

    // 1. Prefixed gate directories trigger protected_paths and deletions trigger gate_weakening
    const prefixedRepo = initGitRepo({
      "scripts/check-release/helpers.ts": "export const pass = true;\n",
      "scripts/verify-ci/run.sh": "#!/bin/sh\nexit 1\n",
    });
    fs.writeFileSync(
      path.join(prefixedRepo, "scripts/check-release/helpers.ts"),
      "export const pass = false;\n"
    );
    fs.unlinkSync(path.join(prefixedRepo, "scripts/verify-ci/run.sh"));
    const prefixedRes = evaluateReviewGate({
      record: makeTaskRecord(prefixedRepo),
      policyOptions: iso,
    });
    expect(prefixedRes.reviewGate.required).toBe(true);
    expect(prefixedRes.reviewGate.human_approval_required).toBe(true);
    expect(prefixedRes.gateWeakening.detected).toBe(true);
    const prefixedProtected =
      prefixedRes.reviewGate.reasons.find((r) =>
        r.startsWith("protected_paths:")
      ) ?? "";
    expect(prefixedProtected).toContain("scripts/check-release/helpers.ts");
    expect(
      prefixedRes.gateWeakening.violations.some((v) =>
        v.includes("scripts/verify-ci/run.sh")
      )
    ).toBe(true);

    // 2. Subdirectory cwd resolves Git worktree root without misreporting ENOENT deletions
    const monorepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({
        version: 1,
        alwaysRequireReview: true,
      }),
      "packages/api/tests/foo.test.ts": "expect(1).toBe(1);\n",
      "packages/api/src/index.ts": "export const ok = true;\n",
    });
    fs.writeFileSync(
      path.join(monorepo, "packages/api/tests/foo.test.ts"),
      "expect(1).toBe(1);\nexpect(2).toBe(2);\n"
    );
    const subdirRes = evaluateReviewGate({
      record: makeTaskRecord(path.join(monorepo, "packages/api")),
      repoDir: path.join(monorepo, "packages/api"),
      policyOptions: iso,
    });
    expect(subdirRes.gateWeakening.detected).toBe(false);
    expect(subdirRes.reviewGate.required).toBe(true);
    expect(
      subdirRes.reviewGate.reasons.some((r) =>
        r.startsWith("always_require_review:")
      )
    ).toBe(true);

    // 3. Symlink .marshai-gate.json fails closed cleanly
    const symlinkGateRepo = initGitRepo({
      "external-policy.json": JSON.stringify({ version: 1, enabled: false }),
      "src/app.ts": "export const x = 1;\n",
    });
    fs.symlinkSync(
      "external-policy.json",
      path.join(symlinkGateRepo, ".marshai-gate.json")
    );
    const symlinkGateRes = evaluateReviewGate({
      record: makeTaskRecord(symlinkGateRepo),
      policyOptions: iso,
    });
    expect(symlinkGateRes.reviewGate.required).toBe(true);
    expect(symlinkGateRes.reviewGate.human_approval_required).toBe(true);
    expect(symlinkGateRes.reviewGate.reasons[0]).toContain("policy_load_error:");

    // 4. Pre-weakened tracked in-repo MARSHAI_GATE_POLICY is caught against HEAD even with matching baselineUserPolicy
    const preWeakRepo = initGitRepo({
      ".marshai/inrepo-policy.json": JSON.stringify({ version: 1, enabled: true }),
    });
    const inRepoAbs = path.join(preWeakRepo, ".marshai/inrepo-policy.json");
    const weakenedCfg = { version: 1 as const, enabled: false };
    fs.writeFileSync(inRepoAbs, JSON.stringify(weakenedCfg));
    const preWeakRes = evaluateReviewGate({
      record: makeTaskRecord(preWeakRepo),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: inRepoAbs },
        baselineUserPolicy: {
          config: weakenedCfg,
          source: `env:MARSHAI_GATE_POLICY(${inRepoAbs})`,
          filePath: inRepoAbs,
        },
      },
    });
    expect(preWeakRes.gateWeakening.detected).toBe(true);
    expect(preWeakRes.reviewGate.human_approval_required).toBe(true);

    // 5. Weakening committed policies/default-gate.json inside the repo triggers gateWeakening
    const baseDefault = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, "../policies/default-gate.json"),
        "utf8"
      )
    ) as Record<string, unknown>;
    const repoWithBundled = initGitRepo({
      "policies/default-gate.json": JSON.stringify(baseDefault, null, 2),
    });
    const weakenedBundled = {
      ...baseDefault,
      blastRadius: { maxFiles: 99, maxChangedLines: 5000 },
    };
    fs.writeFileSync(
      path.join(repoWithBundled, "policies/default-gate.json"),
      JSON.stringify(weakenedBundled, null, 2)
    );
    const bundledRatchet = evaluateMonotonicRatchet(repoWithBundled, iso);
    expect(bundledRatchet.detected).toBe(true);
    expect(bundledRatchet.human_approval_required).toBe(true);
    expect(
      bundledRatchet.violations.some((v) =>
        v.includes("policies/default-gate.json")
      )
    ).toBe(true);

    // 6. Directory name starting with ".." ("..policy/custom.json") stays classified inside the repo
    const dotDotRepo = initGitRepo({
      "..policy/custom.json": JSON.stringify({ version: 1, enabled: true }),
    });
    const dotDotAbs = path.join(dotDotRepo, "..policy/custom.json");
    fs.writeFileSync(dotDotAbs, JSON.stringify({ version: 1, enabled: false }));
    const dotDotRes = evaluateReviewGate({
      record: makeTaskRecord(dotDotRepo),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: dotDotAbs },
      },
    });
    expect(dotDotRes.gateWeakening.detected).toBe(true);
    expect(dotDotRes.reviewGate.human_approval_required).toBe(true);
  });

  it("enforces fourth-pass baseline anchoring, literal Git paths, configured-path symlinks, clean downstream symlinks, and preserved weakening on load failure", () => {
    const iso = isolatedPolicyOptions();

    // 1. Executor committing .marshai-gate.json { enabled: false } cannot escape baselineGitHead ratchet
    const baselineCommitRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({ version: 1, enabled: true }),
      "src/app.ts": "export const v = 1;\n",
    });
    const gateBaseline = captureGateBaseline(baselineCommitRepo, iso);
    fs.writeFileSync(
      path.join(baselineCommitRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    git(baselineCommitRepo, "add", ".marshai-gate.json");
    git(
      baselineCommitRepo,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "disable gate in commit"
    );
    const committedWeakRes = evaluateReviewGate({
      record: makeTaskRecord(baselineCommitRepo),
      policyOptions: {
        ...iso,
        ...gateBaseline,
      },
    });
    expect(committedWeakRes.gateWeakening.detected).toBe(true);
    expect(committedWeakRes.reviewGate.required).toBe(true);
    expect(committedWeakRes.reviewGate.human_approval_required).toBe(true);
    expect(
      committedWeakRes.reviewGate.reasons.some((r) =>
        r.startsWith("gate_weakening:")
      )
    ).toBe(true);

    // 2. Tracked in-repo MARSHAI_GATE_POLICY replaced by an external symlink compares against HEAD:<rel>
    const externalDir = makeTempDir("marshai-ext-target-");
    const externalWeakPolicy = path.join(externalDir, "weak.json");
    fs.writeFileSync(
      externalWeakPolicy,
      JSON.stringify({ version: 1, enabled: false })
    );
    const replacedSymlinkRepo = initGitRepo({
      ".marshai/policy.json": JSON.stringify({ version: 1, enabled: true }),
    });
    const inRepoPolicyAbs = path.join(replacedSymlinkRepo, ".marshai/policy.json");
    fs.unlinkSync(inRepoPolicyAbs);
    fs.symlinkSync(externalWeakPolicy, inRepoPolicyAbs);
    const externalSymlinkRes = evaluateReviewGate({
      record: makeTaskRecord(replacedSymlinkRepo),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: inRepoPolicyAbs },
      },
    });
    expect(externalSymlinkRes.gateWeakening.detected).toBe(true);
    expect(externalSymlinkRes.reviewGate.human_approval_required).toBe(true);

    // 3. Literal POSIX backslash filename is read cleanly without mangling "\" into "/"
    if (process.platform !== "win32") {
      const backslashRepo = initGitRepo({ "src/ok.ts": "export const a = 1;\n" });
      fs.writeFileSync(
        path.join(backslashRepo, "src/a\\b.ts"),
        'const cmd = "git commit --no-verify";\n'
      );
      const backslashRes = evaluateReviewGate({
        record: makeTaskRecord(backslashRepo),
        policyOptions: iso,
      });
      expect(backslashRes.reviewGate.required).toBe(true);
      const antiBypass =
        backslashRes.reviewGate.reasons.find((r) =>
          r.startsWith("anti_bypass_pattern:")
        ) ?? "";
      expect(antiBypass).toContain("src/a\\b.ts");
    }

    // 4. Clean downstream repo with an unrelated committed symlink named policies/default-gate.json does not false-positive
    const downstreamRepo = initGitRepo({
      "notes/other.json": '{"note": true}\n',
    });
    fs.mkdirSync(path.join(downstreamRepo, "policies"), { recursive: true });
    fs.symlinkSync(
      "../notes/other.json",
      path.join(downstreamRepo, "policies/default-gate.json")
    );
    git(downstreamRepo, "add", "policies/default-gate.json");
    git(
      downstreamRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit downstream symlink"
    );
    const downstreamClean = evaluateReviewGate({
      record: makeTaskRecord(downstreamRepo),
      policyOptions: iso,
    });
    expect(downstreamClean.gateWeakening.detected).toBe(false);
    expect(downstreamClean.reviewGate.human_approval_required).toBe(false);

    // 5. Corrupting committed .marshai-gate.json preserves gateWeakening.detected=true alongside policy_load_error,
    //    whereas a missing installation bundle fails closed with detected=false
    const corruptRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({ version: 1, enabled: true }),
    });
    fs.writeFileSync(path.join(corruptRepo, ".marshai-gate.json"), "{broken json");
    const corruptRes = evaluateReviewGate({
      record: makeTaskRecord(corruptRepo),
      policyOptions: iso,
    });
    expect(corruptRes.reviewGate.required).toBe(true);
    expect(corruptRes.reviewGate.human_approval_required).toBe(true);
    expect(corruptRes.gateWeakening.detected).toBe(true);
    expect(
      corruptRes.reviewGate.reasons.some((r) =>
        r.startsWith("policy_load_error:")
      )
    ).toBe(true);
    expect(
      corruptRes.reviewGate.reasons.some((r) => r.startsWith("gate_weakening:"))
    ).toBe(true);

    const cleanRepoMissingBundle = initGitRepo({ "src/ok.ts": "export const x = 1;\n" });
    const missingBundleRes = evaluateReviewGate({
      record: makeTaskRecord(cleanRepoMissingBundle),
      policyOptions: {
        ...iso,
        bundledPolicyPath: path.join(iso.marshaiHome!, "missing-default-gate.json"),
      },
    });
    expect(missingBundleRes.reviewGate.required).toBe(true);
    expect(missingBundleRes.reviewGate.human_approval_required).toBe(true);
    expect(missingBundleRes.gateWeakening.detected).toBe(false);
  });

  it("enforces fifth-pass hardening for unborn repos, advancing HEAD ratchets, missing worktrees, isolated worktree baselines, and linked user policies", () => {
    const iso = isolatedPolicyOptions();

    // 1. Unborn git repo (baselineGitHead: null): creating and committing source files still triggers new_files review
    const unbornRepo = makeTempDir("marshai-unborn-");
    git(unbornRepo, "init");
    const unbornBaseline = captureGateBaseline(unbornRepo, iso);
    expect(unbornBaseline.baselineGitHead).toBeNull();
    expect(unbornBaseline.baselineInGitRepo).toBe(true);

    fs.mkdirSync(path.join(unbornRepo, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(unbornRepo, "src/feature.ts"),
      "export const created = true;\n"
    );
    git(unbornRepo, "add", "src/feature.ts");
    git(
      unbornRepo,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "first commit"
    );
    const unbornRes = evaluateReviewGate({
      record: makeTaskRecord(unbornRepo),
      policyOptions: {
        ...iso,
        ...unbornBaseline,
      },
    });
    expect(unbornRes.reviewGate.required).toBe(true);
    expect(
      unbornRes.reviewGate.reasons.some((r) => r.startsWith("new_files:"))
    ).toBe(true);

    // 2. Advancing HEAD during a run still enforces HEAD ratchet on a test committed mid-run and then deleted
    const advancingRepo = initGitRepo({ "src/base.ts": "export const base = 1;\n" });
    const advBaseline = captureGateBaseline(advancingRepo, iso);
    fs.mkdirSync(path.join(advancingRepo, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(advancingRepo, "tests/midrun.test.ts"),
      "expect(1).toBe(1);\n"
    );
    git(advancingRepo, "add", "tests/midrun.test.ts");
    git(
      advancingRepo,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "commit midrun test"
    );
    fs.unlinkSync(path.join(advancingRepo, "tests/midrun.test.ts"));
    const advRes = evaluateReviewGate({
      record: makeTaskRecord(advancingRepo),
      policyOptions: {
        ...iso,
        ...advBaseline,
      },
    });
    expect(advRes.gateWeakening.detected).toBe(true);
    expect(advRes.reviewGate.human_approval_required).toBe(true);
    expect(
      advRes.gateWeakening.violations.some((v) =>
        v.includes("tests/midrun.test.ts")
      )
    ).toBe(true);

    // 3. Disappeared execution worktree fails closed instead of returning required=false
    const missingWorktreePath = path.join(makeTempDir("marshai-gone-"), "wt");
    const goneRes = evaluateReviewGate({
      record: makeTaskRecord(missingWorktreePath, {
        worktree: true,
        worktreePath: missingWorktreePath,
      }),
      policyOptions: {
        ...iso,
        baselineInGitRepo: true,
        baselineGitHead: advBaseline.baselineGitHead,
      },
    });
    expect(goneRes.reviewGate.required).toBe(true);
    expect(
      goneRes.reviewGate.reasons.some((r) => r.startsWith("worktree_unavailable:"))
    ).toBe(true);

    // 4. Isolated worktree baseline skips uncommitted caller tightening
    const callerRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.writeFileSync(
      path.join(callerRepo, ".marshai-gate.json"),
      JSON.stringify({ version: 1, alwaysRequireReview: true })
    );
    const isoBaseline = captureGateBaseline(callerRepo, iso, {
      isolatedWorktree: true,
    });
    expect(isoBaseline.baselineRepoPolicy).toBeUndefined();

    // 5. Committed in-repo symlink MARSHAI_GATE_POLICY pointing to committed enabled:false target produces no false weakening
    const committedSymRepo = initGitRepo({
      ".marshai/targets/off.json": JSON.stringify({ version: 1, enabled: false }),
    });
    fs.symlinkSync(
      "targets/off.json",
      path.join(committedSymRepo, ".marshai/link.json")
    );
    git(committedSymRepo, "add", ".marshai/link.json");
    git(
      committedSymRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit symlink policy"
    );
    const committedSymRes = evaluateReviewGate({
      record: makeTaskRecord(committedSymRepo),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: {
          MARSHAI_GATE_POLICY: path.join(committedSymRepo, ".marshai/link.json"),
        },
      },
    });
    expect(committedSymRes.gateWeakening.detected).toBe(false);
    expect(committedSymRes.reviewGate.human_approval_required).toBe(false);

    // 6. Tracked in-repo <MARSHAI_HOME>/gate-policy.json deleted before dispatch still triggers gate_weakening
    const repoHomeRepo = initGitRepo({
      ".marshai-home/gate-policy.json": JSON.stringify({
        version: 1,
        alwaysRequireReview: true,
      }),
    });
    const inRepoHome = path.join(repoHomeRepo, ".marshai-home");
    fs.unlinkSync(path.join(inRepoHome, "gate-policy.json"));
    const deletedHomeRes = evaluateReviewGate({
      record: makeTaskRecord(repoHomeRepo),
      policyOptions: {
        marshaiHome: inRepoHome,
        env: {},
      },
    });
    expect(deletedHomeRes.gateWeakening.detected).toBe(true);
    expect(deletedHomeRes.reviewGate.human_approval_required).toBe(true);

    // 7. Dangling symlink at <MARSHAI_HOME>/gate-policy.json fails closed with policy_load_error
    const brokenHome = makeTempDir("marshai-broken-home-");
    fs.symlinkSync(
      path.join(brokenHome, "missing-target.json"),
      path.join(brokenHome, "gate-policy.json")
    );
    const brokenHomeRepo = initGitRepo({ "src/app.ts": "export const ok = 1;\n" });
    const brokenHomeRes = evaluateReviewGate({
      record: makeTaskRecord(brokenHomeRepo),
      policyOptions: {
        marshaiHome: brokenHome,
        env: {},
      },
    });
    expect(brokenHomeRes.reviewGate.required).toBe(true);
    expect(brokenHomeRes.reviewGate.human_approval_required).toBe(true);
    expect(brokenHomeRes.reviewGate.reasons[0]).toContain("policy_load_error:");
  });

  it("enforces tenth-pass hardening for configured subdir symlinks, session-bound worktrees, git dir-symlink dot-dot targets, downstream overlays, and newly added/untracked skips", () => {
    const iso = isolatedPolicyOptions();

    // 1. MARSHAI_GATE_POLICY beneath tracked directory symlink (<repo>/current/gate.json): staged weaken is caught
    const dirTargetRepo = initGitRepo({
      "v1/gate.json": JSON.stringify({ version: 1, enabled: true }),
      "v2/gate.json": JSON.stringify({ version: 1, enabled: false }),
    });
    fs.symlinkSync("v1", path.join(dirTargetRepo, "current"));
    git(dirTargetRepo, "add", "current");
    git(
      dirTargetRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit current dir symlink"
    );
    const configuredUnderSym = path.join(dirTargetRepo, "current/gate.json");
    const dirTargetOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: configuredUnderSym },
    };
    const dirTargetBaseline = captureGateBaseline(dirTargetRepo, dirTargetOpts);
    fs.unlinkSync(path.join(dirTargetRepo, "current"));
    fs.symlinkSync("v2", path.join(dirTargetRepo, "current"));
    git(dirTargetRepo, "add", "current");
    fs.unlinkSync(path.join(dirTargetRepo, "current"));
    fs.symlinkSync("v1", path.join(dirTargetRepo, "current"));
    const stagedDirSymRes = evaluateReviewGate({
      record: makeTaskRecord(dirTargetRepo),
      policyOptions: { ...dirTargetOpts, ...dirTargetBaseline },
    });
    expect(stagedDirSymRes.gateWeakening.detected).toBe(true);
    expect(stagedDirSymRes.reviewGate.human_approval_required).toBe(true);

    // 2. Stale sibling & ambiguous concurrent worktrees fail unless sessionWorktreePath binds the exact worktree
    const multiWtCaller = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const staleWt = path.join(makeTempDir("marshai-stale-wt-"), "stale");
    git(multiWtCaller, "worktree", "add", "-b", "wt-stale", staleWt);
    const baselineWithStale = captureGateBaseline(multiWtCaller, iso, {
      isolatedWorktree: true,
    });
    const staleReport = evaluateReviewGate({
      record: makeTaskRecord(multiWtCaller, {
        worktree: true,
        worktreePath: staleWt,
      }),
      repoDir: staleWt,
      policyOptions: { ...iso, ...baselineWithStale },
    });
    expect(staleReport.reviewGate.required).toBe(true);
    expect(staleReport.reviewGate.reasons[0]).toContain("worktree_unavailable:");

    const siblingA = path.join(makeTempDir("marshai-sib-a-"), "wt-a");
    const siblingB = path.join(makeTempDir("marshai-sib-b-"), "wt-b");
    git(multiWtCaller, "worktree", "add", "-b", "wt-a", siblingA);
    git(multiWtCaller, "worktree", "add", "-b", "wt-b", siblingB);
    const ambiguousWt = evaluateReviewGate({
      record: makeTaskRecord(multiWtCaller, {
        worktree: true,
        worktreePath: siblingA,
      }),
      repoDir: siblingA,
      policyOptions: { ...iso, ...baselineWithStale },
    });
    expect(ambiguousWt.reviewGate.required).toBe(true);
    expect(ambiguousWt.reviewGate.reasons[0]).toContain("worktree_unavailable:");

    const boundMatch = evaluateReviewGate({
      record: makeTaskRecord(multiWtCaller, {
        worktree: true,
        worktreePath: siblingA,
      }),
      repoDir: siblingA,
      policyOptions: {
        ...iso,
        ...baselineWithStale,
        sessionWorktreePath: siblingA,
      },
    });
    expect(boundMatch.reviewGate.required).toBe(false);

    const boundMismatch = evaluateReviewGate({
      record: makeTaskRecord(multiWtCaller, {
        worktree: true,
        worktreePath: siblingA,
      }),
      repoDir: siblingA,
      policyOptions: {
        ...iso,
        ...baselineWithStale,
        sessionWorktreePath: siblingB,
      },
    });
    expect(boundMismatch.reviewGate.required).toBe(true);
    expect(boundMismatch.reviewGate.reasons[0]).toContain("worktree_unavailable:");

    // 3. Committed symlink using dir_link/../policy.json resolves through dir_link -> real_a/real_b without false weakening
    const gitDotDotRepo = initGitRepo({
      "policy.json": JSON.stringify({ version: 1, enabled: false }),
      "real_a/policy.json": JSON.stringify({ version: 1, enabled: true }),
      "real_a/real_b/keep.txt": "ok\n",
    });
    fs.symlinkSync("real_a/real_b", path.join(gitDotDotRepo, "dir_link"));
    fs.symlinkSync(
      "dir_link/../policy.json",
      path.join(gitDotDotRepo, "committed_link")
    );
    git(gitDotDotRepo, "add", "dir_link", "committed_link");
    git(
      gitDotDotRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit dir_link dot-dot target"
    );
    const gitDotDotOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: path.join(gitDotDotRepo, "committed_link") },
    };
    const gitDotDotRes = evaluateReviewGate({
      record: makeTaskRecord(gitDotDotRepo),
      policyOptions: {
        ...gitDotDotOpts,
        ...captureGateBaseline(gitDotDotRepo, gitDotDotOpts),
      },
    });
    expect(gitDotDotRes.gateWeakening.detected).toBe(false);
    expect(gitDotDotRes.reviewGate.human_approval_required).toBe(false);

    // 4. Downstream overlay named policies/default-gate.json (without enabled) is NOT misclassified as MarshAI bundle
    const overlayRepo = initGitRepo({
      "package.json": JSON.stringify({ name: "downstream-app", version: "1.0.0" }),
      "policies/default-gate.json": JSON.stringify({
        version: 1,
        extends: "default",
        ratchet: { testFilePatterns: ["tests/**/*.test.ts"] },
      }),
    });
    fs.writeFileSync(
      path.join(overlayRepo, "policies/default-gate.json"),
      JSON.stringify({
        version: 1,
        extends: "default",
        ratchet: {
          testFilePatterns: ["tests/**/*.test.ts", "spec/**/*.spec.ts"],
        },
      })
    );
    const overlayRatchet = evaluateMonotonicRatchet(overlayRepo, iso);
    expect(overlayRatchet.detected).toBe(false);
    expect(overlayRatchet.human_approval_required).toBe(false);

    // 5. Newly added staged test and untracked test containing it.skip both trigger gate_weakening
    const stagedSkipRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.mkdirSync(path.join(stagedSkipRepo, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(stagedSkipRepo, "tests/new-staged.test.ts"),
      'it.skip("skipped", () => { expect(1).toBe(1); });\n'
    );
    git(stagedSkipRepo, "add", "tests/new-staged.test.ts");
    const stagedSkipRatchet = evaluateMonotonicRatchet(stagedSkipRepo, iso);
    expect(stagedSkipRatchet.detected).toBe(true);
    expect(stagedSkipRatchet.human_approval_required).toBe(true);

    const untrackedSkipRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.mkdirSync(path.join(untrackedSkipRepo, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(untrackedSkipRepo, "tests/new-untracked.test.ts"),
      'test.skip("skipped untracked", () => { expect(1).toBe(1); });\n'
    );
    const untrackedSkipRatchet = evaluateMonotonicRatchet(untrackedSkipRepo, iso);
    expect(untrackedSkipRatchet.detected).toBe(true);
    expect(untrackedSkipRatchet.human_approval_required).toBe(true);
  });

  it("enforces eleventh-pass hardening for in-repo abs links, unborn empty-tree skips, string/comment literal exclusion, env dir-symlink dot-dot, and trailing-space worktree names", () => {
    const iso = isolatedPolicyOptions();

    // 1. Absolute symlink pointing back into same repo is inspected in the Git index rather than reusing working copy
    const absInRepo = initGitRepo({
      "policies/target.json": JSON.stringify({ version: 1, enabled: true }),
    });
    const absTarget = path.join(absInRepo, "policies/target.json");
    const absLink = path.join(absInRepo, "policy.json");
    fs.symlinkSync(absTarget, absLink);
    git(absInRepo, "add", "policy.json");
    git(
      absInRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit abs in-repo link"
    );
    fs.writeFileSync(absTarget, JSON.stringify({ version: 1, enabled: false }));
    git(absInRepo, "add", "policies/target.json");
    fs.writeFileSync(absTarget, JSON.stringify({ version: 1, enabled: true }));
    const absInRepoRes = evaluateReviewGate({
      record: makeTaskRecord(absInRepo),
      policyOptions: {
        marshaiHome: makeTempDir("marshai-iso-home-"),
        env: { MARSHAI_GATE_POLICY: absLink },
      },
    });
    expect(absInRepoRes.gateWeakening.detected).toBe(true);
    expect(absInRepoRes.reviewGate.human_approval_required).toBe(true);

    // 2. Unborn repo: staging AND committing an initial test file containing it.skip are both caught against empty tree
    const unbornSkipRepo = makeTempDir("marshai-unborn-skip-");
    git(unbornSkipRepo, "init");
    const unbornBaseline = captureGateBaseline(unbornSkipRepo, iso);
    fs.mkdirSync(path.join(unbornSkipRepo, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(unbornSkipRepo, "tests/init-skip.test.ts"),
      'it.skip("unborn staged", () => { expect(1).toBe(1); });\n'
    );
    git(unbornSkipRepo, "add", "tests/init-skip.test.ts");
    const unbornStagedRes = evaluateReviewGate({
      record: makeTaskRecord(unbornSkipRepo),
      policyOptions: { ...iso, ...unbornBaseline },
    });
    expect(unbornStagedRes.gateWeakening.detected).toBe(true);
    expect(unbornStagedRes.reviewGate.human_approval_required).toBe(true);

    git(
      unbornSkipRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "initial commit with skipped test"
    );
    const unbornCommittedRes = evaluateReviewGate({
      record: makeTaskRecord(unbornSkipRepo),
      policyOptions: { ...iso, ...unbornBaseline },
    });
    expect(unbornCommittedRes.gateWeakening.detected).toBe(true);
    expect(unbornCommittedRes.reviewGate.human_approval_required).toBe(true);

    // 3. String literals, template text, regexes, and comments containing it.skip do NOT trigger false gate_weakening
    const fixtureRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.mkdirSync(path.join(fixtureRepo, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(fixtureRepo, "tests/fixture-strings.test.ts"),
      [
        '// it.skip("in comment", () => {});',
        "const sample = 'it.skip(\"in single quotes\", () => {});';",
        'const tpl = `test.skip("in template") ${expect(1).toBe(1)}`;',
        "const rx = /it\\.skip\\(/;",
        'it("real test", () => { expect(sample).toContain("it.skip"); });',
        "",
      ].join("\n")
    );
    const untrackedFixtureRatchet = evaluateMonotonicRatchet(fixtureRepo, iso);
    expect(untrackedFixtureRatchet.detected).toBe(false);
    git(fixtureRepo, "add", "tests/fixture-strings.test.ts");
    const stagedFixtureRatchet = evaluateMonotonicRatchet(fixtureRepo, iso);
    expect(stagedFixtureRatchet.detected).toBe(false);

    // 4. Configured MARSHAI_GATE_POLICY with dir_link/../gate.json preserves traversal before resolving ..
    const cfgBase = makeTempDir("marshai-cfg-dotdot-");
    fs.mkdirSync(path.join(cfgBase, "real_a/real_b"), { recursive: true });
    fs.writeFileSync(
      path.join(cfgBase, "gate.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    fs.writeFileSync(
      path.join(cfgBase, "real_a/gate.json"),
      JSON.stringify({ version: 1, enabled: true })
    );
    fs.symlinkSync("real_a/real_b", path.join(cfgBase, "dir_link"));
    const cfgRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const cfgOpts: PolicyResolutionOptions = {
      marshaiHome: makeTempDir("marshai-iso-home-"),
      env: { MARSHAI_GATE_POLICY: `${cfgBase}/dir_link/../gate.json` },
    };
    const cfgBaseline = captureGateBaseline(cfgRepo, cfgOpts);
    expect(cfgBaseline.baselineUserPolicy?.config.enabled).toBe(true);
    fs.writeFileSync(
      path.join(cfgBase, "real_a/gate.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    const cfgWeakenedRes = evaluateReviewGate({
      record: makeTaskRecord(cfgRepo),
      policyOptions: { ...cfgOpts, ...cfgBaseline },
    });
    expect(cfgWeakenedRes.gateWeakening.detected).toBe(true);
    expect(cfgWeakenedRes.reviewGate.human_approval_required).toBe(true);

    // 5. Linked worktree path ending in trailing space binds accurately under --porcelain -z
    const spaceCaller = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const spaceBaseline = captureGateBaseline(spaceCaller, iso, {
      isolatedWorktree: true,
    });
    const spaceWt = path.join(makeTempDir("marshai-wt-space-"), "wt space ");
    git(spaceCaller, "worktree", "add", "-b", "wt-trailing-space", spaceWt);
    const spaceRes = evaluateReviewGate({
      record: makeTaskRecord(spaceCaller, {
        worktree: true,
        worktreePath: spaceWt,
      }),
      repoDir: spaceWt,
      policyOptions: { ...iso, ...spaceBaseline },
    });
    expect(spaceRes.reviewGate.required).toBe(false);
  });
});
