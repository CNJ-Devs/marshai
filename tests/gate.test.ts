import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateMonotonicRatchet,
  evaluateReviewGate,
  extractGateProposals,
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
    taskId: "tsk_gate_test",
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

describe("deterministic review_gate & monotonic ratchet", () => {
  it("exempts small normal source edits within thresholds", () => {
    const repo = initGitRepo({
      "src/app.ts": "export const value = 1;\n",
      "tests/app.test.ts":
        'import { expect, it } from "vitest";\nit("ok", () => { expect(1).toBe(1); });\n',
    });

    fs.writeFileSync(path.join(repo, "src/app.ts"), "export const value = 2;\n");

    const { reviewGate, gateWeakening } = evaluateReviewGate({
      record: makeTaskRecord(repo, {
        result: {
          status: "completed",
          summary: "Updated constant",
          changed_files: ["src/app.ts"],
          commands_run: [],
          blockers: [],
          next_steps: [],
        },
      }),
      policyOptions: isolatedPolicyOptions(),
    });

    expect(reviewGate.required).toBe(false);
    expect(reviewGate.human_approval_required).toBe(false);
    expect(reviewGate.reasons).toEqual([]);
    expect(gateWeakening.detected).toBe(false);
  });

  it("triggers review_gate on protected paths, new files, anti-bypass patterns, blast radius, and execution signals", () => {
    // 1. Protected path (workflow)
    const repoProtected = initGitRepo({
      ".github/workflows/ci.yml": "name: CI\n",
      "src/a.ts": "export const a = 1;\n",
    });
    fs.writeFileSync(
      path.join(repoProtected, ".github/workflows/ci.yml"),
      "name: CI\n# updated\n"
    );
    const protectedRes = evaluateReviewGate({
      record: makeTaskRecord(repoProtected),
      policyOptions: isolatedPolicyOptions(),
    });
    expect(protectedRes.reviewGate.required).toBe(true);
    expect(
      protectedRes.reviewGate.reasons.some((r) =>
        r.startsWith("protected_paths:")
      )
    ).toBe(true);

    // 2. Newly added untracked file + anti-bypass pattern
    const repoNewAndBypass = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.writeFileSync(
      path.join(repoNewAndBypass, "src/b.ts"),
      "// @ts-ignore temporary\nexport const b = 2;\n"
    );
    const bypassRes = evaluateReviewGate({
      record: makeTaskRecord(repoNewAndBypass),
      policyOptions: isolatedPolicyOptions(),
    });
    expect(bypassRes.reviewGate.required).toBe(true);
    expect(
      bypassRes.reviewGate.reasons.some((r) => r.startsWith("new_files:"))
    ).toBe(true);
    expect(
      bypassRes.reviewGate.reasons.some((r) =>
        r.startsWith("anti_bypass_pattern:")
      )
    ).toBe(true);

    // 3. Blast radius exceeded (>5 files and deleted file)
    const repoBlast = initGitRepo({
      "src/f1.ts": "1\n",
      "src/f2.ts": "2\n",
      "src/f3.ts": "3\n",
      "src/f4.ts": "4\n",
      "src/f5.ts": "5\n",
      "src/f6.ts": "6\n",
      "src/obsolete.ts": "bye\n",
    });
    for (let i = 1; i <= 6; i += 1) {
      fs.writeFileSync(path.join(repoBlast, `src/f${i}.ts`), `changed ${i}\n`);
    }
    fs.rmSync(path.join(repoBlast, "src/obsolete.ts"));
    const blastRes = evaluateReviewGate({
      record: makeTaskRecord(repoBlast),
      policyOptions: isolatedPolicyOptions(),
    });
    expect(blastRes.reviewGate.required).toBe(true);
    expect(
      blastRes.reviewGate.reasons.some((r) => r.includes("exceeds threshold"))
    ).toBe(true);
    expect(
      blastRes.reviewGate.reasons.some((r) => r.includes("deleted or renamed"))
    ).toBe(true);

    // 4. Execution signals (resume + partial + blockers)
    const repoSignal = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    const signalRes = evaluateReviewGate({
      record: makeTaskRecord(repoSignal, {
        kind: "resume",
        result: {
          status: "partial",
          summary: "Partial",
          changed_files: [],
          commands_run: [],
          blockers: ["Need decision"],
          next_steps: [],
        },
      }),
      policyOptions: isolatedPolicyOptions(),
    });
    expect(signalRes.reviewGate.required).toBe(true);
    expect(
      signalRes.reviewGate.reasons.some((r) => r.includes("marshai_resume"))
    ).toBe(true);
    expect(
      signalRes.reviewGate.reasons.some((r) => r.includes("result.status=partial"))
    ).toBe(true);
    expect(
      signalRes.reviewGate.reasons.some((r) => r.includes("1 unresolved blocker"))
    ).toBe(true);
  });

  it("enforces .marshai-gate.json alwaysRequireReview on small edits", () => {
    const repo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({
        version: 1,
        alwaysRequireReview: true,
      }),
      "src/app.ts": "export const x = 1;\n",
    });

    fs.writeFileSync(path.join(repo, "src/app.ts"), "export const x = 2;\n");

    const { reviewGate } = evaluateReviewGate({
      record: makeTaskRecord(repo),
      policyOptions: isolatedPolicyOptions(),
    });
    expect(reviewGate.required).toBe(true);
    expect(
      reviewGate.reasons.some((r) => r.startsWith("always_require_review:"))
    ).toBe(true);
  });

  it("enforces monotonic ratchet: allows tightening and blocks any relaxation or assertion removal", () => {
    const repo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({
        version: 1,
        alwaysRequireReview: true,
        protectedPaths: ["src/auth.ts"],
        antiBypassPatterns: ["danger-full-access"],
        blastRadius: { maxFiles: 3, maxChangedLines: 50 },
      }),
      "tests/app.test.ts": [
        'import { expect, it } from "vitest";',
        'it("first", () => { expect(1).toBe(1); expect(2).toBe(2); });',
      ].join("\n"),
    });

    // Tightening: adding protectedPath, tightening maxFiles 3 -> 2, adding assertion -> allowed!
    fs.writeFileSync(
      path.join(repo, ".marshai-gate.json"),
      JSON.stringify({
        version: 1,
        alwaysRequireReview: true,
        protectedPaths: ["src/auth.ts", "src/payments.ts"],
        antiBypassPatterns: ["danger-full-access"],
        blastRadius: { maxFiles: 2, maxChangedLines: 50 },
      })
    );
    fs.writeFileSync(
      path.join(repo, "tests/app.test.ts"),
      [
        'import { expect, it } from "vitest";',
        'it("first", () => { expect(1).toBe(1); expect(2).toBe(2); expect(3).toBe(3); });',
      ].join("\n")
    );
    expect(evaluateMonotonicRatchet(repo, isolatedPolicyOptions())).toEqual({
      detected: false,
      human_approval_required: false,
      violations: [],
    });

    // Relaxing: dropping protectedPath, raising maxFiles, adding it.skip & removing assertions -> flagged!
    fs.writeFileSync(
      path.join(repo, ".marshai-gate.json"),
      JSON.stringify({
        version: 1,
        alwaysRequireReview: false,
        protectedPaths: [],
        antiBypassPatterns: [],
        blastRadius: { maxFiles: 10, maxChangedLines: 500 },
      })
    );
    fs.writeFileSync(
      path.join(repo, "tests/app.test.ts"),
      [
        'import { expect, it } from "vitest";',
        'it.skip("first", () => { expect(1).toBe(1); });',
      ].join("\n")
    );

    const relaxed = evaluateReviewGate({
      record: makeTaskRecord(repo),
      policyOptions: isolatedPolicyOptions(),
    });
    expect(relaxed.gateWeakening.detected).toBe(true);
    expect(relaxed.gateWeakening.human_approval_required).toBe(true);
    expect(relaxed.reviewGate.required).toBe(true);
    expect(relaxed.reviewGate.human_approval_required).toBe(true);
    expect(relaxed.reviewGate.recommended_action).toContain("STOP: gate_weakening");
    expect(relaxed.gateWeakening.violations.join("\n")).toContain(
      "lowered effective alwaysRequireReview"
    );
    expect(relaxed.gateWeakening.violations.join("\n")).toContain(
      'removed protectedPaths entry "src/auth.ts"'
    );
    expect(relaxed.gateWeakening.violations.join("\n")).toContain(
      "relaxed blastRadius.maxFiles"
    );
    expect(relaxed.gateWeakening.violations.join("\n")).toContain(
      "Reduced assertion count"
    );
    expect(relaxed.gateWeakening.violations.join("\n")).toContain(
      "Added skipped/todo test(s)"
    );
  });

  it("extracts passive GATE_PROPOSAL items from review next_steps", () => {
    const proposals = extractGateProposals({
      status: "completed",
      summary: "Review complete",
      changed_files: [],
      commands_run: [],
      blockers: [],
      next_steps: [
        "Run pnpm verify",
        "GATE_PROPOSAL: Add scripts/deploy.sh to protectedPaths",
        "gate_proposal:   Block eval( in antiBypassPatterns  ",
      ],
    });

    expect(proposals).toEqual([
      "Add scripts/deploy.sh to protectedPaths",
      "Block eval( in antiBypassPatterns",
    ]);
  });

  it("enforces policy precedence (repo > user > bundled > disable) and covers compose/sql/migration/backup/restore paths", () => {
    // 1. Bundled external default policy catches compose v2, *.sql, *migration*, *backup*, *restore*
    const repoInfraData = initGitRepo({
      "compose.yml": "services: {}\n",
      "compose.prod.yaml": "services: {}\n",
      "db/migrations/001_init.sql": "SELECT 1;\n",
      "ops/backup-db.sh": "#!/bin/sh\n",
      "ops/restore.sh": "#!/bin/sh\n",
      "src/app.ts": "export const x = 1;\n",
    });

    for (const rel of [
      "compose.yml",
      "compose.prod.yaml",
      "db/migrations/001_init.sql",
      "ops/backup-db.sh",
      "ops/restore.sh",
    ]) {
      const target = path.join(repoInfraData, rel);
      fs.writeFileSync(target, `${fs.readFileSync(target, "utf8")}# mod\n`);
      const res = evaluateReviewGate({
        record: makeTaskRecord(repoInfraData, {
          result: {
            status: "completed",
            summary: "Modified sensitive file",
            changed_files: [rel],
            commands_run: [],
            blockers: [],
            next_steps: [],
          },
        }),
        policyOptions: isolatedPolicyOptions(),
      });
      expect(res.reviewGate.required).toBe(true);
      expect(
        res.reviewGate.reasons.some((r) => r.startsWith(`protected_paths:`))
      ).toBe(true);
      git(repoInfraData, "checkout", "--", rel);
    }

    // 2. Precedence: user gate-policy.json extends bundled, repo .marshai-gate.json overrides user, MARSHAI_GATE_POLICY=off disables
    const marshaiHome = makeTempDir("marshai-policy-home-");
    fs.writeFileSync(
      path.join(marshaiHome, "gate-policy.json"),
      JSON.stringify({
        version: 1,
        protectedPaths: ["src/user-guarded.ts"],
        blastRadius: { maxFiles: 4, maxChangedLines: 80 },
      })
    );

    const repoPrecedence = initGitRepo({
      "src/user-guarded.ts": "export const u = 1;\n",
      "src/normal.ts": "export const n = 1;\n",
    });
    fs.writeFileSync(
      path.join(repoPrecedence, "src/user-guarded.ts"),
      "export const u = 2;\n"
    );

    const userTriggered = evaluateReviewGate({
      record: makeTaskRecord(repoPrecedence),
      policyOptions: { marshaiHome, env: {} },
    });
    expect(userTriggered.reviewGate.required).toBe(true);
    expect(userTriggered.reviewGate.policy_source).toContain("user:");

    // Repo override via committed .marshai-gate.json (with extends: "none") replaces inherited protectedPaths
    fs.writeFileSync(
      path.join(repoPrecedence, ".marshai-gate.json"),
      JSON.stringify({
        version: 1,
        extends: "none",
        protectedPaths: ["src/repo-only.ts"],
      })
    );
    git(repoPrecedence, "add", ".marshai-gate.json");
    git(
      repoPrecedence,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "commit repo gate override"
    );

    const repoReplaced = evaluateReviewGate({
      record: makeTaskRecord(repoPrecedence),
      policyOptions: { marshaiHome, env: {} },
    });
    expect(repoReplaced.reviewGate.policy_source).toBe("repo:.marshai-gate.json");
    expect(repoReplaced.reviewGate.required).toBe(false);

    // Explicit disable via env MARSHAI_GATE_POLICY=off (when no repo .marshai-gate.json exists)
    const repoDisable = initGitRepo({
      ".github/workflows/ci.yml": "name: CI\n",
    });
    fs.writeFileSync(
      path.join(repoDisable, ".github/workflows/ci.yml"),
      "name: CI\n# edited\n"
    );
    const disabledRes = evaluateReviewGate({
      record: makeTaskRecord(repoDisable),
      policyOptions: { marshaiHome, env: { MARSHAI_GATE_POLICY: "off" } },
    });
    expect(disabledRes.reviewGate.disabled).toBe(true);
    expect(disabledRes.reviewGate.required).toBe(false);
  });

  it("catches renamed test files, gate-script assertion shrinkage, and sneaky enabled=false in ratchet", () => {
    // 1. Rename test file outside test boundary -> flagged
    const repoRenameOut = initGitRepo({
      "src/keep.ts": "export const k = 1;\n",
      "tests/auth.test.ts":
        'import { expect, it } from "vitest";\nit("a", () => { expect(1).toBe(1); });\n',
    });
    git(repoRenameOut, "mv", "tests/auth.test.ts", "src/not-a-test.ts");
    const renameOutRatchet = evaluateMonotonicRatchet(
      repoRenameOut,
      isolatedPolicyOptions()
    );
    expect(renameOutRatchet.detected).toBe(true);
    expect(renameOutRatchet.violations.join("\n")).toContain(
      "Renamed test file outside test boundaries"
    );

    // 2. Rename test file within test boundary while shrinking assertions -> flagged; equal assertions -> allowed
    const repoRenameKeep = initGitRepo({
      "tests/old.test.ts": [
        'import { describe, expect, it } from "vitest";',
        "",
        'describe("renamed suite", () => {',
        "  const first = 1;",
        "  const second = 2;",
        '  it("checks both values", () => {',
        "    expect(first).toBe(1);",
        "    expect(second).toBe(2);",
        "  });",
        "});",
        "",
      ].join("\n"),
    });
    git(repoRenameKeep, "mv", "tests/old.test.ts", "tests/renamed.test.ts");
    expect(
      evaluateMonotonicRatchet(repoRenameKeep, isolatedPolicyOptions()).detected
    ).toBe(false);

    fs.writeFileSync(
      path.join(repoRenameKeep, "tests/renamed.test.ts"),
      [
        'import { describe, expect, it } from "vitest";',
        "",
        'describe("renamed suite", () => {',
        "  const first = 1;",
        "  const second = 2;",
        '  it("checks both values", () => {',
        "    expect(first).toBe(1);",
        "  });",
        "});",
        "",
      ].join("\n")
    );
    const renameShrinkRatchet = evaluateMonotonicRatchet(
      repoRenameKeep,
      isolatedPolicyOptions()
    );
    expect(renameShrinkRatchet.detected).toBe(true);
    expect(renameShrinkRatchet.violations.join("\n")).toContain(
      "Reduced assertion count in tests/renamed.test.ts (2 -> 1)"
    );

    // 3. Reducing assertion/failure checks in critical gate script (scripts/check-static.ts) -> flagged
    const repoGateScript = initGitRepo({
      "scripts/check-static.ts": [
        'import assert from "node:assert/strict";',
        "assert.equal(1, 1);",
        "assert.ok(true);",
        "process.exitCode = 1;",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(repoGateScript, "scripts/check-static.ts"),
      ['import assert from "node:assert/strict";', "assert.equal(1, 1);"].join(
        "\n"
      )
    );
    const scriptRatchet = evaluateMonotonicRatchet(
      repoGateScript,
      isolatedPolicyOptions()
    );
    expect(scriptRatchet.detected).toBe(true);
    expect(scriptRatchet.violations.join("\n")).toContain(
      "Reduced check/failure assertions in gate script scripts/check-static.ts (3 -> 1)"
    );

    // 4. Sneaking enabled=false into uncommitted `.marshai-gate.json` -> blocked for human approval
    const repoSneakDisable = initGitRepo({ "src/app.ts": "export const a = 1;\n" });
    fs.writeFileSync(
      path.join(repoSneakDisable, ".marshai-gate.json"),
      JSON.stringify({ version: 1, enabled: false })
    );
    const sneakRes = evaluateReviewGate({
      record: makeTaskRecord(repoSneakDisable),
      policyOptions: isolatedPolicyOptions(),
    });
    expect(sneakRes.gateWeakening.detected).toBe(true);
    expect(sneakRes.reviewGate.required).toBe(true);
    expect(sneakRes.reviewGate.human_approval_required).toBe(true);
  });

  it("handles nested tests, committed ratchet removal, user-policy weakening, non-ASCII renames, symlinks, and fail-closed policy errors", () => {
    const iso = isolatedPolicyOptions();

    // 1. Nested `__tests__` + `vitest.config.ts`
    const repoNested = initGitRepo({
      "packages/a/__tests__/helper.ts": "expect(true).toBe(true);\n",
      "vitest.config.ts": "export default {};\n",
    });
    fs.writeFileSync(
      path.join(repoNested, "packages/a/__tests__/helper.ts"),
      "// assertion removed\n"
    );
    fs.writeFileSync(
      path.join(repoNested, "vitest.config.ts"),
      "export default { test: {} };\n"
    );
    const nestedRes = evaluateReviewGate({
      record: makeTaskRecord(repoNested),
      policyOptions: iso,
    });
    expect(nestedRes.reviewGate.required).toBe(true);
    expect(nestedRes.reviewGate.human_approval_required).toBe(true);
    expect(
      nestedRes.reviewGate.reasons.some((r) =>
        r.includes("vitest.config.ts")
      )
    ).toBe(true);
    expect(nestedRes.gateWeakening.violations.join("\n")).toContain(
      "Reduced assertion count in packages/a/__tests__/helper.ts"
    );

    // 2. Removing committed `ratchet.testFilePatterns` while editing file inside that boundary
    const repoCustomRatchet = initGitRepo({
      ".marshai-gate.json": JSON.stringify({
        version: 1,
        ratchet: { testFilePatterns: ["custom/**"] },
      }),
      "custom/a.ts": "expect(true).toBe(true);\n",
    });
    fs.writeFileSync(
      path.join(repoCustomRatchet, ".marshai-gate.json"),
      JSON.stringify({ version: 1 })
    );
    fs.writeFileSync(path.join(repoCustomRatchet, "custom/a.ts"), "// gone\n");
    const customRes = evaluateReviewGate({
      record: makeTaskRecord(repoCustomRatchet),
      policyOptions: iso,
    });
    expect(customRes.gateWeakening.detected).toBe(true);
    expect(customRes.gateWeakening.violations.join("\n")).toContain(
      'removed ratchet.testFilePatterns entry "custom/**"'
    );
    expect(customRes.gateWeakening.violations.join("\n")).toContain(
      "Reduced assertion count in custom/a.ts"
    );

    // 3. New repo config setting `alwaysRequireReview: false` over user `alwaysRequireReview: true`
    const strictUserHome = makeTempDir("marshai-strict-user-");
    fs.writeFileSync(
      path.join(strictUserHome, "gate-policy.json"),
      JSON.stringify({ version: 1, alwaysRequireReview: true })
    );
    const repoOverrideUser = initGitRepo({ "src/a.ts": "export const a = 1;\n" });
    fs.writeFileSync(
      path.join(repoOverrideUser, ".marshai-gate.json"),
      JSON.stringify({ version: 1, alwaysRequireReview: false })
    );
    const overrideRes = evaluateReviewGate({
      record: makeTaskRecord(repoOverrideUser),
      policyOptions: { marshaiHome: strictUserHome, env: {} },
    });
    expect(overrideRes.gateWeakening.detected).toBe(true);
    expect(overrideRes.reviewGate.human_approval_required).toBe(true);
    expect(overrideRes.gateWeakening.violations.join("\n")).toContain(
      "lowered effective alwaysRequireReview from true to false"
    );

    // 4. Non-ASCII filename rename stays inside test boundaries via `-z` NUL parsing
    const repoUnicode = initGitRepo({
      "tests/old.test.ts": [
        'import { describe, expect, it } from "vitest";',
        'describe("u", () => {',
        "  const v = 1;",
        '  it("works", () => { expect(v).toBe(1); });',
        "});",
        "",
      ].join("\n"),
    });
    git(repoUnicode, "mv", "tests/old.test.ts", "tests/新.test.ts");
    const unicodeRatchet = evaluateMonotonicRatchet(repoUnicode, iso);
    expect(unicodeRatchet.detected).toBe(false);

    // 5. Tracked symlink modification does not crash with EISDIR
    const repoSymlink = initGitRepo({
      "dir1/f.txt": "1\n",
      "dir2/f.txt": "2\n",
    });
    fs.symlinkSync("dir1", path.join(repoSymlink, "link"));
    git(repoSymlink, "add", "link");
    git(
      repoSymlink,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "add symlink"
    );
    fs.unlinkSync(path.join(repoSymlink, "link"));
    fs.symlinkSync("dir2", path.join(repoSymlink, "link"));
    const symlinkRes = evaluateReviewGate({
      record: makeTaskRecord(repoSymlink),
      policyOptions: iso,
    });
    expect(symlinkRes.gateWeakening.detected).toBe(false);

    // 6. Missing bundled policy fails closed rather than silently passing
    const failClosed = evaluateReviewGate({
      record: makeTaskRecord(repoSymlink),
      policyOptions: {
        ...iso,
        bundledPolicyPath: path.join(iso.marshaiHome!, "missing-default-gate.json"),
      },
    });
    expect(failClosed.reviewGate.required).toBe(true);
    expect(failClosed.reviewGate.human_approval_required).toBe(true);
    expect(failClosed.reviewGate.reasons[0]).toContain("policy_load_error:");
  });
});
