import { describe, expect, it } from "vitest";
import { CodexAdapter } from "../src/adapters/codex.js";
import type { ExecutorProfileConfig, TaskPaths } from "../src/types.js";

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
        ephemeral: true,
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
      "--ephemeral",
      "--skip-git-repo-check",
      "-c",
      'model_reasoning_effort="high"',
      "-s",
      "workspace-write",
      "-",
    ]);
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

  it("parses sessionId and token usage from JSONL lines safely", () => {
    expect(
      adapter.parseStdoutLine('{"type":"thread.started","thread_id":"thr_123"}')
    ).toEqual({ sessionId: "thr_123", tokensUsed: undefined });

    expect(
      adapter.parseStdoutLine(
        '{"type":"turn.completed","session_id":"ses_9","usage":{"input_tokens":100,"output_tokens":25}}'
      )
    ).toEqual({ sessionId: "ses_9", tokensUsed: 125 });

    expect(adapter.parseStdoutLine("not json")).toEqual({});
  });
});
