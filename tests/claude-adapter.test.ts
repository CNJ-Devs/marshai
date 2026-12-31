import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import type { ExecutorProfileConfig, TaskPaths } from "../src/types.js";

const profile: ExecutorProfileConfig = {
  adapter: "claude",
  enabled: true,
  command: "claude",
  sandbox: "workspace-write",
  useOutputSchema: true,
  extraArgs: ["--effort", "high"],
  // Isolate synthetic unit specs from host-installed claude CLI binaries on PATH.
  env: { PATH: "" },
};

const paths: TaskPaths = {
  taskDir: "/tmp/marshai/tasks/t1",
  metaPath: "/tmp/marshai/tasks/t1/meta.json",
  logPath: "/tmp/marshai/tasks/t1/output.log",
  outputPath: "/tmp/marshai/tasks/t1/last-message.txt",
};

describe("ClaudeAdapter", () => {
  const adapter = new ClaudeAdapter();

  it("builds claude -p spec with permission-mode, json-schema and stdin in the supplied cwd", () => {
    const spec = adapter.buildRunSpec(
      {
        cwd: "/repo",
        prompt: "Implement feature B",
        sandbox: "read-only",
        worktree: true,
        ephemeral: true,
        model: "sonnet",
      },
      profile,
      paths
    );

    expect(spec.command).toBe("claude");
    expect(spec.cwd).toBe("/repo");
    expect(spec.stdin).toBe("Implement feature B");
    expect(spec.args).toContain("-p");
    expect(spec.args).toContain("--output-format");
    expect(spec.args).toContain("json");
    expect(spec.args).toContain("--permission-mode");
    expect(spec.args).toContain("plan");
    expect(spec.args).toContain("--json-schema");
    expect(spec.args).toContain("--model");
    expect(spec.args).toContain("sonnet");
    expect(spec.args).not.toContain("--worktree");
    expect(spec.args).toContain("--no-session-persistence");
    expect(spec.args).toContain("--effort");
  });

  it("maps all sandbox modes and forwards profile env", () => {
    const profileWithEnv: ExecutorProfileConfig = {
      ...profile,
      env: { ...profile.env, CLAUDE_CONFIG_DIR: "/tmp/claude-alt" },
    };

    const rwSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Edit", sandbox: "workspace-write" },
      profileWithEnv,
      paths
    );
    expect(rwSpec.args[rwSpec.args.indexOf("--permission-mode") + 1]).toBe(
      "auto"
    );
    expect(rwSpec.env.CLAUDE_CONFIG_DIR).toBe("/tmp/claude-alt");

    const fullSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Auto", sandbox: "danger-full-access", effort: "max" },
      profileWithEnv,
      paths
    );
    expect(fullSpec.args[fullSpec.args.indexOf("--permission-mode") + 1]).toBe(
      "bypassPermissions"
    );
    expect(fullSpec.args[fullSpec.args.indexOf("--effort") + 1]).toBe("max");
  });

  it("builds claude resume and review specs", () => {
    const resumeSpec = adapter.buildResumeSpec(
      {
        cwd: "/repo",
        sessionId: "ses_claude_42",
        prompt: "Fix edge case",
        worktree: true,
      },
      profile,
      paths
    );
    expect(resumeSpec.args).not.toContain("--worktree");
    expect(resumeSpec.args).toContain("--resume");
    expect(resumeSpec.args).toContain("ses_claude_42");
    expect(resumeSpec.stdin).toBe("Fix edge case");

    const reviewSpec = adapter.buildReviewSpec(
      {
        cwd: "/repo",
        base: "main",
        instructions: "Check error handling",
      },
      profile,
      paths
    );
    expect(reviewSpec.args).toContain("--permission-mode");
    expect(reviewSpec.args).toContain("plan");
    expect(reviewSpec.stdin).toContain('base branch "main"');
    expect(reviewSpec.stdin).toContain("Check error handling");
    expect(reviewSpec.stdin).toContain("Report blocking defects in blockers");
    expect(reviewSpec.stdin).not.toContain("Objective Blocking Gate:");
    expect(reviewSpec.stdin).not.toContain("GATE_PROPOSAL:");
  });

  it("parses Claude JSON envelope stdout with structured_output and usage", () => {
    const stdout = JSON.stringify({
      type: "result",
      session_id: "dcf26960-2489-4fa7-b0bd-411eac57e6d8",
      is_error: false,
      result: "Done",
      structured_output: {
        status: "completed",
        summary: "CLAUDE_OK",
        changed_files: ["src/a.ts"],
        commands_run: [{ command: "pnpm test", passed: true, notes: "ok" }],
        blockers: [],
        next_steps: [],
      },
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_read_input_tokens: 50,
      },
    });

    const parsed = adapter.parseFinalOutput({
      stdout,
      stderr: "",
      outputPath: paths.outputPath,
    });

    expect(parsed.sessionId).toBe("dcf26960-2489-4fa7-b0bd-411eac57e6d8");
    expect(parsed.tokensUsed).toBe(200);
    expect(parsed.result?.summary).toBe("CLAUDE_OK");
    expect(parsed.error).toBeUndefined();
  });

  it("captures auth or runtime errors from Claude JSON envelope", () => {
    const stdout = JSON.stringify({
      session_id: "1bc169a9-d090-4c24-b521-4545d0a70860",
      is_error: true,
      result: "Not logged in · Please run /login",
    });
    const parsed = adapter.parseFinalOutput({
      stdout,
      stderr: "",
      outputPath: paths.outputPath,
    });
    expect(parsed.sessionId).toBe("1bc169a9-d090-4c24-b521-4545d0a70860");
    expect(parsed.error).toBe("Not logged in · Please run /login");
  });

  it("fails fast for headless workspace-write when probed Claude CLI lacks permission-mode auto", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-claude-noauto-"));
    try {
      const legacyBin = path.join(dir, "claude-legacy");
      fs.writeFileSync(
        legacyBin,
        `#!/bin/sh\necho '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "bypassPermissions", "plan")'\n`,
        { mode: 0o755 }
      );
      const legacyProfile: ExecutorProfileConfig = {
        adapter: "claude",
        enabled: true,
        command: legacyBin,
        sandbox: "workspace-write",
        useOutputSchema: false,
      };
      expect(() =>
        adapter.buildRunSpec({ cwd: dir, prompt: "Edit" }, legacyProfile, paths)
      ).toThrow(/does not support --permission-mode auto/i);

      const roSpec = adapter.buildRunSpec(
        { cwd: dir, prompt: "Inspect", sandbox: "read-only" },
        legacyProfile,
        paths
      );
      expect(roSpec.args[roSpec.args.indexOf("--permission-mode") + 1]).toBe("plan");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
