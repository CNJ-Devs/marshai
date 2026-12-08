import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
      "--worktree",
      "--skip-git-repo-check",
      "-c",
      'model_reasoning_effort="high"',
      "-s",
      "workspace-write",
      "-",
    ]);

    const ephSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Dry", ephemeral: true },
      profile,
      paths
    );
    expect(ephSpec.args).toContain("--ephemeral");

    expect(() =>
      adapter.buildRunSpec(
        { cwd: "/repo", prompt: "Bad", worktree: true, ephemeral: true },
        profile,
        paths
      )
    ).toThrow(/cannot combine "worktree: true" with "ephemeral: true"/);

    const effortSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Fast", effort: "medium" },
      profile,
      paths
    );
    expect(effortSpec.args).toContain('model_reasoning_effort="medium"');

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
    expect(uncommittedSpec.stdin).toContain("Objective Blocking Gate:");
    expect(uncommittedSpec.stdin).toContain("Human-only gate authority");
    expect(uncommittedSpec.stdin).toContain("concrete fault fixtures");
    expect(uncommittedSpec.stdin).toContain("false-positive check");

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

  it("resolves Codex worktree path from session_meta under CODEX_HOME/sessions", () => {
    const codexHome = makeTempDir();
    const sessionDir = path.join(codexHome, "sessions", "2026", "12", "08");
    fs.mkdirSync(sessionDir, { recursive: true });
    const sessionId = "01a2522f-d59a-7122-b674-d6d7c52f35c5";
    const worktreeDir = path.join(codexHome, "worktrees", "a952", "repo");

    fs.writeFileSync(
      path.join(sessionDir, `rollout-2026-12-08T04-26-36-${sessionId}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: { id: sessionId, cwd: worktreeDir },
      }) + "\n",
      "utf8"
    );

    const profileWithHome: ExecutorProfileConfig = {
      ...profile,
      env: { CODEX_HOME: codexHome },
    };

    expect(
      adapter.resolveWorktreePath({
        cwd: "/repo",
        sessionId,
        profile: profileWithHome,
      })
    ).toBe(path.resolve(worktreeDir));

    // When session cwd matches original cwd, return null (distinct from missing metadata).
    expect(
      adapter.resolveWorktreePath({
        cwd: worktreeDir,
        sessionId,
        profile: profileWithHome,
      })
    ).toBeNull();

    // Reads full >16 KiB session_meta first line without truncating JSON
    const longSessionId = "01a25346-60d4-7871-af96-fc5bde571c00";
    const longWorktree = path.join(codexHome, "worktrees", "long-meta", "repo");
    const longInstructions = `${"x".repeat(16380)}中文${"y".repeat(6000)}`;
    fs.writeFileSync(
      path.join(sessionDir, `rollout-2026-12-08T04-30-00-${longSessionId}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: longSessionId,
          instructions: longInstructions,
          cwd: longWorktree,
        },
      }) + "\n{\"type\":\"turn.started\"}\n",
      "utf8"
    );
    expect(
      adapter.resolveWorktreePath({
        cwd: "/repo",
        sessionId: longSessionId,
        profile: profileWithHome,
      })
    ).toBe(path.resolve(longWorktree));

    // Partial substring match on filename must NOT return another session's worktree
    const exactPrefixId = "01a2522f";
    expect(
      adapter.resolveWorktreePath({
        cwd: "/repo",
        sessionId: exactPrefixId,
        profile: profileWithHome,
      })
    ).toBeUndefined();

    // Exact payload.id match resolves even when other substring-matching rollout files exist
    const targetWorktree = path.join(codexHome, "worktrees", "b123", "repo");
    fs.writeFileSync(
      path.join(sessionDir, `rollout-2026-12-08T04-20-00-${exactPrefixId}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: { id: exactPrefixId, cwd: targetWorktree },
      }) + "\n",
      "utf8"
    );
    expect(
      adapter.resolveWorktreePath({
        cwd: "/repo",
        sessionId: exactPrefixId,
        profile: profileWithHome,
      })
    ).toBe(path.resolve(targetWorktree));
  });
});
