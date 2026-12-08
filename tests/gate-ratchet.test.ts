import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  captureGateBaseline, evaluateMonotonicRatchet, evaluateReviewGate, loadBundledDefaultGatePolicy,
  loadRepoGateConfig, loadUserGatePolicy, type PolicyResolutionOptions,
} from "../src/gate.js";
import { git, initGitRepo, isolatedPolicyOptions, makeTaskRecord } from "./gate-fixture.js";

describe("monotonic ratchet", () => {
  it("identifies each weakening in the index even with a restored working copy", () => {
    const original = {version: 1, alwaysRequireReview: true, extends: "none", protectedPaths: ["private/**"],
      antiBypassPatterns: ["bypass"], ratchet: {testFilePatterns: ["qa/**"], gateScriptPatterns: ["ci/**"]},
      blastRadius: {maxFiles: 1, maxChangedLines: 1}};
    const repo = initGitRepo({".marshai-gate.json": JSON.stringify(original)});
    const policy = path.join(repo, ".marshai-gate.json"), options = isolatedPolicyOptions();
    fs.writeFileSync(policy, JSON.stringify({version: 1, extends: "none", enabled: false, alwaysRequireReview: false}));
    git(repo, "add", ".");
    fs.writeFileSync(policy, JSON.stringify(original));
    const result = evaluateMonotonicRatchet(repo, options);
    expect(result).toMatchObject({detected: true, human_approval_required: true});
    for (const field of ["enabled=false", "alwaysRequireReview", "protectedPaths", "antiBypassPatterns",
      "ratchet.testFilePatterns", "ratchet.gateScriptPatterns", "blastRadius.maxFiles", "blastRadius.maxChangedLines"]) {
      expect(result.violations.join("\n")).toContain(field);
    }
    git(repo, "reset", "-q");
    fs.writeFileSync(policy, JSON.stringify({...original, protectedPaths: ["private/**", "extra"]}));
    expect(evaluateMonotonicRatchet(repo, options)).toEqual({detected: false, human_approval_required: false, violations: []});
    fs.unlinkSync(policy);
    assertFailure(repo, options, /Deleted .*marshai-gate/);
    for (const raw of ["{invalid", '{"version":2}', '{"version":1,"antiBypassPatterns":["("]}']) {
      fs.writeFileSync(policy, raw);
      assertFailure(repo, options, /Invalid gate policy/);
    }
  });

  function assertFailure(repo: string, options: PolicyResolutionOptions, reason: RegExp) {
    const result = evaluateReviewGate({record: makeTaskRecord(repo), policyOptions: options});
    expect(result.reviewGate).toMatchObject({required: true, human_approval_required: true});
    expect(result.reviewGate.reasons.join("\n")).toMatch(reason);
    for (const report of [result.gateWeakening, evaluateMonotonicRatchet(repo, options)]) {
      expect(report).toMatchObject({detected: true, human_approval_required: true});
      expect(report.violations.join("\n")).toMatch(reason);
    }
  }

  it("rejects policy links on disk, in the index, and in a commit behind a restored regular file", () => {
    const json = '{"version":1}';
    const repo = initGitRepo({"target": json, ".marshai-gate.json": json});
    const file = path.join(repo, ".marshai-gate.json"), opts = isolatedPolicyOptions();
    const link = () => { fs.unlinkSync(file); fs.symlinkSync("target", file); };
    const restore = () => { fs.unlinkSync(file); fs.writeFileSync(file, json); };
    link();
    expect(() => loadRepoGateConfig(repo)).toThrow(/must not be or traverse a symlink/);
    assertFailure(repo, opts, /symlink/);
    git(repo, "add", ".");
    restore();
    expect(() => loadRepoGateConfig(repo)).toThrow(/symlink/);
    assertFailure(repo, opts, /symlink/);
    git(repo, "commit", "-m", "link");
    git(repo, "add", ".");
    expect(() => loadRepoGateConfig(repo)).toThrow(/symlink/);
    assertFailure(repo, opts, /symlink/);
  });

  it("rejects a committed policy tree even after a regular file replaces it on disk", () => {
    const repo = initGitRepo({".marshai-gate.json/child": "data"});
    const file = path.join(repo, ".marshai-gate.json");
    fs.rmSync(file, {recursive: true});
    fs.writeFileSync(file, '{"version":1}');
    git(repo, "add", "-A");
    assertFailure(repo, isolatedPolicyOptions(), /Policy must be a regular file: \.marshai-gate\.json/);
  });

  it("detects deletion or replacement of the repository's bundled policy", () => {
    const file = "policies/default-gate.json";
    const repo = initGitRepo({[file]: JSON.stringify(loadBundledDefaultGatePolicy())});
    const opts = isolatedPolicyOptions();
    fs.unlinkSync(path.join(repo, file));
    const expected = {detected: true, human_approval_required: true, violations: [`Deleted or replaced ${file}`]};
    expect(evaluateMonotonicRatchet(repo, opts)).toEqual(expected);
    for (const overlay of [{version: 1, extends: "none"}, {version: 1, alwaysRequireReview: true}]) {
      fs.writeFileSync(path.join(repo, file), JSON.stringify(overlay));
      expect(evaluateMonotonicRatchet(repo, opts)).toEqual(expected);
    }
  });

  it("detects deletion of a launch policy that was never tracked in Git", () => {
    const repo = initGitRepo({"file": "base"});
    const file = path.join(repo, ".marshai-gate.json");
    fs.writeFileSync(file, '{"version":1}');
    const opts = {...isolatedPolicyOptions(), baselineRepoPolicy: loadRepoGateConfig(repo)};
    fs.unlinkSync(file);
    expect(evaluateMonotonicRatchet(repo, opts)).toEqual({detected: true, human_approval_required: true,
      violations: ["Deleted .marshai-gate.json since launch"]});
  });

  it("checks parent segments of the bundled file, including a symlink only in the index", () => {
    const bundle = JSON.stringify(loadBundledDefaultGatePolicy());
    const repo = initGitRepo({"policies/default-gate.json": bundle, "elsewhere/default-gate.json": bundle});
    const dir = path.join(repo, "policies"), opts = isolatedPolicyOptions();
    fs.rmSync(dir, {recursive: true});
    fs.symlinkSync("elsewhere", dir);
    const load = () => loadBundledDefaultGatePolicy(path.join(dir, "default-gate.json"));
    expect(load).toThrow(/symlink/);
    assertFailure(repo, opts, /symlink/);
    git(repo, "add", "-A");
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "default-gate.json"), bundle);
    expect(load).toThrow(/symlink/);
    assertFailure(repo, opts, /symlink/);
  });

  it("fails closed on symlinked, missing or malformed user policy and retains launch failures", () => {
    const repo = initGitRepo({"file": "v"});
    const opts = isolatedPolicyOptions();
    const file = path.join(opts.marshaiHome!, "gate-policy.json");
    fs.symlinkSync("missing", file);
    expect(() => loadUserGatePolicy(opts)).toThrow(/symlink/);
    assertFailure(repo, opts, /symlink/);
    const baseline = captureGateBaseline(repo, opts);
    fs.unlinkSync(file);
    assertFailure(repo, {...opts, ...baseline}, /baseline_policy_load_error/);
    fs.writeFileSync(file, "{");
    assertFailure(repo, opts, /Invalid gate policy/);
    fs.writeFileSync(file, '{"version":1}');
    const loaded = captureGateBaseline(repo, opts);
    fs.unlinkSync(file);
    assertFailure(repo, {...opts, ...loaded}, /Deleted user/);
    assertFailure(repo, {...opts, env: {MARSHAI_GATE_POLICY: file}}, /Missing user/);
  });

  it("compares a tracked user layer before and after deletion", () => {
    const repo = initGitRepo({"custom.json": '{"version":1}'});
    const opts = {env: {MARSHAI_GATE_POLICY: path.join(repo, "custom.json")}};
    git(repo, "rm", "--cached", "custom.json");
    assertFailure(repo, opts, /Deleted custom.json/);
  });

  it("tracks test and gate boundaries across committed, staged and unstaged changes", () => {
    const repo = initGitRepo({"tests/a.ts": "one", "tests/b.ts": "two", "tests/sample.test.ts": "sample",
      "scripts/verify.sh": "three", "scripts/check.sh": "four"});
    const opts = isolatedPolicyOptions();
    const baseline = captureGateBaseline(repo, opts);
    git(repo, "mv", "tests/a.ts", "outside");
    git(repo, "commit", "-m", "move test");
    fs.mkdirSync(path.join(repo, "src"));
    git(repo, "mv", "tests/sample.test.ts", "src/sample.ts");
    git(repo, "mv", "scripts/check.sh", "check");
    git(repo, "rm", "scripts/verify.sh");
    fs.unlinkSync(path.join(repo, "tests/b.ts"));
    const result = evaluateMonotonicRatchet(repo, {...opts, ...baseline});
    expect(result).toMatchObject({detected: true, human_approval_required: true});
    expect(result.violations).toContain("Renamed test file outside boundary: tests/sample.test.ts -> src/sample.ts");
    for (const reason of ["Renamed test file outside boundary: tests/a.ts", "Renamed gate script outside boundary: scripts/check.sh",
      "Deleted test file: tests/b.ts", "Deleted gate script: scripts/verify.sh"]) {
      expect(result.violations.join("\n")).toContain(reason);
    }
  });

  it("requires human approval for an unresolved test merge", () => {
    const repo = initGitRepo({"tests/file": "base\n"});
    git(repo, "checkout", "-b", "alternate");
    const file = path.join(repo, "tests/file");
    fs.writeFileSync(file, "alternate\n");
    git(repo, "commit", "-am", "alternate");
    git(repo, "checkout", "-");
    fs.writeFileSync(file, "main\n");
    git(repo, "commit", "-am", "main");
    expect(() => git(repo, "merge", "alternate")).toThrow();
    assertFailure(repo, isolatedPolicyOptions(), /Unmerged test file: tests\/file/);
  });

});
