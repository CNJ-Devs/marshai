import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getBuiltinAdapter } from "exogent/adapters";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter, getAdapter } from "../src/adapters/index.js";
import type { TaskPaths } from "../src/types.js";

const paths: TaskPaths = {
  taskDir: "/mock", outputPath: "/mock/out", schemaPath: "/mock/schema",
  metaPath: "/mock/meta", logPath: "/mock/log",
};
const kinds = ["codex", "claude", "antigravity", "opencode", "cursor", "custom"] as const;

afterEach(() => { vi.restoreAllMocks(); });

describe("Exogent CLI compatibility", () => {
  it.each(kinds)("delegates %s run, resume and review while retaining launcher and prompt contracts", kind => {
    const build = vi.spyOn(getBuiltinAdapter(kind), "buildInvocation");
    const adapter = getAdapter(kind);
    const prompt = "--model=literal {{cwd}}";
    const req = { cwd: "/mock", prompt, useOutputSchema: false };
    const profile = {
      adapter: kind, command: "private-launcher", enabled: true, env: { LOCAL_SETTING: "keep" },
      runArgs: ["{{prompt}}"], resumeArgs: ["{{session_id}}", "{{prompt}}"],
    };
    const run = adapter.buildRunSpec(req, profile, paths);
    const resumed = adapter.buildResumeSpec({ ...req, sessionId: "resume-id" }, profile, paths);
    const review = adapter.buildReviewSpec({ cwd: "/mock", useOutputSchema: false }, profile, paths);
    expect(build).toHaveBeenCalledTimes(3);
    for (const spec of [run, resumed, review]) {
      expect(spec).toMatchObject({ command: profile.command, cwd: "/mock", env: profile.env });
    }
    expect(run.stdin ?? run.args.at(-1)).toBe(prompt);
    expect(resumed.stdin ?? resumed.args.at(-1)).toBe(prompt);
    expect(resumed.args).toContain("resume-id");
    expect(review.stdin ?? review.args.at(-1)).toContain("independent read-only code review");
  });

  it("keeps option-like values, unrelated profile overrides and the literal tail on resume", () => {
    const req = {
      cwd: "/mock", prompt: "--effort", model: "--model", sessionId: "--resume",
      effort: "low" as const, useOutputSchema: false,
    };
    const profile = {
      command: "launcher", enabled: true, env: { PATH: "" },
      extraArgs: ["--effort", "--effort=high", "--model", "legacy", "--", "--effort=tail"],
    };
    const claude = getAdapter("claude").buildResumeSpec(req, { ...profile, adapter: "claude" }, paths);
    expect(claude.args).toEqual([
      "-p", "--resume", "--resume", "--output-format", "json", "--model", "--model",
      "--model", "legacy", "--effort", "low", "--", "--effort=tail",
    ]);
    expect(claude.stdin).toBe(req.prompt);
    const agy = getAdapter("antigravity").buildResumeSpec(req, { ...profile, adapter: "antigravity" }, paths);
    expect(agy.args).toEqual([
      "--resume", "--resume", "--output-format", "json", "--model", "--model",
      "--model", "legacy", "--effort", "low", "-p", req.prompt, "--", "--effort=tail",
    ]);
    const codex = getAdapter("codex").buildResumeSpec({ ...req, model: "-c" }, {
      ...profile, adapter: "codex",
      extraArgs: ["-c", "a=1", "--config", "--", "--config=model_reasoning_effort='high'", "--", "-c", "b=2"],
    }, paths);
    expect(codex.args).toEqual([
      "exec", "resume", "--json", "-o", paths.outputPath, "-m", "-c",
      "-c", "a=1", "--config", "--", "-c", 'model_reasoning_effort="low"', "--", "-c", "b=2", "--resume", "-",
    ]);
    const cursor = getAdapter("cursor").buildResumeSpec(req, { ...profile, adapter: "cursor" }, paths);
    expect(cursor.args).toEqual([
      "-p", "--output-format", "stream-json", "--trust", "--workspace", req.cwd, "--resume", "--resume",
      "--sandbox", "enabled", "--force", "--model", "--model", ...profile.extraArgs, "--", req.prompt,
    ]);
    const openCode = getAdapter("opencode").buildResumeSpec(req, {
      ...profile, adapter: "opencode", extraArgs: ["--variant", "--", "--variant=tail"],
    }, paths);
    expect(openCode.args).toEqual([
      "run", "--format", "json", "-s", "--resume", "-m", "--model#low",
      "--", "--variant=tail", req.prompt,
    ]);
  });

  it("expands mixed custom templates once and leaves unrecognized placeholders and launcher extras literal", () => {
    const prompt = "{{cwd}} -- {{schema_path}}";
    const spec = getAdapter("custom").buildRunSpec({ cwd: "/mock", prompt, sandbox: "read-only" }, {
      adapter: "custom", command: "custom", enabled: true, model: "{{output_path}}",
      runArgs: ["{{model}}", "{{prompt}}:{{output_path}}", "{{schema_path}}", "{{sandbox}}", "{{schema_file}}"],
      extraArgs: ["{{prompt}}"],
    }, paths);
    expect(spec.args).toEqual([
      "{{output_path}}", prompt + ":/mock/out", "/mock/schema", "read-only", "{{schema_file}}", "{{prompt}}",
    ]);
    expect(spec.stdin).toBeUndefined();
  });

  it("keeps a custom false Claude schema distinct from disabling the schema option", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-claude-schema-"));
    try {
      const file = path.join(dir, "schema.json");
      fs.writeFileSync(file, "false\n");
      const adapter = new ClaudeAdapter(file);
      const profile = { adapter: "claude" as const, command: "claude", enabled: true, env: { PATH: "" } };
      const req = { cwd: dir, prompt: "test" };
      const { args } = adapter.buildRunSpec(req, profile, paths);
      expect(args.slice(-2)).toEqual(["--json-schema", "false"]);
      expect(adapter.buildRunSpec({ ...req, useOutputSchema: false }, profile, paths).args)
        .not.toContain("--json-schema");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps Cursor block boundaries and OpenCode step totals when reading native answer events", () => {
    const cursor = vi.spyOn(getBuiltinAdapter("cursor"), "readEvent");
    const openCode = vi.spyOn(getBuiltinAdapter("opencode"), "readEvent");
    const input = { stderr: "", outputPath: "" };
    const content = [" First ", "  ", " Second "].map(text => ({ type: "text", text }));
    expect(getAdapter("cursor").parseFinalOutput!({
      ...input, stdout: JSON.stringify({ type: "assistant", message: { content } }),
    }).rawLastMessage).toBe("First\nSecond");
    const stdout = [
      { type: "text", part: { text: " Answer " } },
      { type: "step_finish", part: { tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } } } },
    ].map(frame => JSON.stringify(frame)).join("\n");
    expect(getAdapter("opencode").parseFinalOutput!({ ...input, stdout }))
      .toMatchObject({ rawLastMessage: "Answer", tokensUsed: 15 });
    expect(cursor).toHaveBeenCalled();
    expect(openCode).toHaveBeenCalled();
  });
});
