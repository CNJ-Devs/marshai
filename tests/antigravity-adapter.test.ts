import { describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import type { ExecutorProfileConfig, TaskPaths } from "../src/types.js";

const profile: ExecutorProfileConfig = {
  adapter: "antigravity",
  enabled: true,
  command: "agy",
  model: "gemini-4-neon-high",
  sandbox: "workspace-write",
  useOutputSchema: true,
};

const paths: TaskPaths = {
  taskDir: "/tmp/marshai/tasks/t1",
  metaPath: "/tmp/marshai/tasks/t1/meta.json",
  logPath: "/tmp/marshai/tasks/t1/output.log",
  outputPath: "/tmp/marshai/tasks/t1/last-message.txt",
};

describe("AntigravityAdapter", () => {
  const adapter = new AntigravityAdapter("/abs/schemas/task-result.schema.json");

  it("builds agy spec passing prompt via -p flag (not stdin)", () => {
    const spec = adapter.buildRunSpec(
      {
        cwd: "/repo",
        prompt: "Implement feature C",
        sandbox: "read-only",
      },
      profile,
      paths
    );

    expect(spec.command).toBe("agy");
    expect(spec.cwd).toBe("/repo");
    expect(spec.stdin).toBeUndefined();
    expect(spec.args).toEqual([
      "--mode",
      "plan",
      "--output-format",
      "json",
      "--json-schema",
      "/abs/schemas/task-result.schema.json",
      "--model",
      "gemini-4-neon-high",
      "-p",
      "Implement feature C",
    ]);
  });

  it("maps workspace-write and danger-full-access modes, forwards env, and builds resume/review specs", () => {
    const profileWithEnv: ExecutorProfileConfig = {
      ...profile,
      env: { ANTIGRAVITY_HOME: "/tmp/agy-alt" },
    };

    const rwSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Edit", sandbox: "workspace-write" },
      profileWithEnv,
      paths
    );
    expect(rwSpec.args.slice(0, 2)).toEqual(["--mode", "accept-edits"]);
    expect(rwSpec.env.ANTIGRAVITY_HOME).toBe("/tmp/agy-alt");

    const autoSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Auto", sandbox: "danger-full-access", effort: "max" },
      profileWithEnv,
      paths
    );
    expect(autoSpec.args.slice(0, 2)).toEqual(["--mode", "auto"]);
    expect(autoSpec.args[autoSpec.args.indexOf("--effort") + 1]).toBe("max");

    const resumeSpec = adapter.buildResumeSpec(
      {
        cwd: "/repo",
        sessionId: "42a5a22e-d842-4736-ab23-1a66f8e0b353",
        prompt: "Continue",
        effort: "medium",
      },
      profile,
      paths
    );
    expect(resumeSpec.args).toContain("--resume");
    expect(resumeSpec.args).toContain("42a5a22e-d842-4736-ab23-1a66f8e0b353");
    expect(resumeSpec.args[resumeSpec.args.indexOf("--effort") + 1]).toBe("medium");
    expect(resumeSpec.args.slice(-2)).toEqual(["-p", "Continue"]);

    const reviewSpec = adapter.buildReviewSpec(
      { cwd: "/repo", commit: "deadbeef" },
      profile,
      paths
    );
    expect(reviewSpec.args.slice(0, 2)).toEqual(["--mode", "plan"]);
    expect(reviewSpec.args.at(-1)).toContain('commit "deadbeef"');
    expect(reviewSpec.args.at(-1)).toContain("Objective Blocking Gate:");
    expect(reviewSpec.args.at(-1)).toContain("Scoped re-review (round 2+):");
  });

  it("rejects unsupported worktree and ephemeral flags cleanly", () => {
    expect(() =>
      adapter.buildRunSpec(
        { cwd: "/repo", prompt: "Run", worktree: true },
        profile,
        paths
      )
    ).toThrow(/does not support "worktree: true"/);

    expect(() =>
      adapter.buildRunSpec(
        { cwd: "/repo", prompt: "Run", ephemeral: true },
        profile,
        paths
      )
    ).toThrow(/does not support "ephemeral: true"/);

    expect(() =>
      adapter.buildResumeSpec(
        { cwd: "/repo", sessionId: "ses_1", prompt: "Resume", worktree: true },
        profile,
        paths
      )
    ).toThrow(/does not support "worktree: true"/);
  });

  it("parses agy JSON envelope with leading warnings and structured_output", () => {
    const stdout = [
      "warning: slash commands are unavailable for this run",
      JSON.stringify({
        conversation_id: "42a5a22e-d842-4736-ab23-1a66f8e0b353",
        status: "SUCCESS",
        response: '{"status":"completed","summary":"AGY_OK"}',
        structured_output: {
          status: "completed",
          summary: "AGY_OK",
          changed_files: [],
          commands_run: [],
          blockers: [],
          next_steps: [],
        },
        usage: {
          input_tokens: 12008,
          output_tokens: 334,
          total_tokens: 12342,
        },
      }),
    ].join("\n");

    const parsed = adapter.parseFinalOutput({
      stdout,
      stderr: "",
      outputPath: paths.outputPath,
    });

    expect(parsed.sessionId).toBe("42a5a22e-d842-4736-ab23-1a66f8e0b353");
    expect(parsed.tokensUsed).toBe(12342);
    expect(parsed.result?.summary).toBe("AGY_OK");
    expect(parsed.error).toBeUndefined();
  });
});
