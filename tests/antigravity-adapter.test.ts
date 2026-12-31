import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import type { ExecutorProfileConfig, TaskPaths } from "../src/types.js";

const profile: ExecutorProfileConfig = {
  adapter: "antigravity",
  enabled: true,
  command: "agy",
  model: "example-model",
  sandbox: "workspace-write",
  useOutputSchema: true,
  // Isolate synthetic unit specs from host-installed agy CLI binaries on PATH.
  env: { PATH: "" },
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
        worktree: true,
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
      "example-model",
      "-p",
      "Implement feature C",
    ]);
  });

  it("maps workspace-write and danger-full-access modes, forwards env, and builds resume/review specs", () => {
    const profileWithEnv: ExecutorProfileConfig = {
      ...profile,
      env: { ...profile.env, ANTIGRAVITY_HOME: "/tmp/agy-alt" },
    };

    const rwSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Edit", sandbox: "workspace-write" },
      profileWithEnv,
      paths
    );
    expect(rwSpec.args.slice(0, 3)).toEqual(["--mode", "auto", "--sandbox"]);
    expect(rwSpec.args.filter((a) => a === "--sandbox")).toHaveLength(1);
    expect(rwSpec.env.ANTIGRAVITY_HOME).toBe("/tmp/agy-alt");

    const autoSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Auto", sandbox: "danger-full-access", effort: "max" },
      profileWithEnv,
      paths
    );
    expect(autoSpec.args.slice(0, 2)).toEqual(["--mode", "auto"]);
    expect(autoSpec.args).not.toContain("--sandbox");
    expect(autoSpec.args[autoSpec.args.indexOf("--effort") + 1]).toBe("max");

    const resumeSpec = adapter.buildResumeSpec(
      {
        cwd: "/repo",
        sessionId: "42a5a22e-d842-4736-ab23-1a66f8e0b353",
        prompt: "Continue",
        worktree: true,
        effort: "medium",
      },
      profile,
      paths
    );
    expect(resumeSpec.args).not.toContain("--worktree");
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
    expect(reviewSpec.args).not.toContain("--sandbox");
    expect(reviewSpec.args.at(-1)).toContain('commit "deadbeef"');
    expect(reviewSpec.args.at(-1)).toContain("Report blocking defects in blockers");
    expect(reviewSpec.args.at(-1)).not.toContain("Objective Blocking Gate:");
    expect(reviewSpec.args.at(-1)).not.toContain("GATE_PROPOSAL:");
  });

  it("rejects unsupported ephemeral execution", () => {
    expect(() =>
      adapter.buildRunSpec(
        { cwd: "/repo", prompt: "Run", ephemeral: true },
        profile,
        paths
      )
    ).toThrow(/does not support "ephemeral: true"/);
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

  it("strips both --mode and --sandbox when resume inherits sandbox, handles embedded model tier suffixes, and fails fast if CLI lacks --sandbox", () => {
    const inheritProfile: ExecutorProfileConfig = {
      adapter: "antigravity",
      enabled: true,
      command: "nonexistent-agy-test-bin",
      useOutputSchema: false,
      env: { PATH: "" },
    };
    const inheritSpec = adapter.buildResumeSpec(
      { cwd: "/repo", sessionId: "conv-1", prompt: "Follow up" },
      inheritProfile,
      paths
    );
    expect(inheritSpec.args).not.toContain("--mode");
    expect(inheritSpec.args).not.toContain("--sandbox");

    const matchingTierSpec = adapter.buildRunSpec(
      { cwd: "/repo", prompt: "Work", model: "gemini-3-pro-high", effort: "high", useOutputSchema: false },
      { ...inheritProfile, extraArgs: ["--effort", "low", "--disable-slash-commands"] },
      paths
    );
    expect(matchingTierSpec.args).not.toContain("--effort");
    expect(matchingTierSpec.args).toContain("--disable-slash-commands");
    expect(matchingTierSpec.args[matchingTierSpec.args.indexOf("--model") + 1]).toBe("gemini-3-pro-high");

    expect(() =>
      adapter.buildRunSpec(
        { cwd: "/repo", prompt: "Work", model: "gemini-3-pro-high", effort: "low", useOutputSchema: false },
        inheritProfile,
        paths
      )
    ).toThrow(/conflicts with Antigravity model gemini-3-pro-high/i);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-agy-nosandbox-"));
    try {
      const legacyBin = path.join(dir, "agy-legacy");
      fs.writeFileSync(
        legacyBin,
        "#!/bin/sh\necho 'Usage of agy:\n  --mode  Execution mode (accept-edits, auto, plan)\n  --output-format  json'\n",
        { mode: 0o755 }
      );
      const legacyProfile: ExecutorProfileConfig = {
        adapter: "antigravity",
        enabled: true,
        command: legacyBin,
        sandbox: "workspace-write",
        useOutputSchema: false,
      };
      expect(() =>
        adapter.buildRunSpec({ cwd: dir, prompt: "Edit" }, legacyProfile, paths)
      ).toThrow(/does not support --sandbox/i);

      const roSpec = adapter.buildRunSpec(
        { cwd: dir, prompt: "Inspect", sandbox: "read-only" },
        legacyProfile,
        paths
      );
      expect(roSpec.args.slice(0, 2)).toEqual(["--mode", "plan"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
