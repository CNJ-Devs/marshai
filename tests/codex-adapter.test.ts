import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAdapter } from "../src/adapters/codex.js";
import type { ExecutorProfileConfig, TaskPaths } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-codex-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const profile: ExecutorProfileConfig = {
  adapter: "codex",
  enabled: true,
  command: "codex",
  sandbox: "workspace-write",
  useOutputSchema: true,
  extraArgs: ["-c", 'model_reasoning_effort="high"'],
};

const paths: TaskPaths = {
  taskDir: "/tmp/marshai/tasks/t1",
  metaPath: "/tmp/marshai/tasks/t1/meta.json",
  logPath: "/tmp/marshai/tasks/t1/output.log",
  outputPath: "/tmp/marshai/tasks/t1/last-message.txt",
};

describe("CodexAdapter", () => {
  const adapter = new CodexAdapter("/abs/schemas/task-result.schema.json");

  it("builds codex exec spec with cwd, schema, sandbox, and stdin prompt", () => {
    const spec = adapter.buildRunSpec(
      {
        cwd: "/repo",
        prompt: "Implement feature X",
        worktree: true,
        skipGitRepoCheck: true,
      },
      profile,
      paths
    );

    expect(spec.command).toBe("codex");
    expect(spec.cwd).toBe("/repo");
    expect(spec.stdin).toBe("Implement feature X");
    expect(spec.args).toEqual([
      "exec",
      "--json",
      "-o",
      paths.outputPath,
      "--output-schema",
      "/abs/schemas/task-result.schema.json",
      "--skip-git-repo-check",
      "-c",
      'model_reasoning_effort="high"',
      "-s",
      "workspace-write",
      "-",
    ]);

    const ephSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Dry", worktree: true, ephemeral: true },
      profile,
      paths
    );
    expect(ephSpec.args).toContain("--ephemeral");

    expect(ephSpec.args).not.toContain("--worktree");

    const effortSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Fast", effort: "medium" },
      profile,
      paths
    );
    expect(effortSpec.args).toContain('model_reasoning_effort="medium"');
    expect(effortSpec.args).not.toContain('model_reasoning_effort="high"');
    expect(
      effortSpec.args.filter((a) => a.includes("model_reasoning_effort"))
    ).toEqual(['model_reasoning_effort="medium"']);

    // Explicit effort overrides every variant of model_reasoning_effort in profile.extraArgs,
    // preserves unrelated extraArgs, places effort last, and never strips past `--`.
    const richExtraProfile: ExecutorProfileConfig = {
      ...profile,
      extraArgs: [
        "-c",
        'sandbox_mode="workspace-write"',
        "-c",
        'model_reasoning_effort="high"',
        "--config",
        "model_reasoning_effort = 'xhigh'",
        '--config="model_reasoning_effort"="low"',
        '-cmodel_reasoning_effort="high"',
        "-c='model_reasoning_effort'=\"low\"",
        "--profile",
        "dev",
        "--",
        "-c",
        'model_reasoning_effort="keep-after-double-dash"',
      ],
    };
    const overrideRun = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Override", effort: "persistent" },
      richExtraProfile,
      paths
    );
    expect(overrideRun.args).toContain('sandbox_mode="workspace-write"');
    expect(overrideRun.args).toContain("--profile");
    expect(overrideRun.args).toContain("dev");
    expect(overrideRun.args).toContain('model_reasoning_effort="keep-after-double-dash"');
    expect(
      overrideRun.args.filter((a) => a.includes("model_reasoning_effort"))
    ).toEqual([
      'model_reasoning_effort="persistent"',
      'model_reasoning_effort="keep-after-double-dash"',
    ]);
    expect(overrideRun.args.indexOf("--profile")).toBeLessThan(
      overrideRun.args.indexOf('model_reasoning_effort="persistent"')
    );
    expect(overrideRun.args.indexOf('model_reasoning_effort="persistent"')).toBeLessThan(
      overrideRun.args.indexOf("--")
    );

    const overrideResume = adapter.buildResumeSpec(
      { cwd: "/repo", sessionId: "ses_1", prompt: "Resume", effort: "ultra" },
      profile,
      paths
    );
    expect(
      overrideResume.args.filter((a) => a.includes("model_reasoning_effort"))
    ).toEqual(['model_reasoning_effort="ultra"']);

    const overrideReview = adapter.buildReviewSpec(
      { cwd: "/repo", effort: "low" },
      profile,
      paths
    );
    expect(
      overrideReview.args.filter((a) => a.includes("model_reasoning_effort"))
    ).toEqual(['model_reasoning_effort="low"']);

    const profileEffortSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Profile effort wins over extraArgs" },
      { ...profile, effort: "xhigh" },
      paths
    );
    expect(
      profileEffortSpec.args.filter((a) => a.includes("model_reasoning_effort"))
    ).toEqual(['model_reasoning_effort="xhigh"']);

    const persistentSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Deep", effort: "persistent" },
      { ...profile, extraArgs: undefined },
      paths
    );
    expect(persistentSpec.args).toContain('model_reasoning_effort="persistent"');

    const ultraSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Ultra", effort: "ultra" },
      { ...profile, extraArgs: undefined },
      paths
    );
    expect(ultraSpec.args).toContain('model_reasoning_effort="ultra"');

    const inheritedSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Default" },
      { ...profile, effort: undefined, extraArgs: undefined },
      paths
    );
    expect(inheritedSpec.args.some((a) => a.includes("model_reasoning_effort"))).toBe(false);

    expect(() =>
      adapter.buildRunSpec(
        { cwd: "/repo", prompt: "Max", effort: "max" },
        profile,
        paths
      )
    ).toThrow(/does not support effort="max"/);
  });

  it("builds codex exec resume spec without -s or -C flags", () => {
    const spec = adapter.buildResumeSpec(
      {
        cwd: "/repo",
        sessionId: "01a24e13-5684-78b2-b413-3ee354f9536d",
        prompt: "Fix edge case",
        worktree: true,
        model: "gpt-6.2-astra",
      },
      profile,
      paths
    );

    expect(spec.cwd).toBe("/repo");
    expect(spec.stdin).toBe("Fix edge case");
    expect(spec.args).not.toContain("-s");
    expect(spec.args).not.toContain("-C");
    expect(spec.args).toEqual([
      "exec",
      "resume",
      "--json",
      "-o",
      paths.outputPath,
      "--output-schema",
      "/abs/schemas/task-result.schema.json",
      "-m",
      "gpt-6.2-astra",
      "-c",
      'model_reasoning_effort="high"',
      "01a24e13-5684-78b2-b413-3ee354f9536d",
      "-",
    ]);
  });

  it("builds read-only codex exec review spec honoring output schema, merge-base working-tree diffs, and safe ref quoting", () => {
    const uncommittedSpec = adapter.buildReviewSpec(
      { cwd: "/repo" },
      profile,
      paths
    );
    expect(uncommittedSpec.args).toContain("exec");
    expect(uncommittedSpec.args).not.toContain("review");
    expect(uncommittedSpec.args).toContain("-s");
    expect(uncommittedSpec.args[uncommittedSpec.args.indexOf("-s") + 1]).toBe(
      "read-only"
    );
    expect(uncommittedSpec.args.at(-1)).toBe("-");
    expect(uncommittedSpec.args).toContain("--output-schema");
    expect(
      uncommittedSpec.args.some((arg) =>
        arg.startsWith("developer_instructions=")
      )
    ).toBe(false);
    expect(uncommittedSpec.stdin).toContain("staged, unstaged, and untracked");
    expect(uncommittedSpec.stdin).toContain("Report blocking defects in blockers");
    expect(uncommittedSpec.stdin).not.toContain("Objective Blocking Gate:");
    expect(uncommittedSpec.stdin).not.toContain("Human-only gate authority");
    expect(uncommittedSpec.stdin).not.toContain("GATE_PROPOSAL:");

    const baseSpec = adapter.buildReviewSpec(
      {
        cwd: "/repo",
        base: "release/$channel",
        title: "PR check",
        instructions: "Focus on auth",
      },
      profile,
      paths
    );
    expect(baseSpec.args).not.toContain("--base");
    expect(baseSpec.args).not.toContain("--title");
    expect(baseSpec.args.at(-1)).toBe("-");
    expect(baseSpec.stdin).toContain("Review title: PR check");
    expect(baseSpec.stdin).toContain("Focus on auth");
    expect(baseSpec.stdin).toContain("git diff 'release/$channel'..HEAD");
    expect(baseSpec.stdin).toContain("git diff --cached");
    expect(baseSpec.stdin).toContain("untracked files (git status)");

    const commitSpec = adapter.buildReviewSpec(
      { cwd: "/repo", commit: "abc1234" },
      profile,
      paths
    );
    expect(commitSpec.args.at(-1)).toBe("-");
    expect(commitSpec.stdin).toContain("git show 'abc1234'");

    // Resolves special Git branch names to merge-base hex commit SHAs when cwd is a real Git repo
    const gitRepo = makeTempDir();
    execFileSync("git", ["init"], { cwd: gitRepo });
    fs.writeFileSync(path.join(gitRepo, "a.ts"), "export const a = 1;\n");
    execFileSync("git", ["add", "."], { cwd: gitRepo });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "base",
      ],
      { cwd: gitRepo }
    );
    execFileSync("git", ["branch", "release/$channel"], { cwd: gitRepo });
    const baseSha = execFileSync(
      "git",
      ["rev-parse", "--verify", "release/$channel^{commit}"],
      { cwd: gitRepo, encoding: "utf8" }
    ).trim();

    const resolvedBaseSpec = adapter.buildReviewSpec(
      { cwd: gitRepo, base: "release/$channel", instructions: "Verify WT fix" },
      profile,
      paths
    );
    expect(resolvedBaseSpec.stdin).toContain(`merge-base ${baseSha}`);
    expect(resolvedBaseSpec.stdin).toContain(`git diff ${baseSha}..HEAD`);
    expect(resolvedBaseSpec.stdin).toContain("git diff --cached");
    expect(resolvedBaseSpec.stdin).toContain("untracked files (git status)");
    expect(resolvedBaseSpec.stdin).not.toContain(`git diff release/$channel`);
  });

  it("parses sessionId, token usage, and worktreePath from JSONL lines safely", () => {
    expect(
      adapter.parseStdoutLine('{"type":"thread.started","thread_id":"thr_123"}')
    ).toEqual({ sessionId: "thr_123", tokensUsed: undefined, worktreePath: undefined });

    expect(
      adapter.parseStdoutLine(
        '{"type":"turn.completed","session_id":"ses_9","worktree_path":"/tmp/wt-9","usage":{"input_tokens":100,"output_tokens":25}}'
      )
    ).toEqual({ sessionId: "ses_9", tokensUsed: 125, worktreePath: "/tmp/wt-9" });

    expect(adapter.parseStdoutLine("not json")).toEqual({});
  });

  it("resolves Git refs and rejects unknown refs using the profile environment", () => {
    const repo = makeTempDir();
    const cwd = makeTempDir();
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.com",
      "commit", "--allow-empty", "-m", "init",
    ], { cwd: repo });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const gitProfile = { ...profile, env: { GIT_DIR: path.join(repo, ".git"), GIT_WORK_TREE: repo } };
    const review = (ref: { base?: string; commit?: string }) =>
      adapter.buildReviewSpec({ cwd, ...ref }, gitProfile, paths);

    expect(review({ base: "HEAD" }).stdin).toContain(`merge-base ${head}`);
    expect(review({ commit: "HEAD" }).stdin).toContain(`git show ${head}`);
    for (const target of ["base", "commit"]) {
      expect(() => review({ [target]: "absent" })).toThrow(
        `Failed to resolve Git ${target} ref "absent" in "${cwd}".`
      );
    }
  });

  it("uses only a top-level review_model as a fallback behind request and profile models", () => {
    const codexHome = makeTempDir();
    const config = path.join(codexHome, "config.toml");
    const reviewArgs = (model?: string, profileModel?: string) => adapter.buildReviewSpec(
      { cwd: codexHome, model },
      { ...profile, model: profileModel, env: { CODEX_HOME: codexHome } },
      paths
    ).args;
    expect(reviewArgs()).not.toContain("-m");

    for (const key of ["review_model", '"review_model"', "'review_model'"]) {
      const quote = key.startsWith("'") ? "'" : '"';
      fs.writeFileSync(config, [
        '# review_model = "comment"',
        'developer_instructions = """',
        'review_model = "example in instructions"',
        '[example]',
        '"""',
        `${key} = ${quote}codex#review${quote} # config default`,
        '[profiles.other]',
        'review_model = "other"',
      ].join("\n"));
      for (const [request, configured, expected] of [
        [undefined, undefined, "codex#review"],
        [undefined, "profile-model", "profile-model"],
        ["requested", "profile-model", "requested"],
      ]) {
        const args = reviewArgs(request, configured);
        expect(args.slice(args.indexOf("-m"), args.indexOf("-m") + 2)).toEqual(["-m", expected]);
      }
    }

    fs.writeFileSync(config, '[profiles.other]\nreview_model = "other"\n');
    expect(reviewArgs()).not.toContain("-m");
  });

  it("reads the profile HOME when CODEX_HOME is unset", () => {
    const home = makeTempDir(), dir = path.join(home, ".codex");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "config.toml"), 'review_model = "home-model"');
    vi.stubEnv("CODEX_HOME", undefined);
    try {
      expect(adapter.buildReviewSpec({ cwd: home }, { ...profile, env: { HOME: home } }, paths).args).toContain("home-model");
    } finally { vi.unstubAllEnvs(); }
  });
});
