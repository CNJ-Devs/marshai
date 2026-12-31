import { EventEmitter } from "node:events";
import { execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { CustomAdapter } from "../src/adapters/custom.js";
import { OpenCodeAdapter } from "../src/adapters/opencode.js";
import { buildGitReviewPrompt, parseJsonEnvelopeOutput } from "../src/adapters/parse.js";
import { getDefaultConfig, saveConfig } from "../src/config.js";
import { TaskRunner } from "../src/runner.js";
import { createMarshaiServer } from "../src/server.js";
import type { ExecutorProfileConfig, SpawnFn, TaskPaths } from "../src/types.js";
import { parseLogText } from "../src/ui/log-parser.js";
import { initRepo, isolatedDefaultConfig, useRepoTemplate } from "./runner-lifecycle-fixture.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-issue32-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChildProcess extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();

  kill(): boolean {
    this.emit("close", null);
    return true;
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const seedSampleGitRepo = useRepoTemplate((repo) => {
  initRepo(repo);
  fs.writeFileSync(path.join(repo, "base.ts"), "export const base = 1;\n", "utf8");
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "initial commit"
  );
  const baseSha = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "base-branch");

  fs.writeFileSync(path.join(repo, "base.ts"), "export const base = 2;\n", "utf8");
  git(repo, "add", "base.ts");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "update base"
  );
  const headSha = git(repo, "rev-parse", "HEAD");
  return `${baseSha}:${headSha}`;
});

function createSampleGitRepo(): { repo: string; baseSha: string; headSha: string } {
  const repo = makeTempDir("marshai-git-review-");
  const [baseSha, headSha] = seedSampleGitRepo(repo).split(":");

  // Add staged, unstaged, and untracked changes
  fs.writeFileSync(path.join(repo, "staged.ts"), "export const staged = true;\n", "utf8");
  git(repo, "add", "staged.ts");
  fs.writeFileSync(path.join(repo, "base.ts"), "export const base = 3;\n", "utf8");
  fs.writeFileSync(path.join(repo, "untracked.ts"), "export const u = 1;\n", "utf8");

  return { repo, baseSha: baseSha!, headSha: headSha! };
}

const dummyPaths: TaskPaths = {
  taskDir: "/tmp/marshai/tasks/t_issue32",
  metaPath: "/tmp/marshai/tasks/t_issue32/meta.json",
  logPath: "/tmp/marshai/tasks/t_issue32/output.log",
  outputPath: "/tmp/marshai/tasks/t_issue32/last-message.txt",
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Issue #32 and sibling adapter error / read-only plan-mode reliability", () => {
  it("fails tasks when agy --mode plan aborts on denied_actions with exitCode=0 and status=SUCCESS", async () => {
    const agyAbortEnvelope = JSON.stringify({
      conversation_id: "agy_conv_denied_1",
      status: "SUCCESS",
      response: "I'll start by verifying the snapshot state (read-only), then do the white-box review.\n",
      duration_seconds: 26.88,
      num_turns: 1,
      denied_actions: [{ action: "command", display_name: "Bash" }],
    });

    const parsed = parseJsonEnvelopeOutput(agyAbortEnvelope);
    expect(parsed.sessionId).toBe("agy_conv_denied_1");
    expect(parsed.result).toBeUndefined();
    expect(parsed.error).toMatch(/Bash/i);
    expect(parsed.error).toMatch(/codex-readonly/i);

    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    let capturedPrompt = "";
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      capturedPrompt = args[args.indexOf("-p") + 1] ?? "";
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stdout.write(`${agyAbortEnvelope}\n`);
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const record = await runner.run({
      cwd: repo,
      executor: "antigravity-readonly",
      prompt: "Verify snapshot state and audit src/server.ts",
      waitMs: 5000,
    });

    expect(capturedPrompt).toMatch(/read-only plan mode/i);
    expect(record.status).toBe("failed");
    expect(record.exitCode).toBe(0);
    expect(record.error).toMatch(/Bash/i);
    expect(record.rawLastMessage).toContain("verifying the snapshot state");

    // Also fails when useOutputSchema is false (plain markdown run aborted on turn 1).
    const rawModeRecord = await runner.run({
      cwd: repo,
      executor: "antigravity-readonly",
      prompt: "Write a markdown audit",
      useOutputSchema: false,
      waitMs: 5000,
    });
    expect(rawModeRecord.status).toBe("failed");
    expect(rawModeRecord.error).toMatch(/Bash/i);
  });

  it("does not falsely fail when denied_actions occurred earlier but a valid completed structured_output was returned", () => {
    const recovered = parseJsonEnvelopeOutput(
      JSON.stringify({
        conversation_id: "agy_conv_recovered",
        status: "SUCCESS",
        denied_actions: [{ action: "command", display_name: "Bash" }],
        structured_output: {
          status: "completed",
          summary: "Recovered using Read/Search tools",
          changed_files: [],
          commands_run: [],
          blockers: [],
          next_steps: [],
        },
      })
    );
    expect(recovered.result?.summary).toBe("Recovered using Read/Search tools");
    expect(recovered.error).toBeUndefined();
  });

  it("fails tasks when Claude, OpenCode, Cursor, Custom, or Codex emit error envelopes/events with exitCode=0", async () => {
    // Claude permission_denials + subtype error_* + object error
    const claudeDenied = parseJsonEnvelopeOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "ses_claude_denied",
        is_error: false,
        result: "I tried to run git diff but Bash was denied.",
        permission_denials: [{ tool_name: "Bash", tool_use_id: "tu_1", tool_input: { command: "git diff" } }],
      })
    );
    expect(claudeDenied.error).toMatch(/Bash/i);

    const claudeMaxTurns = parseJsonEnvelopeOutput(
      JSON.stringify({
        type: "result",
        subtype: "error_max_turns",
        session_id: "ses_claude_turns",
        is_error: false,
      })
    );
    expect(claudeMaxTurns.error).toMatch(/error_max_turns/i);

    const claudeObjErr = parseJsonEnvelopeOutput(
      JSON.stringify({
        session_id: "ses_claude_obj_err",
        is_error: true,
        error: { message: "Overloaded upstream" },
      })
    );
    expect(claudeObjErr.error).toBe("Overloaded upstream");

    // Cursor stream-json permission_denials & error_max_turns
    const cursor = new CursorAdapter();
    const cursorDenied = cursor.parseFinalOutput({
      stdout: [
        JSON.stringify({ type: "system", subtype: "init", session_id: "cur_denied" }),
        JSON.stringify({
          type: "result",
          session_id: "cur_denied",
          is_error: false,
          result: "Cannot run shell",
          denied_actions: [{ action: "shell", display_name: "Shell" }],
        }),
      ].join("\n"),
      stderr: "",
      outputPath: dummyPaths.outputPath,
    });
    expect(cursorDenied.error).toMatch(/Shell/i);

    const cursorSubtypeErr = cursor.parseFinalOutput({
      stdout: JSON.stringify({
        type: "result",
        subtype: "error_max_turns",
        is_error: false,
        error: { message: "Turn budget exceeded" },
      }),
      stderr: "",
      outputPath: dummyPaths.outputPath,
    });
    expect(cursorSubtypeErr.error).toBe("Turn budget exceeded");

    // Custom JSONL turn.failed & denied_actions
    const custom = new CustomAdapter();
    const customTurnFailed = custom.parseFinalOutput({
      stdout: [
        JSON.stringify({ thread_id: "thr_custom" }),
        JSON.stringify({ type: "turn.failed", error: { message: "Model quota exhausted" } }),
      ].join("\n"),
      stderr: "",
      outputPath: dummyPaths.outputPath,
    });
    expect(customTurnFailed.error).toBe("Model quota exhausted");

    // Runner exitCode=0 with Claude is_error=true, OpenCode type=error, and Codex turn.failed
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    let step = 0;
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const idx = step++;
      const child = new FakeChildProcess();
      const finish = () => {
        if (idx === 0) {
          // Claude exitCode=0 with is_error: true
          child.stdout.write(
            JSON.stringify({
              type: "result",
              session_id: "ses_c0",
              is_error: true,
              result: "Not logged in",
            }) + "\n"
          );
        } else if (idx === 1) {
          // OpenCode exitCode=0 with type=error
          child.stdout.write(
            JSON.stringify({
              type: "error",
              sessionID: "ses_oc0",
              error: { data: { message: "Provider rate limited" } },
            }) + "\n"
          );
        } else if (idx === 2) {
          // Codex exitCode=0 with turn.failed
          child.stdout.write(
            [
              JSON.stringify({ type: "thread.started", thread_id: "thr_codex_fail" }),
              JSON.stringify({ type: "turn.failed", error: { message: "Quota exceeded" } }),
            ].join("\n") + "\n"
          );
        } else {
          // Codex transient reconnect error followed by turn.completed and structured output
          const outPath = args[args.indexOf("-o") + 1]!;
          fs.writeFileSync(
            outPath,
            JSON.stringify({
              status: "completed",
              summary: "Recovered after reconnect",
              changed_files: [],
              commands_run: [],
              blockers: [],
              next_steps: [],
            }),
            "utf8"
          );
          child.stdout.write(
            [
              JSON.stringify({ type: "thread.started", thread_id: "thr_codex_ok" }),
              JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }),
              JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
            ].join("\n") + "\n"
          );
        }
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      };

      if (idx === 0 || idx >= 2) {
        child.stdin.resume();
        child.stdin.on("end", finish);
      } else {
        queueMicrotask(finish);
      }
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });

    const claudeRec = await runner.run({ cwd: repo, executor: "claude-readonly", prompt: "Audit", waitMs: 5000 });
    expect(claudeRec.status).toBe("failed");
    expect(claudeRec.error).toBe("Not logged in");

    const ocRec = await runner.run({ cwd: repo, executor: "opencode", prompt: "Audit", waitMs: 5000 });
    expect(ocRec.status).toBe("failed");
    expect(ocRec.error).toBe("Provider rate limited");

    const codexFailRec = await runner.run({ cwd: repo, executor: "codex", prompt: "Audit", waitMs: 5000 });
    expect(codexFailRec.status).toBe("failed");
    expect(codexFailRec.error).toBe("Quota exceeded");

    const codexRecoverRec = await runner.run({ cwd: repo, executor: "codex", prompt: "Audit", waitMs: 5000 });
    expect(codexRecoverRec.status).toBe("completed");
    expect(codexRecoverRec.error).toBeUndefined();
    expect(codexRecoverRec.result?.summary).toBe("Recovered after reconnect");
  });

  it("pre-collects bounded inline Git review context without shell instructions for plan-mode adapters while keeping Codex shell-based", () => {
    const { repo, baseSha, headSha } = createSampleGitRepo();

    const agyAdapter = new AntigravityAdapter("/abs/schema.json");
    const claudeAdapter = new ClaudeAdapter();
    const cursorAdapter = new CursorAdapter();
    const opencodeAdapter = new OpenCodeAdapter();
    const codexAdapter = new CodexAdapter("/abs/schema.json");
    const cfg = isolatedDefaultConfig();

    const agySpec = agyAdapter.buildReviewSpec(
      { cwd: repo, base: "base-branch", instructions: "Focus on regressions" },
      cfg.executors["antigravity-readonly"]!,
      dummyPaths
    );
    const agyPrompt = agySpec.args.at(-1)!;
    expect(agyPrompt).toContain(`merge-base ${baseSha}`);
    expect(agyPrompt).toMatch(/Do NOT invoke Bash or shell commands/i);
    expect(agyPrompt).toContain("export const base = 2;");
    expect(agyPrompt).toContain("export const staged = true;");
    expect(agyPrompt).toContain("export const base = 3;");
    expect(agyPrompt).toContain("untracked.ts");
    expect(agyPrompt).not.toContain(`(git diff ${baseSha}..HEAD)`);

    const agyCommitSpec = agyAdapter.buildReviewSpec(
      { cwd: repo, commit: headSha },
      cfg.executors["antigravity-readonly"]!,
      dummyPaths
    );
    expect(agyCommitSpec.args.at(-1)).toContain(headSha);
    expect(agyCommitSpec.args.at(-1)).toContain("export const base = 2;");

    const claudeSpec = claudeAdapter.buildReviewSpec(
      { cwd: repo, base: "base-branch" },
      cfg.executors["claude-readonly"]!,
      dummyPaths
    );
    expect(claudeSpec.stdin).toMatch(/Do NOT invoke Bash or shell commands/i);
    expect(claudeSpec.stdin).toContain("export const base = 2;");

    const cursorSpec = cursorAdapter.buildReviewSpec(
      { cwd: repo, uncommitted: true },
      cfg.executors["cursor-readonly"]!,
      dummyPaths
    );
    expect(cursorSpec.args.at(-1)).toMatch(/Do NOT invoke Bash or shell commands/i);
    expect(cursorSpec.args.at(-1)).toContain("staged.ts");

    // Windows mixed-case Path + empty PATH override (and later non-empty PATH overriding earlier Path)
    // still lets read-only git inspection run cleanly using the winning PATH entry.
    const mixedPathCursorSpec = cursorAdapter.buildReviewSpec(
      { cwd: repo, uncommitted: true },
      {
        ...cfg.executors["cursor-readonly"]!,
        env: { Path: process.env.PATH ?? "", PATH: "" },
      },
      dummyPaths
    );
    expect(mixedPathCursorSpec.args.at(-1)).toContain("staged.ts");

    const overriddenMixedPathPrompt = buildGitReviewPrompt(
      { cwd: repo, uncommitted: true },
      {
        noShell: true,
        env: { Path: "/nonexistent-first-path-entry", PATH: process.env.PATH ?? "" },
      }
    );
    expect(overriddenMixedPathPrompt).toContain("staged.ts");

    const opencodeSpec = opencodeAdapter.buildReviewSpec(
      { cwd: repo, uncommitted: true },
      cfg.executors["opencode-readonly"]!,
      dummyPaths
    );
    expect(opencodeSpec.args.at(-1)).toMatch(/Do NOT invoke Bash or shell commands/i);
    expect(opencodeSpec.args.at(-1)).toContain("staged.ts");

    // Codex read-only still uses native read-only shell commands
    const codexSpec = codexAdapter.buildReviewSpec(
      { cwd: repo, base: "base-branch" },
      cfg.executors["codex-readonly"]!,
      dummyPaths
    );
    expect(codexSpec.stdin).toContain(`git diff ${baseSha}..HEAD`);

    // Large diffs stay bounded well under Linux MAX_ARG_STRLEN (128 KiB) for argv-passed adapters
    fs.writeFileSync(path.join(repo, "huge.txt"), `${"A".repeat(120_000)}\n`, "utf8");
    git(repo, "add", "huge.txt");
    const boundedSpec = agyAdapter.buildReviewSpec(
      { cwd: repo, uncommitted: true },
      cfg.executors["antigravity-readonly"]!,
      dummyPaths
    );
    const boundedPrompt = boundedSpec.args.at(-1)!;
    expect(Buffer.byteLength(boundedPrompt, "utf8")).toBeLessThan(64_000);
    expect(boundedPrompt).toContain("huge.txt");
    expect(boundedPrompt).toMatch(/truncated/i);

    // Invalid ref still fails fast in a real git repo
    expect(() =>
      agyAdapter.buildReviewSpec(
        { cwd: repo, base: "nonexistent-ref-xyz" },
        cfg.executors["antigravity-readonly"]!,
        dummyPaths
      )
    ).toThrow(/Failed to resolve Git base ref/);
  });

  it("enforces effort validation and precedence over profile.extraArgs across Antigravity, Claude, and OpenCode", () => {
    const agyAdapter = new AntigravityAdapter("/abs/schema.json");
    const claudeAdapter = new ClaudeAdapter();
    const opencodeAdapter = new OpenCodeAdapter();

    const agyProfile: ExecutorProfileConfig = {
      adapter: "antigravity",
      enabled: true,
      command: "agy",
      sandbox: "workspace-write",
      extraArgs: ["--effort", "high", "--effort=xhigh", "--disable-slash-commands"],
      env: { PATH: "" },
    };
    const agyRun = agyAdapter.buildRunSpec(
      { cwd: "/repo", prompt: "Fix", effort: "low" },
      agyProfile,
      dummyPaths
    );
    expect(agyRun.args.filter((a) => a === "--effort" || a.startsWith("--effort="))).toEqual(["--effort"]);
    expect(agyRun.args[agyRun.args.indexOf("--effort") + 1]).toBe("low");
    expect(agyRun.args).toContain("--disable-slash-commands");
    expect(() =>
      agyAdapter.buildRunSpec({ cwd: "/repo", prompt: "Fix", effort: "persistent" }, agyProfile, dummyPaths)
    ).toThrow(/does not support effort="persistent"/);
    expect(() =>
      agyAdapter.buildRunSpec({ cwd: "/repo", prompt: "Fix", effort: "ultra" }, agyProfile, dummyPaths)
    ).toThrow(/does not support effort="ultra"/);

    const claudeProfile: ExecutorProfileConfig = {
      adapter: "claude",
      enabled: true,
      command: "claude",
      sandbox: "workspace-write",
      extraArgs: ["--effort", "high", "--effort=low", "--verbose"],
      env: { PATH: "" },
    };
    const claudeRun = claudeAdapter.buildRunSpec(
      { cwd: "/repo", prompt: "Fix", effort: "max" },
      claudeProfile,
      dummyPaths
    );
    expect(claudeRun.args.filter((a) => a === "--effort" || a.startsWith("--effort="))).toEqual(["--effort"]);
    expect(claudeRun.args[claudeRun.args.indexOf("--effort") + 1]).toBe("max");
    expect(claudeRun.args).toContain("--verbose");
    expect(() =>
      claudeAdapter.buildRunSpec({ cwd: "/repo", prompt: "Fix", effort: "persistent" }, claudeProfile, dummyPaths)
    ).toThrow(/does not support effort="persistent"/);

    const ocProfile: ExecutorProfileConfig = {
      adapter: "opencode",
      enabled: true,
      command: "opencode",
      model: "openai/gpt-5",
      sandbox: "workspace-write",
      extraArgs: ["--variant", "high", "--variant=max", "--share"],
      env: { PATH: "" },
    };
    const ocRun = opencodeAdapter.buildRunSpec(
      { cwd: "/repo", prompt: "Fix", effort: "low", useOutputSchema: false },
      ocProfile,
      dummyPaths
    );
    expect(ocRun.args[ocRun.args.indexOf("-m") + 1]).toBe("openai/gpt-5#low");
    expect(ocRun.args.filter((a) => a === "--variant" || a.startsWith("--variant="))).toEqual([]);
    expect(ocRun.args).toContain("--share");
    expect(() =>
      opencodeAdapter.buildRunSpec(
        { cwd: "/repo", prompt: "Fix", effort: "low", useOutputSchema: false },
        { ...ocProfile, model: undefined },
        dummyPaths
      )
    ).toThrow(/OpenCode v2 requires --model provider\/model#variant/i);
  });

  it("preserves sandbox mode on resume across Antigravity, Claude, OpenCode, and Cursor", async () => {
    const home = makeTempDir("marshai-home-");
    const repo = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    saveConfig(isolatedDefaultConfig(), configPath);

    const spawnedArgs: string[][] = [];
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      spawnedArgs.push([...args]);
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({
            conversation_id: "agy_resume_ro_1",
            status: "SUCCESS",
            structured_output: {
              status: "completed",
              summary: "ok",
              changed_files: [],
              commands_run: [],
              blockers: [],
              next_steps: [],
            },
          }) + "\n"
        );
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    };

    const runner = new TaskRunner({ marshaiHome: home, configPath, spawnFn: fakeSpawn });
    const initial = await runner.run({
      cwd: repo,
      executor: "antigravity",
      sandbox: "read-only",
      prompt: "Audit file A",
      waitMs: 5000,
    });
    expect(initial.sandbox).toBe("read-only");

    const resumed = await runner.resume({
      taskId: initial.taskId,
      prompt: "Audit file B",
      waitMs: 5000,
    });
    expect(resumed.sandbox).toBe("read-only");
    expect(spawnedArgs[1]).toContain("--mode");
    expect(spawnedArgs[1]![spawnedArgs[1]!.indexOf("--mode") + 1]).toBe("plan");

    // Claude, OpenCode, and Cursor resume specs also preserve sandbox mode
    const isolatedCfg = isolatedDefaultConfig();
    const claudeAdapter = new ClaudeAdapter();
    const claudeResume = claudeAdapter.buildResumeSpec(
      { cwd: "/repo", sessionId: "ses_c", prompt: "Continue", sandbox: "read-only" },
      isolatedCfg.executors.claude!,
      dummyPaths
    );
    expect(claudeResume.args[claudeResume.args.indexOf("--permission-mode") + 1]).toBe("plan");

    const ocAdapter = new OpenCodeAdapter();
    const ocResume = ocAdapter.buildResumeSpec(
      { cwd: "/repo", sessionId: "ses_o", prompt: "Continue", sandbox: "read-only", useOutputSchema: false },
      isolatedCfg.executors.opencode!,
      dummyPaths
    );
    expect(ocResume.args[ocResume.args.indexOf("--agent") + 1]).toBe("plan");

    const curAdapter = new CursorAdapter();
    const curResume = curAdapter.buildResumeSpec(
      { cwd: "/repo", sessionId: "ses_cur", prompt: "Continue", sandbox: "read-only", useOutputSchema: false },
      isolatedCfg.executors.cursor!,
      dummyPaths
    );
    expect(curResume.args[curResume.args.indexOf("--mode") + 1]).toBe("plan");
    expect(curResume.args).not.toContain("-f");
  });

  it("surfaces denied_actions and permission_denials as error events in UI log timeline and documents no-shell readonly profiles", () => {
    const agyTimeline = parseLogText(
      JSON.stringify({
        conversation_id: "agy_conv_1",
        status: "SUCCESS",
        response: "I'll start by checking git status.",
        denied_actions: [{ action: "command", display_name: "Bash" }],
      }),
      { adapter: "antigravity" }
    );
    expect(agyTimeline.events[0]).toMatchObject({
      kind: "error",
      status: "failed",
      severity: "error",
    });
    expect(agyTimeline.events[0]?.title).toMatch(/Bash/i);

    const claudeTimeline = parseLogText(
      JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "ses_c_1",
        is_error: false,
        result: "Unable to run Bash",
        permission_denials: [{ tool_name: "Bash" }],
      }),
      { adapter: "claude" }
    );
    expect(claudeTimeline.events[0]).toMatchObject({
      kind: "error",
      status: "failed",
      severity: "error",
    });

    const cfg = getDefaultConfig();
    expect(cfg.executors["antigravity-readonly"]?.description).toMatch(/no Bash\/shell|file-read/i);
    expect(cfg.executors["antigravity-readonly"]?.description).toMatch(/codex-readonly/i);
    expect(cfg.executors["claude-readonly"]?.description).toMatch(/no .*Bash\/shell|file-read/i);
  });

  it("handles recovered intermediate failures, bare StructuredTaskResult(failed), double-dash extraArgs, UTF-8 boundaries, and >2MiB Codex runs", async () => {
    // 1. Bare top-level StructuredTaskResult with status="failed" is NOT misclassified as a CLI envelope error
    const bareFailed = parseJsonEnvelopeOutput(
      JSON.stringify({
        status: "failed",
        summary: "3 unit tests failed",
        changed_files: [],
        commands_run: [{ command: "pnpm test", passed: false, notes: "3 failed" }],
        blockers: ["Assertion failed"],
        next_steps: [],
      })
    );
    expect(bareFailed.result?.status).toBe("failed");
    expect(bareFailed.error).toBeUndefined();

    // 2. status="ERROR" + denied_actions with no explicit error text surfaces denied_actions instead of generic fallback
    const statusErrDenied = parseJsonEnvelopeOutput(
      JSON.stringify({
        status: "ERROR",
        denied_actions: [{ action: "command", display_name: "Bash" }],
      })
    );
    expect(statusErrDenied.error).toMatch(/Bash \(command\)/);

    // 3. CursorAdapter intermediate failed tool_call + transient error superseded by terminal success result
    const cursor = new CursorAdapter();
    const cursorRecovered = cursor.parseFinalOutput({
      stdout: [
        JSON.stringify({ type: "system", subtype: "init", session_id: "cur_ok" }),
        JSON.stringify({ type: "tool_call", subtype: "completed", status: "failed", tool_call: { bash: { exit_code: 1 } } }),
        JSON.stringify({ type: "error", message: "Transient stream hiccup" }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          session_id: "cur_ok",
          is_error: false,
          result: JSON.stringify({
            status: "completed",
            summary: "Recovered cleanly",
            changed_files: [],
            commands_run: [],
            blockers: [],
            next_steps: [],
          }),
        }),
      ].join("\n"),
      stderr: "",
      outputPath: dummyPaths.outputPath,
    });
    expect(cursorRecovered.error).toBeUndefined();
    expect(cursorRecovered.result?.summary).toBe("Recovered cleanly");

    // 4. CustomAdapter JSONL transient error cleared by turn.completed + error result keeps current line text
    const custom = new CustomAdapter();
    const customRecovered = custom.parseFinalOutput({
      stdout: [
        JSON.stringify({ thread_id: "thr_ok" }),
        JSON.stringify({ type: "tool_result", status: "failed" }),
        JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n"),
      stderr: "",
      outputPath: dummyPaths.outputPath,
    });
    expect(customRecovered.error).toBeUndefined();

    const customAuthErr = custom.parseFinalOutput({
      stdout: [
        JSON.stringify({ session_id: "ses_c_auth" }),
        JSON.stringify({ type: "result", is_error: true, result: "Auth failed" }),
      ].join("\n"),
      stderr: "",
      outputPath: dummyPaths.outputPath,
    });
    expect(customAuthErr.error).toBe("Auth failed");

    // 5. Antigravity & OpenCode extraArgs containing `--` keep `-p` before `--` and avoid duplicate `--`
    const agyAdapter = new AntigravityAdapter("/abs/schema.json");
    const agyDashSpec = agyAdapter.buildRunSpec(
      { cwd: "/repo", prompt: "Prompt body", effort: "low" },
      {
        adapter: "antigravity",
        enabled: true,
        command: "agy",
        sandbox: "workspace-write",
        extraArgs: ["--effort", "high", "--", "trailing-arg"],
        env: { PATH: "" },
      },
      dummyPaths
    );
    expect(agyDashSpec.args.indexOf("-p")).toBeLessThan(agyDashSpec.args.indexOf("--"));
    expect(agyDashSpec.args.slice(-2)).toEqual(["--", "trailing-arg"]);

    const ocAdapter = new OpenCodeAdapter();
    const ocDashSpec = ocAdapter.buildRunSpec(
      { cwd: "/repo", prompt: "Prompt body", model: "openai/gpt-5", effort: "low", useOutputSchema: false },
      {
        adapter: "opencode",
        enabled: true,
        command: "opencode",
        sandbox: "workspace-write",
        extraArgs: ["--variant", "high", "--", "extra-pos"],
        env: { PATH: "" },
      },
      dummyPaths
    );
    expect(ocDashSpec.args[ocDashSpec.args.indexOf("-m") + 1]).toBe("openai/gpt-5#low");
    expect(ocDashSpec.args.filter((a) => a === "--")).toEqual(["--"]);
    expect(ocDashSpec.args.slice(-3)).toEqual(["--", "extra-pos", "Prompt body"]);

    // 6. Codex multi-turn turn.started resets sawTurnCompleted; >2MiB stdout reads log tail and preserves streamed tokensUsed
    const codex = new CodexAdapter("/abs/schema.json");
    const multiTurnFail = codex.parseFinalOutput({
      stdout: [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "turn.completed" }),
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "error", message: "Fatal turn-2 failure" }),
      ].join("\n"),
      stderr: "",
      outputPath: "/nonexistent/output.txt",
    });
    expect(multiTurnFail.error).toBe("Fatal turn-2 failure");

    const bigDir = makeTempDir("marshai-codex-big-");
    const bigLog = path.join(bigDir, "output.log");
    const bigOut = path.join(bigDir, "last-message.txt");
    fs.writeFileSync(bigOut, "# Plain markdown report\nAll checks passed.\n", "utf8");
    const earlyLines = [
      JSON.stringify({ type: "thread.started", thread_id: "thr_big" }),
      JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join("\n");
    const fillerLine = `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "x".repeat(20_000) } })}\n`;
    fs.writeFileSync(
      bigLog,
      `${earlyLines}\n${fillerLine.repeat(120)}${JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 5000, output_tokens: 1200 },
      })}\n`,
      "utf8"
    );
    const bigParsed = codex.parseFinalOutput({
      stdout: earlyLines,
      stderr: "",
      outputPath: bigOut,
      logPath: bigLog,
      stdoutTruncated: true,
    });
    expect(bigParsed.error).toBeUndefined();
    expect(bigParsed.tokensUsed).toBe(6200);
    expect(bigParsed.rawLastMessage).toContain("Plain markdown report");

    // 7. Preserves leading space in git status --short (" M file.ts") & handles multibyte UTF-8 truncation safely
    const { repo } = createSampleGitRepo();
    // Make a repo with ONLY an unstaged edit on line 1 so leading space preservation is directly tested
    const unstagedOnlyRepo = makeTempDir("marshai-unstaged-status-");
    initRepo(unstagedOnlyRepo);
    fs.writeFileSync(path.join(unstagedOnlyRepo, "only.ts"), "export const x = 1;\n", "utf8");
    git(unstagedOnlyRepo, "add", "only.ts");
    git(
      unstagedOnlyRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "init"
    );
    fs.writeFileSync(path.join(unstagedOnlyRepo, "only.ts"), "export const x = 2;\n", "utf8");
    const unstagedStatusSpec = agyAdapter.buildReviewSpec(
      { cwd: unstagedOnlyRepo, uncommitted: true },
      isolatedDefaultConfig().executors["antigravity-readonly"]!,
      dummyPaths
    );
    expect(unstagedStatusSpec.args.at(-1)).toContain("#### Working tree status\n M only.ts");

    fs.writeFileSync(path.join(repo, "unicode.txt"), `${"中文🚀".repeat(20_000)}\n`, "utf8");
    git(repo, "add", "unicode.txt");
    const unicodeSpec = agyAdapter.buildReviewSpec(
      { cwd: repo, uncommitted: true },
      isolatedDefaultConfig().executors["antigravity-readonly"]!,
      dummyPaths
    );
    const unicodePrompt = unicodeSpec.args.at(-1)!;
    expect(unicodePrompt).not.toContain("\uFFFD");
    expect(Buffer.byteLength(unicodePrompt, "utf8")).toBeLessThan(60_000);

    // 8. UI log-parser extracts OpenCode nested error.data.message and does not flag recovered JSON-string result
    const ocErrLog = parseLogText(
      JSON.stringify({ type: "error", error: { data: { message: "Nested provider error" } } }),
      { adapter: "opencode" }
    );
    expect(ocErrLog.events[0]?.title).toBe("Nested provider error");

    const recoveredTimeline = parseLogText(
      JSON.stringify({
        type: "result",
        session_id: "ses_rec",
        is_error: false,
        denied_actions: [{ action: "command", display_name: "Bash" }],
        result: JSON.stringify({
          status: "completed",
          summary: "Recovered via Read",
          changed_files: [],
          commands_run: [],
          blockers: [],
          next_steps: [],
        }),
      }),
      { adapter: "claude" }
    );
    expect(recoveredTimeline.events[0]?.status).toBe("completed");
    expect(recoveredTimeline.events[0]?.kind).toBe("lifecycle");

    // 9. TaskRunner.resume preserves parentTask.sandbox when switching to a compatible profile omitting sandbox
    const home = makeTempDir("marshai-home-");
    const repoDir = makeTempDir("marshai-repo-");
    const configPath = path.join(home, "config.json");
    const customCfg = isolatedDefaultConfig();
    customCfg.executors["antigravity-nosandbox"] = {
      adapter: "antigravity",
      enabled: true,
      command: "agy",
      env: { PATH: "" },
    };
    saveConfig(customCfg, configPath);

    const calls: string[][] = [];
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: (_cmd, args) => {
        calls.push([...args]);
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stdout.write(
            JSON.stringify({
              conversation_id: "agy_sw_1",
              status: "SUCCESS",
              structured_output: {
                status: "completed",
                summary: "ok",
                changed_files: [],
                commands_run: [],
                blockers: [],
                next_steps: [],
              },
            }) + "\n"
          );
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0);
        });
        return child as unknown as ChildProcess;
      },
    });
    const r1 = await runner.run({
      cwd: repoDir,
      executor: "antigravity-readonly",
      prompt: "Audit",
      waitMs: 5000,
    });
    const r2 = await runner.resume({
      taskId: r1.taskId,
      executor: "antigravity-nosandbox",
      prompt: "Continue audit",
      waitMs: 5000,
    });
    expect(r2.sandbox).toBe("read-only");
    expect(calls[1]![calls[1]!.indexOf("--mode") + 1]).toBe("plan");
  });

  it("gates marshai_resume with MCP Elicitations when resolved sandbox is danger-full-access", async () => {
    const home = makeTempDir("marshai-elicit-resume-");
    const repo = makeTempDir("marshai-elicit-repo-");
    const configPath = path.join(home, "config.json");
    const cfg = isolatedDefaultConfig();
    cfg.executors["agy-danger"] = {
      adapter: "antigravity",
      enabled: true,
      command: "agy",
      sandbox: "danger-full-access",
      env: { PATH: "" },
    };
    saveConfig(cfg, configPath);

    let spawnCount = 0;
    const runner = new TaskRunner({
      marshaiHome: home,
      configPath,
      spawnFn: () => {
        spawnCount += 1;
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stdout.write(
            JSON.stringify({
              conversation_id: "agy_safe_sess",
              status: "SUCCESS",
              structured_output: {
                status: "completed",
                summary: "ok",
                changed_files: [],
                commands_run: [],
                blockers: [],
                next_steps: [],
              },
            }) + "\n"
          );
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0);
        });
        return child as unknown as ChildProcess;
      },
    });

    const safeTask = await runner.run({
      cwd: repo,
      executor: "antigravity-readonly",
      prompt: "Inspect safely",
      waitMs: 5000,
    });
    expect(spawnCount).toBe(1);

    const server = createMarshaiServer({ marshaiHome: home, configPath, runner });
    const client = new Client(
      { name: "resume-elicit-client", version: "1.0.0" },
      { capabilities: { elicitation: { form: {} } } }
    );
    let elicitCalls = 0;
    client.setRequestHandler(ElicitRequestSchema, async () => {
      elicitCalls += 1;
      return { action: "decline" as const };
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const blocked = await client.callTool({
        name: "marshai_resume",
        arguments: {
          task_id: safeTask.taskId,
          executor: "agy-danger",
          prompt: "Escalate to danger-full-access",
          wait_ms: 5000,
        },
      });
      expect(blocked.isError).toBe(true);
      expect(elicitCalls).toBe(1);
      expect(spawnCount).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
