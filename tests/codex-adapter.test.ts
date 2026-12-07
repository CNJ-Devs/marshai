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

  it("builds codex exec review spec for uncommitted, base, and commit targets", () => {
    const uncommittedSpec = adapter.buildReviewSpec(
      { cwd: "/repo" },
      profile,
      paths
    );
    expect(uncommittedSpec.args).toContain("--uncommitted");
    expect(uncommittedSpec.args).not.toContain("-s");
    expect(uncommittedSpec.args).not.toContain("-C");
    expect(uncommittedSpec.stdin).toBeUndefined();

    const baseSpec = adapter.buildReviewSpec(
      { cwd: "/repo", base: "main", title: "PR check", instructions: "Focus on auth" },
      profile,
      paths
    );
    expect(baseSpec.args).toContain("--base");
    expect(baseSpec.args).toContain("main");
    expect(baseSpec.args).toContain("--title");
    expect(baseSpec.args).toContain("PR check");
    expect(baseSpec.args.at(-1)).toBe("-");
    expect(baseSpec.stdin).toBe("Focus on auth");

    const commitSpec = adapter.buildReviewSpec(
      { cwd: "/repo", commit: "abc1234" },
      profile,
      paths
    );
    expect(commitSpec.args).toContain("--commit");
    expect(commitSpec.args).toContain("abc1234");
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

    // When session cwd matches original cwd, no isolated worktree was created.
    expect(
      adapter.resolveWorktreePath({
        cwd: worktreeDir,
        sessionId,
        profile: profileWithHome,
      })
    ).toBeUndefined();
  });
});
