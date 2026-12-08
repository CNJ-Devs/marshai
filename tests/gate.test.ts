import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  captureGateBaseline, loadBundledDefaultGatePolicy, loadUserGatePolicy, resolveEffectiveGatePolicy,
  evaluateMonotonicRatchet,
  evaluateReviewGate,
  extractGateProposals,
  type PolicyResolutionOptions,
} from "../src/gate.js";
import { validateReceiptTarget } from "../scripts/verify.js";
import { git, initGitRepo, isolatedPolicyOptions, makeTaskRecord, makeTempDir } from "./gate-fixture.js";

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

  it("checks review reasons across staged, unstaged, untracked and reported changes", () => {
    const repo = initGitRepo({
      ".marshai-gate.json": JSON.stringify({version: 1, alwaysRequireReview: true, blastRadius: {maxFiles: 1, maxChangedLines: 3}}),
      "source": "old\n", "obsolete": "old\n",
    });
    fs.writeFileSync(path.join(repo, "source"), "// @ts-ignore\n");
    git(repo, "add", "source");
    fs.writeFileSync(path.join(repo, "source"), "old\n");
    fs.unlinkSync(path.join(repo, "obsolete"));
    fs.writeFileSync(path.join(repo, "extra"), "--no-verify\n");
    const record = makeTaskRecord(repo, {kind: "resume", status: "failed"});
    record.result = {...record.result!, status: "partial", blockers: ["decision"], changed_files: ["nested/migrations/one.sql"]};
    const {reviewGate, gateWeakening} = evaluateReviewGate({record, policyOptions: isolatedPolicyOptions()});
    expect(reviewGate.required).toBe(true);
    expect(reviewGate.human_approval_required).toBe(false);
    expect(gateWeakening.detected).toBe(false);
    const reasons = reviewGate.reasons.join("\n");
    for (const reason of ["always_require_review:", "protected_paths: nested/migrations/one.sql", "new_files: extra",
      "anti_bypass_pattern:", "@ts-ignore", "--no-verify", "changed lines exceeds", "changed files exceeds",
      "deleted or renamed files (obsolete)", "marshai_resume", "task status=failed", "result.status=partial", "1 unresolved blocker"]) {
      expect(reasons).toContain(reason);
    }
    record.status = "timed_out";
    expect(evaluateReviewGate({record, policyOptions: isolatedPolicyOptions()}).reviewGate.reasons).toContain("execution_signal: task status=timed_out");
  });

  it("resolves bundled, user and repo layers, including replacement lists and explicit disable", () => {
    const repo = initGitRepo({"src": "base"});
    const options = isolatedPolicyOptions();
    const file = path.join(options.marshaiHome!, "gate-policy.json");
    fs.writeFileSync(file, JSON.stringify({version: 1, alwaysRequireReview: true, protectedPaths: ["user.txt"]}));
    const resolve = () => resolveEffectiveGatePolicy(repo, options);
    expect(resolve().policy.protectedPaths).toEqual(expect.arrayContaining(["*.sql", "user.txt"]));
    options.env = {MARSHAI_GATE_POLICY: file};
    expect(loadUserGatePolicy(options)?.source).toContain("env:MARSHAI_GATE_POLICY");
    fs.writeFileSync(path.join(repo, ".marshai-gate.json"), JSON.stringify({
      version: 1, extends: "none", protectedPaths: ["repo.txt"], ratchet: {testFilePatterns: ["qa/**"]},
    }));
    expect(resolve()).toMatchObject({policySource: "repo:.marshai-gate.json", policy: {
      alwaysRequireReview: true, protectedPaths: ["repo.txt"], antiBypassPatterns: [],
      ratchet: {testFilePatterns: ["qa/**"], gateScriptPatterns: []},
    }});
    for (const value of ["off", "none", "disabled"]) {
      options.env.MARSHAI_GATE_POLICY = value;
      expect(resolve().policy.enabled).toBe(false);
    }
  });

  it("rejects an environment policy reached through a symlinked checkout directory", () => {
    const repo = initGitRepo({"config/policy.json": '{"version":1}'});
    const link = path.join(repo, "linked-config");
    fs.symlinkSync("config", link, "dir");
    const env = {MARSHAI_GATE_POLICY: path.join(link, "policy.json")};
    expect(() => loadUserGatePolicy({env})).toThrow(`Repository gate policy "${link}" must not be or traverse a symlink`);
  });

  it("loads a downstream overlay at the bundled filename without extends", () => {
    const file = "policies/default-gate.json", config = { version: 1, alwaysRequireReview: true };
    const repo = initGitRepo({ [file]: JSON.stringify(config) });
    const options = { env: { MARSHAI_GATE_POLICY: path.join(repo, file) } };
    expect(loadUserGatePolicy(options)?.config).toEqual(config);
    expect(evaluateMonotonicRatchet(repo, options)).toEqual({ detected: false, human_approval_required: false, violations: [] });
    fs.writeFileSync(path.join(repo, file), "{");
    expect(() => resolveEffectiveGatePolicy(repo, options)).toThrow(`Invalid gate policy ${path.join(repo, file)}: SyntaxError`);
  });

  it("ratchets a full overlay at the bundled filename by its effective policy", () => {
    const file = "policies/default-gate.json", config = loadBundledDefaultGatePolicy();
    const repo = initGitRepo({ [file]: JSON.stringify(config) });
    const overlay = path.join(repo, file), alt = path.join(repo, "Policies/default-gate.json");
    const paths = [overlay];
    if (alt !== overlay && fs.existsSync(alt) && fs.realpathSync.native(alt) === fs.realpathSync.native(overlay)) paths.push(alt);
    const { alwaysRequireReview, ...rest } = config;
    expect(alwaysRequireReview).toBe(false);
    for (const policyPath of paths) {
      const options = { env: { MARSHAI_GATE_POLICY: policyPath } };
      const ratchet = () => evaluateMonotonicRatchet(repo, options);
      fs.writeFileSync(overlay, JSON.stringify(rest));
      expect(resolveEffectiveGatePolicy(repo, options).policy).toEqual(config);
      expect(ratchet()).toEqual({ detected: false, human_approval_required: false, violations: [] });
      fs.writeFileSync(overlay, JSON.stringify({ ...rest, blastRadius: { ...rest.blastRadius, maxFiles: 999 } }));
      expect(ratchet().human_approval_required).toBe(true);
      fs.unlinkSync(overlay);
      expect(ratchet().human_approval_required).toBe(true);
    }
  });

  it("ratchets the shipped pack when selected as the user policy", ({ skip }) => {
    const root = process.cwd(), file = path.join(root, "policies/default-gate.json");
    if (!fs.existsSync(path.join(root, ".git")) || !fs.existsSync(file)) return skip();
    const canonical = fs.realpathSync.native(file), options = { env: { MARSHAI_GATE_POLICY: file } };
    const baseline = captureGateBaseline(root, options);
    const pack = loadBundledDefaultGatePolicy();
    const { alwaysRequireReview, ...rest } = pack;
    expect(alwaysRequireReview).toBe(false);
    const read = fs.readFileSync;
    let contents = JSON.stringify({ ...pack, protectedPaths: pack.protectedPaths.filter(pattern => pattern !== "*.sql") });
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation((name, options) =>
      name === file || name === canonical ? contents : read(name, options));
    try {
      const check = (violation: string) => expect(evaluateMonotonicRatchet(root, { ...options, ...baseline })).toMatchObject({
        detected: true, human_approval_required: true, violations: expect.arrayContaining([expect.stringContaining(violation)]),
      });
      check("*.sql");
      contents = JSON.stringify(rest);
      check("Deleted or replaced policies/default-gate.json");
    } finally { spy.mockRestore(); }
  });

  it("accepts helper extraction, TSX generics and a move within the test boundary", () => {
    const repo = initGitRepo({"tests/component.tsx": "expect(a).toBe(1); expect(b).toBe(1);"});
    git(repo, "mv", "tests/component.tsx", "tests/renamed.tsx");
    fs.writeFileSync(path.join(repo, "tests/renamed.tsx"), "const check = <T,>(x: T) => expect(x).toBe(1);\ncheck(a); check(b);");
    expect(evaluateMonotonicRatchet(repo, isolatedPolicyOptions())).toEqual({
      detected: false, human_approval_required: false, violations: [],
    });
  });

  it("requires a distinct checkout root belonging to the caller repository", () => {
    const repo = initGitRepo({"file": "base"});
    const other = initGitRepo({"file": "other"});
    const target = path.join(makeTempDir(), "linked");
    git(repo, "worktree", "add", "--detach", target);
    const options = isolatedPolicyOptions();
    const inspect = (worktreePath: string | null) => evaluateReviewGate({
      record: makeTaskRecord(repo, {worktree: true, worktreePath}), policyOptions: options,
    }).reviewGate;
    for (const invalid of [null, path.join(repo, "missing"), repo, other, options.marshaiHome!]) {
      expect(inspect(invalid)).toMatchObject({required: true, policy_source: "error:worktree_unavailable"});
    }
    fs.mkdirSync(path.join(target, "sub"));
    expect(inspect(path.join(target, "sub")).policy_source).toBe("error:worktree_unavailable");
    const symlinked = path.join(makeTempDir(), "linked-symlink");
    fs.symlinkSync(target, symlinked, "dir");
    expect(inspect(symlinked)).toMatchObject({required: true, policy_source: "error:worktree_unavailable"});
    expect(inspect(target)).toMatchObject({required: false, has_uncommitted_changes: false});
  });

  it("reports initial, ancestor and rewound review endpoints including remaining edits", () => {
    const repo = makeTempDir(), opts = isolatedPolicyOptions();
    git(repo, "init");
    const baseline = () => ({...opts, ...captureGateBaseline(repo, opts)});
    const inspect = (policyOptions: PolicyResolutionOptions) => evaluateReviewGate({
      record: makeTaskRecord(repo, {kind: "resume"}), policyOptions,
    }).reviewGate;
    const unborn = baseline();
    fs.writeFileSync(path.join(repo, "file"), "1");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "initial");
    const first = baseline();
    expect(inspect(unborn)).toMatchObject({head_commit: first.baselineGitHead, has_uncommitted_changes: false,
      recommended_action: expect.stringContaining("full initial history")});
    fs.writeFileSync(path.join(repo, "file"), "2");
    git(repo, "commit", "-am", "next");
    const second = baseline();
    expect(inspect(first)).toMatchObject({base_commit: first.baselineGitHead, head_commit: second.baselineGitHead,
      has_uncommitted_changes: false, recommended_action: expect.stringContaining(`base: "${first.baselineGitHead}"`)});
    git(repo, "checkout", "--detach", first.baselineGitHead!);
    fs.writeFileSync(path.join(repo, "other"), "dirty");
    expect(inspect(second)).toMatchObject({base_commit: second.baselineGitHead, head_commit: first.baselineGitHead,
      has_uncommitted_changes: true, recommended_action: expect.stringContaining(`git diff ${second.baselineGitHead} ${first.baselineGitHead}`)});
  });

  const repo = fs.realpathSync.native(".");
  const alternateCase = path.basename(repo).replace(/[a-z]/i, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
  const alias = path.join(path.dirname(repo), alternateCase);
  it.skipIf(alias === repo || !fs.existsSync(alias) || fs.realpathSync.native(alias) !== repo)(
    "checks tracked and ignored receipt targets through an alternate-case repository path", () => {
      expect(() => validateReceiptTarget(path.join(alias, "README.md"))).toThrow(/unless git-ignored/);
      expect(validateReceiptTarget(path.join(alias, "dist/receipt"))).toBe(path.join(repo, "dist/receipt"));
    });

  it("rejects receipt symlinks and confines in-repo receipts to ignored paths", () => {
    const dir = makeTempDir(), link = path.join(dir, "receipt");
    fs.symlinkSync("missing", link);
    expect(() => validateReceiptTarget(link)).toThrow(/Refusing symlink MARSHAI_RECEIPT_PATH/);
    expect(validateReceiptTarget("/dev/null")).toBe("/dev/null");
    expect(validateReceiptTarget("/tmp/future/receipt")).toBe(path.join(fs.realpathSync("/tmp"), "future/receipt"));
    expect(() => validateReceiptTarget("README.md")).toThrow(/unless git-ignored/);
    expect(validateReceiptTarget("dist/nested/receipt")).toBe(path.resolve("dist/nested/receipt"));
    const local = fs.mkdtempSync(path.resolve(".receipt-test-"));
    try {
      fs.symlinkSync(dir, path.join(local, "out"));
      expect(() => validateReceiptTarget(path.join(local, "out/receipt"))).toThrow(/Refusing symlink/);
    } finally {
      fs.rmSync(local, {recursive: true, force: true});
    }
  });
});
