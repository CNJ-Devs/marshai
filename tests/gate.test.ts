import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateMonotonicRatchet,
  evaluateReviewGate,
  extractGateProposals,
} from "../src/gate.js";
import type { TaskRecord } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-gate-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
    expect(evaluateMonotonicRatchet(repo)).toEqual({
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
    });
    expect(relaxed.gateWeakening.detected).toBe(true);
    expect(relaxed.gateWeakening.human_approval_required).toBe(true);
    expect(relaxed.reviewGate.required).toBe(true);
    expect(relaxed.reviewGate.human_approval_required).toBe(true);
    expect(relaxed.reviewGate.recommended_action).toContain("STOP: gate_weakening");
    expect(relaxed.gateWeakening.violations.join("\n")).toContain(
      "lowered alwaysRequireReview"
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
});
