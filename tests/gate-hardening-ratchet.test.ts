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

function makeTempDir(prefix = "marshai-ratchet-"): string {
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
    taskId: "tsk_ratchet_hardening_test",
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

describe("gate & ratchet multi-pass hardening (commit range & lexer)", () => {
  it("enforces fourteenth-pass hardening for committed review ranges, Git worktree verification, deleted starting subdirs, staged custom test patterns, arrow regexes, YAML labels, and multi-digit exits", () => {
    const iso = isolatedPolicyOptions();

    // 1. Clean repo after committed changes retains base_commit, head_commit, and has_uncommitted_changes=false
    const commitRangeRepo = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const launchBaseline = captureGateBaseline(commitRangeRepo, iso);
    fs.writeFileSync(
      path.join(commitRangeRepo, "compose.yml"),
      "services:\n  app:\n    image: node:22\n"
    );
    git(commitRangeRepo, "add", "compose.yml");
    git(
      commitRangeRepo,
      "-c",
      "user.name=Executor",
      "-c",
      "user.email=exec@example.com",
      "commit",
      "-m",
      "commit protected compose"
    );
    const newHead = git(commitRangeRepo, "rev-parse", "HEAD").trim();
    const commitRangeRes = evaluateReviewGate({
      record: makeTaskRecord(commitRangeRepo),
      policyOptions: { ...iso, ...launchBaseline },
    });
    expect(commitRangeRes.reviewGate.required).toBe(true);
    expect(commitRangeRes.reviewGate.base_commit).toBe(
      launchBaseline.baselineGitHead
    );
    expect(commitRangeRes.reviewGate.head_commit).toBe(newHead);
    expect(commitRangeRes.reviewGate.has_uncommitted_changes).toBe(false);
    expect(commitRangeRes.reviewGate.recommended_action).toContain(
      `base: "${launchBaseline.baselineGitHead}"`
    );

    // 2. Non-Git worktree:true request with existing non-Git directory fails closed with worktree_unavailable
    const nonGitCaller = makeTempDir("marshai-nongit-caller-");
    const nonGitWt = makeTempDir("marshai-nongit-wt-");
    const nonGitWtRes = evaluateReviewGate({
      record: makeTaskRecord(nonGitCaller, {
        worktree: true,
        worktreePath: nonGitWt,
      }),
      repoDir: nonGitWt,
      policyOptions: iso,
    });
    expect(nonGitWtRes.reviewGate.required).toBe(true);
    expect(nonGitWtRes.reviewGate.policy_source).toBe("error:worktree_unavailable");

    // 3. In-place task started in a subdir retains baselineRepoRoot when that subdir is deleted
    const subdirRepo = initGitRepo({
      "tests/unit/a.test.ts": "expect(1).toBe(1);\n",
      "src/app.ts": "export const app = 1;\n",
    });
    const startingSubdir = path.join(subdirRepo, "tests/unit");
    const subdirBaseline = captureGateBaseline(startingSubdir, iso);
    fs.rmSync(startingSubdir, { recursive: true, force: true });
    const deletedSubdirRes = evaluateReviewGate({
      record: makeTaskRecord(startingSubdir),
      policyOptions: { ...iso, ...subdirBaseline },
    });
    expect(deletedSubdirRes.gateWeakening.detected).toBe(true);
    expect(deletedSubdirRes.reviewGate.human_approval_required).toBe(true);
    expect(deletedSubdirRes.reviewGate.policy_source).not.toBe(
      "error:worktree_unavailable"
    );

    // 4. Newly configured staged testFilePatterns apply to staged skipped tests under the new pattern
    const stagedPatternRepo = initGitRepo({
      "src/a.ts": "export const a = 1;\n",
    });
    fs.writeFileSync(
      path.join(stagedPatternRepo, ".marshai-gate.json"),
      JSON.stringify({
        version: 1,
        enabled: true,
        ratchet: { testFilePatterns: ["qa/**"] },
      })
    );
    fs.mkdirSync(path.join(stagedPatternRepo, "qa"), { recursive: true });
    fs.writeFileSync(
      path.join(stagedPatternRepo, "qa/smoke.ts"),
      'it.skip("skipped custom test", () => {\n  expect(1).toBe(1);\n});\n'
    );
    git(stagedPatternRepo, "add", ".marshai-gate.json", "qa/smoke.ts");
    const stagedPatternRes = evaluateMonotonicRatchet(stagedPatternRepo, iso);
    expect(stagedPatternRes.detected).toBe(true);
    expect(stagedPatternRes.human_approval_required).toBe(true);
    expect(
      stagedPatternRes.violations.some((v) =>
        v.includes("Added skipped/todo test(s) in qa/smoke.ts")
      )
    ).toBe(true);

    // 5. Arrow-function regex literal `() => /"/` does not swallow trailing expect() calls
    const arrowRegexRepo = initGitRepo({
      "tests/arrow-regex.test.ts": [
        'const quote = () => /"/;',
        "expect(quote().source).toBeTruthy();",
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(arrowRegexRepo, "tests/arrow-regex.test.ts"),
      ['const quote = () => /"/;', ""].join("\n")
    );
    const arrowRegexRes = evaluateMonotonicRatchet(arrowRegexRepo, iso);
    expect(arrowRegexRes.detected).toBe(true);
    expect(arrowRegexRes.human_approval_required).toBe(true);
    expect(
      arrowRegexRes.violations.some((v) => v.includes("Reduced assertion count"))
    ).toBe(true);

    // 6. Renaming YAML workflow display text (`name: Expect exit 1` -> `name: Expect failure`) does NOT trigger false check reduction
    const yamlLabelRepo = initGitRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  test:",
        "    steps:",
        "      - name: Expect exit 1",
        '        run: "exit 1"',
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(yamlLabelRepo, ".github/workflows/ci.yml"),
      [
        "jobs:",
        "  test:",
        "    steps:",
        "      - name: Expect failure",
        '        run: "exit 1"',
        "",
      ].join("\n")
    );
    const yamlLabelRes = evaluateMonotonicRatchet(yamlLabelRepo, iso);
    expect(yamlLabelRes.detected).toBe(false);
    expect(yamlLabelRes.human_approval_required).toBe(false);

    // 7. Multi-digit non-zero shell exit code (`exit 64`) counts as a gate check
    const multiExitRepo = initGitRepo({
      "scripts/verify.sh": [
        "#!/bin/sh",
        "check_input || exit 64",
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(multiExitRepo, "scripts/verify.sh"),
      ["#!/bin/sh", "echo ok", ""].join("\n")
    );
    const multiExitRes = evaluateMonotonicRatchet(multiExitRepo, iso);
    expect(multiExitRes.detected).toBe(true);
    expect(multiExitRes.human_approval_required).toBe(true);
    expect(
      multiExitRes.violations.some((v) =>
        v.includes("Reduced check/failure assertions in gate script")
      )
    ).toBe(true);
  });

  it("enforces fifteenth-pass hardening for non-Git session worktree binding, modified custom test patterns, nested subdir git init anchoring, rewound/unborn review guidance, and YAML shell string stripping", () => {
    const iso = isolatedPolicyOptions();

    // 1. Non-Git caller with worktree:true pointing to an unrelated existing Git repo fails without matching sessionWorktreePath
    const nonGitCaller = makeTempDir("marshai-nongit-wt-caller-");
    const arbitraryGitRepo = initGitRepo({ "src/x.ts": "export const x = 1;\n" });
    const unboundGitWtRes = evaluateReviewGate({
      record: makeTaskRecord(nonGitCaller, {
        worktree: true,
        worktreePath: arbitraryGitRepo,
      }),
      repoDir: arbitraryGitRepo,
      policyOptions: iso,
    });
    expect(unboundGitWtRes.reviewGate.required).toBe(true);
    expect(unboundGitWtRes.reviewGate.policy_source).toBe("error:worktree_unavailable");

    const otherGitRepo = initGitRepo({ "src/y.ts": "export const y = 1;\n" });
    const mismatchedNonGitCallerRes = evaluateReviewGate({
      record: makeTaskRecord(nonGitCaller, {
        worktree: true,
        worktreePath: arbitraryGitRepo,
      }),
      repoDir: arbitraryGitRepo,
      policyOptions: {
        ...iso,
        sessionWorktreePath: otherGitRepo,
      },
    });
    expect(mismatchedNonGitCallerRes.reviewGate.policy_source).toBe(
      "error:worktree_unavailable"
    );

    // 2. Adding qa/** to ratchet.testFilePatterns and adding it.skip in an ALREADY tracked qa/smoke.ts triggers gateWeakening
    const modCustomPatternRepo = initGitRepo({
      "qa/smoke.ts": 'it("works", () => {\n  expect(1).toBe(1);\n});\n',
    });
    fs.writeFileSync(
      path.join(modCustomPatternRepo, ".marshai-gate.json"),
      JSON.stringify({
        version: 1,
        enabled: true,
        ratchet: { testFilePatterns: ["qa/**"] },
      })
    );
    fs.writeFileSync(
      path.join(modCustomPatternRepo, "qa/smoke.ts"),
      'it.skip("works", () => {\n  expect(1).toBe(1);\n});\n'
    );
    git(
      modCustomPatternRepo,
      "add",
      ".marshai-gate.json",
      "qa/smoke.ts"
    );
    const modCustomRes = evaluateMonotonicRatchet(modCustomPatternRepo, iso);
    expect(modCustomRes.detected).toBe(true);
    expect(modCustomRes.human_approval_required).toBe(true);
    expect(
      modCustomRes.violations.some((v) =>
        v.includes("Added skipped/todo test(s) in qa/smoke.ts")
      )
    ).toBe(true);

    // 3. In-place task launched in a subdir stays anchored to baselineRepoRoot even if executor runs `git init` in the subdir
    const nestedInitRepo = initGitRepo({
      "sub/work.ts": "export const w = 1;\n",
      "tests/root.test.ts": "expect(1).toBe(1);\n",
    });
    const subdirCwd = path.join(nestedInitRepo, "sub");
    const subdirAnchorBaseline = captureGateBaseline(subdirCwd, iso);
    git(subdirCwd, "init");
    fs.unlinkSync(path.join(nestedInitRepo, "tests/root.test.ts"));
    const nestedInitRes = evaluateReviewGate({
      record: makeTaskRecord(subdirCwd),
      policyOptions: { ...iso, ...subdirAnchorBaseline },
    });
    expect(nestedInitRes.gateWeakening.detected).toBe(true);
    expect(nestedInitRes.reviewGate.human_approval_required).toBe(true);
    expect(
      nestedInitRes.gateWeakening.violations.some((v) =>
        v.includes("Deleted test file: tests/root.test.ts")
      )
    ).toBe(true);

    // 4. Resetting HEAD backward recommends explicit two-endpoint diff instead of 3-dot `base`
    const rewindRepo = initGitRepo({ "compose.yml": "services: {}\n" });
    fs.writeFileSync(
      path.join(rewindRepo, "src.ts"),
      "export const v = 2;\n"
    );
    git(rewindRepo, "add", "src.ts");
    git(
      rewindRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "second"
    );
    const rewindBaseline = captureGateBaseline(rewindRepo, iso);
    const prevHead = git(rewindRepo, "rev-parse", "HEAD~1").trim();
    git(rewindRepo, "reset", "--hard", "HEAD~1");
    const rewindRes = evaluateReviewGate({
      record: makeTaskRecord(rewindRepo),
      policyOptions: { ...iso, ...rewindBaseline },
    });
    expect(rewindRes.reviewGate.required).toBe(true);
    expect(rewindRes.reviewGate.recommended_action).toContain(
      `git diff ${rewindBaseline.baselineGitHead} ${prevHead}`
    );

    // 5. Unborn repo creating 2 commits recommends empty-tree full history diff
    const unbornRepo = makeTempDir("marshai-unborn-multi-");
    git(unbornRepo, "init");
    const unbornBaseline = captureGateBaseline(unbornRepo, iso);
    fs.writeFileSync(path.join(unbornRepo, "a.ts"), "export const a = 1;\n");
    git(unbornRepo, "add", "a.ts");
    git(
      unbornRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "c1"
    );
    fs.writeFileSync(path.join(unbornRepo, "b.ts"), "export const b = 2;\n");
    git(unbornRepo, "add", "b.ts");
    git(
      unbornRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "c2"
    );
    const finalUnbornHead = git(unbornRepo, "rev-parse", "HEAD").trim();
    const emptyTreeSha = git(
      unbornRepo,
      "hash-object",
      "-t",
      "tree",
      "/dev/null"
    ).trim();
    const unbornRes = evaluateReviewGate({
      record: makeTaskRecord(unbornRepo),
      policyOptions: { ...iso, ...unbornBaseline },
    });
    expect(unbornRes.reviewGate.required).toBe(true);
    expect(unbornRes.reviewGate.recommended_action).toContain(
      `git diff ${emptyTreeSha} ${finalUnbornHead}`
    );

    // 6. YAML workflow rewording quoted shell diagnostic (`echo 'expected exit 1'`) produces no false weakening,
    // while removing `exit 64` from quoted `run: "check || exit 64"` still detects weakening
    const yamlDiagRepo = initGitRepo({
      ".github/workflows/ci.yml": [
        "jobs:",
        "  test:",
        "    steps:",
        "      - name: Print hint",
        "        run: echo 'expected exit 1'",
        '      - run: "check || exit 64"',
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(yamlDiagRepo, ".github/workflows/ci.yml"),
      [
        "jobs:",
        "  test:",
        "    steps:",
        "      - name: Print hint",
        "        run: echo 'failed'",
        '      - run: "check || exit 64"',
        "",
      ].join("\n")
    );
    const yamlDiagClean = evaluateMonotonicRatchet(yamlDiagRepo, iso);
    expect(yamlDiagClean.detected).toBe(false);
    expect(yamlDiagClean.human_approval_required).toBe(false);

    fs.writeFileSync(
      path.join(yamlDiagRepo, ".github/workflows/ci.yml"),
      [
        "jobs:",
        "  test:",
        "    steps:",
        "      - name: Print hint",
        "        run: echo 'failed'",
        '      - run: "check"',
        "",
      ].join("\n")
    );
    const yamlDiagWeak = evaluateMonotonicRatchet(yamlDiagRepo, iso);
    expect(yamlDiagWeak.detected).toBe(true);
    expect(yamlDiagWeak.human_approval_required).toBe(true);
  });

  it("enforces sixteenth-pass hardening for CI verify commands, launch worktree inventory requirement, Git copy new_files, and missing batch blobs", () => {
    const iso = isolatedPolicyOptions();

    // 1. Removing `run: pnpm verify` from this repository's `.github/workflows/ci.yml` triggers gateWeakening
    const realCiYml = fs.readFileSync(
      path.resolve(__dirname, "../.github/workflows/ci.yml"),
      "utf8"
    );
    const ciRepo = initGitRepo({
      ".github/workflows/ci.yml": realCiYml,
    });
    fs.writeFileSync(
      path.join(ciRepo, ".github/workflows/ci.yml"),
      realCiYml.replace(/run:\s*pnpm verify/g, "run: echo ok")
    );
    const ciWeakRes = evaluateMonotonicRatchet(ciRepo, iso);
    expect(ciWeakRes.detected).toBe(true);
    expect(ciWeakRes.human_approval_required).toBe(true);
    expect(
      ciWeakRes.violations.some((v) =>
        v.includes("Reduced check/failure assertions in gate script")
      )
    ).toBe(true);

    // 2. Sole linked worktree on kind="run" without sessionWorktreePath or baselineWorktreePaths fails as worktree_unavailable
    const noInvCaller = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const noInvWt = path.join(makeTempDir("marshai-noinv-wt-"), "wt");
    git(noInvCaller, "worktree", "add", "-b", "wt-no-inv", noInvWt);
    const noInvRes = evaluateReviewGate({
      record: makeTaskRecord(noInvCaller, {
        kind: "run",
        worktree: true,
        worktreePath: noInvWt,
      }),
      repoDir: noInvWt,
      policyOptions: iso,
    });
    expect(noInvRes.reviewGate.required).toBe(true);
    expect(noInvRes.reviewGate.policy_source).toBe("error:worktree_unavailable");

    // 3. Committed Git copy (C100 under diff.renames=copies) includes copy destination in new_files and triggers review_gate
    const sourceText = Array.from({ length: 12 }, (_, idx) => `export const line${idx} = ${idx};`).join("\n") + "\n";
    const copyRepo = initGitRepo({
      "src/orig.ts": sourceText,
    });
    git(copyRepo, "config", "diff.renames", "copies");
    const copyBaseline = captureGateBaseline(copyRepo, iso);
    fs.writeFileSync(path.join(copyRepo, "src/copied.ts"), sourceText);
    fs.writeFileSync(path.join(copyRepo, "src/orig.ts"), sourceText + "// touched\n");
    git(copyRepo, "add", "src/orig.ts", "src/copied.ts");
    git(
      copyRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "copy orig to copied"
    );
    const copyRes = evaluateReviewGate({
      record: makeTaskRecord(copyRepo),
      policyOptions: { ...iso, ...copyBaseline },
    });
    expect(copyRes.reviewGate.required).toBe(true);
    expect(
      copyRes.reviewGate.reasons.some(
        (r) => r.startsWith("new_files:") && r.includes("src/copied.ts")
      )
    ).toBe(true);

    // 4. Missing referenced Git blob object in object DB reports an unreadable ratchet error rather than silently skipping
    const corruptOidRepo = initGitRepo({
      "tests/target.test.ts": "expect(1).toBe(1);\n",
    });
    const corruptBaseline = captureGateBaseline(corruptOidRepo, iso);
    const baseBlobOid = git(
      corruptOidRepo,
      "rev-parse",
      "HEAD:tests/target.test.ts"
    ).trim();
    fs.writeFileSync(
      path.join(corruptOidRepo, "tests/target.test.ts"),
      "expect(1).toBe(1);\nexpect(2).toBe(2);\n"
    );
    git(corruptOidRepo, "add", "tests/target.test.ts");
    git(
      corruptOidRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "modify test in c2"
    );
    const looseObjPath = path.join(
      corruptOidRepo,
      ".git/objects",
      baseBlobOid.slice(0, 2),
      baseBlobOid.slice(2)
    );
    expect(fs.existsSync(looseObjPath)).toBe(true);
    fs.chmodSync(looseObjPath, 0o644);
    fs.unlinkSync(looseObjPath);
    const missingBlobRes = evaluateMonotonicRatchet(corruptOidRepo, {
      ...iso,
      ...corruptBaseline,
    });
    expect(missingBlobRes.detected).toBe(true);
    expect(missingBlobRes.human_approval_required).toBe(true);
    expect(
      missingBlobRes.violations.some((v) =>
        v.includes("is missing from object database")
      )
    ).toBe(true);
  });

  it("enforces seventeenth-pass hardening for pre-existing worktree launch HEAD binding, generic TS constructors in JSX, shell gate commands, target-policy renames, and disjoint staged/working changed lines", () => {
    const iso = isolatedPolicyOptions();

    // 1. Pre-existing diverged linked worktree selected by sessionWorktreePath uses its own launch HEAD
    const divCaller = initGitRepo({ "src/base.ts": "export const base = 1;\n" });
    const preWt = path.join(makeTempDir("marshai-div-wt-"), "wt");
    git(divCaller, "worktree", "add", "-b", "wt-div", preWt);
    fs.mkdirSync(path.join(preWt, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(preWt, "tests/wt-only.test.ts"),
      'it("wt", () => {\n  expect(1).toBe(1);\n});\n'
    );
    git(preWt, "add", "tests/wt-only.test.ts");
    git(
      preWt,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "worktree-only commit"
    );
    const wtLaunchHead = git(preWt, "rev-parse", "HEAD").trim();

    // Advance caller checkout independently so callerHead !== wtLaunchHead
    fs.writeFileSync(path.join(divCaller, "src/caller-only.ts"), "export const c = 2;\n");
    git(divCaller, "add", "src/caller-only.ts");
    git(
      divCaller,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "caller-only commit"
    );
    const divBaseline = captureGateBaseline(divCaller, iso, {
      isolatedWorktree: true,
    });

    // Unchanged diverged worktree reports wtLaunchHead as base_commit and requires no review
    const cleanDivRes = evaluateReviewGate({
      record: makeTaskRecord(divCaller, {
        kind: "run",
        worktree: true,
        worktreePath: preWt,
      }),
      repoDir: preWt,
      policyOptions: {
        ...iso,
        ...divBaseline,
        sessionWorktreePath: preWt,
      },
    });
    expect(cleanDivRes.reviewGate.base_commit).toBe(wtLaunchHead);
    expect(cleanDivRes.reviewGate.required).toBe(false);

    // Omitting baselineWorktreeHeads for a pre-existing worktree fails closed as worktree_unavailable
    const { baselineWorktreeHeads: _omittedHeads, ...baselineWithoutHeads } =
      divBaseline;
    const missingHeadsRes = evaluateReviewGate({
      record: makeTaskRecord(divCaller, {
        kind: "run",
        worktree: true,
        worktreePath: preWt,
      }),
      repoDir: preWt,
      policyOptions: {
        ...iso,
        ...baselineWithoutHeads,
        sessionWorktreePath: preWt,
      },
    });
    expect(missingHeadsRes.reviewGate.policy_source).toBe(
      "error:worktree_unavailable"
    );

    // Deleting tests/wt-only.test.ts and committing in preWt still trips ratchet via wtLaunchHead baseline
    git(preWt, "rm", "tests/wt-only.test.ts");
    git(
      preWt,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "delete wt test"
    );
    const delWtTestRes = evaluateReviewGate({
      record: makeTaskRecord(divCaller, {
        kind: "run",
        worktree: true,
        worktreePath: preWt,
      }),
      repoDir: preWt,
      policyOptions: {
        ...iso,
        ...divBaseline,
        sessionWorktreePath: preWt,
      },
    });
    expect(delWtTestRes.gateWeakening.detected).toBe(true);
    expect(delWtTestRes.reviewGate.human_approval_required).toBe(true);
    expect(delWtTestRes.reviewGate.base_commit).toBe(wtLaunchHead);

    // 2. Generic constructor like new Set<string>() in .tsx test does not trigger JSX state and drop subsequent assertions
    const tsxGenericRepo = initGitRepo({
      "tests/generic.test.tsx": [
        'it("handles generic sets", () => {',
        "  const items = new Set<string>();",
        "  expect(items.size).toBe(0);",
        "});",
        "",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(tsxGenericRepo, "tests/generic.test.tsx"),
      [
        'it("handles generic sets", () => {',
        "  const items = new Set<string>();",
        "  const other = new Map<string, number>();",
        "  expect(items.size).toBe(0);",
        "});",
        "",
      ].join("\n")
    );
    expect(evaluateMonotonicRatchet(tsxGenericRepo, iso).detected).toBe(false);
    fs.writeFileSync(
      path.join(tsxGenericRepo, "tests/generic.test.tsx"),
      [
        'it("handles generic sets", () => {',
        "  const items = new Set<string>();",
        "});",
        "",
      ].join("\n")
    );
    const tsxDropRes = evaluateMonotonicRatchet(tsxGenericRepo, iso);
    expect(tsxDropRes.detected).toBe(true);
    expect(tsxDropRes.human_approval_required).toBe(true);

    // 3. Protected shell gate script counts verification commands (removing `pnpm test` triggers gateWeakening)
    const shGateRepo = initGitRepo({
      "scripts/verify.sh": "#!/usr/bin/env bash\nset -euo pipefail\npnpm test\n",
    });
    fs.writeFileSync(
      path.join(shGateRepo, "scripts/verify.sh"),
      "#!/usr/bin/env bash\nset -euo pipefail\necho skipped\n"
    );
    const shWeakRes = evaluateMonotonicRatchet(shGateRepo, iso);
    expect(shWeakRes.detected).toBe(true);
    expect(shWeakRes.human_approval_required).toBe(true);
    expect(
      shWeakRes.violations.some((v) =>
        v.includes("Reduced check/failure assertions in gate script")
      )
    ).toBe(true);

    // 4. Extending ratchet patterns and renaming unchanged test/gate into newly protected folder is allowed; dropping assertions is still caught
    const renameExtendRepo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({
        version: 1,
        ratchet: {
          testFilePatterns: ["tests/**"],
          gateScriptPatterns: ["scripts/**"],
        },
      }),
      "tests/moved.test.ts": 'it("stays", () => {\n  expect(1).toBe(1);\n});\n',
      "scripts/verify.sh": "#!/usr/bin/env bash\npnpm test\n",
    });
    fs.mkdirSync(path.join(renameExtendRepo, "qa"), { recursive: true });
    fs.mkdirSync(path.join(renameExtendRepo, "ci"), { recursive: true });
    fs.writeFileSync(
      path.join(renameExtendRepo, ".marshai-gate.json"),
      JSON.stringify({
        version: 1,
        ratchet: {
          testFilePatterns: ["tests/**", "qa/**"],
          gateScriptPatterns: ["scripts/**", "ci/**"],
        },
      })
    );
    git(renameExtendRepo, "add", ".marshai-gate.json");
    git(renameExtendRepo, "mv", "tests/moved.test.ts", "qa/moved.test.ts");
    git(renameExtendRepo, "mv", "scripts/verify.sh", "ci/verify.sh");
    const safeRenameRes = evaluateMonotonicRatchet(renameExtendRepo, iso);
    expect(safeRenameRes.detected).toBe(false);

    fs.writeFileSync(
      path.join(renameExtendRepo, "qa/moved.test.ts"),
      'it("stays", () => {});\n'
    );
    const weakenAfterRename = evaluateMonotonicRatchet(renameExtendRepo, iso);
    expect(weakenAfterRename.detected).toBe(true);
    expect(weakenAfterRename.human_approval_required).toBe(true);

    // 5. Disjoint staged (80 lines in file A, reverted in WT) + unstaged (80 lines in file B) exceeds 120-line threshold (160 total)
    const linesA = Array.from({ length: 80 }, (_, idx) => `export const a${idx} = ${idx};`).join("\n") + "\n";
    const linesB = Array.from({ length: 80 }, (_, idx) => `export const b${idx} = ${idx};`).join("\n") + "\n";
    const disjointRepo = initGitRepo({
      "src/a.ts": "export const initA = 0;\n",
      "src/b.ts": "export const initB = 0;\n",
    });
    const disjointBaseline = captureGateBaseline(disjointRepo, iso);
    fs.writeFileSync(path.join(disjointRepo, "src/a.ts"), linesA);
    git(disjointRepo, "add", "src/a.ts");
    // Revert working tree copy of src/a.ts back to HEAD while keeping it staged
    git(disjointRepo, "checkout", "--", "src/a.ts");
    // Staged-only 80 lines in src/a.ts is still under 120-line threshold
    const underLimitRes = evaluateReviewGate({
      record: makeTaskRecord(disjointRepo),
      policyOptions: { ...iso, ...disjointBaseline },
    });
    expect(underLimitRes.reviewGate.required).toBe(false);

    // Add 80 unstaged lines in src/b.ts -> 81 staged (80+1) + 81 unstaged (80+1) = 162 changed lines > 120
    fs.writeFileSync(path.join(disjointRepo, "src/b.ts"), linesB);
    const disjointGateRes = evaluateReviewGate({
      record: makeTaskRecord(disjointRepo),
      policyOptions: { ...iso, ...disjointBaseline },
    });
    expect(disjointGateRes.reviewGate.required).toBe(true);
    expect(
      disjointGateRes.reviewGate.reasons.some(
        (r) => r.includes("162 changed lines exceeds threshold (120)")
      )
    ).toBe(true);

    // Non-reverted staged+working edits on src/a.ts (81 lines) + 0 on src/b.ts stays under 120 (no double-counting)
    git(disjointRepo, "checkout", "--", "src/b.ts");
    fs.writeFileSync(path.join(disjointRepo, "src/a.ts"), linesA);
    const nonDoubleCountRes = evaluateReviewGate({
      record: makeTaskRecord(disjointRepo),
      policyOptions: { ...iso, ...disjointBaseline },
    });
    expect(nonDoubleCountRes.reviewGate.required).toBe(false);
  });
});
