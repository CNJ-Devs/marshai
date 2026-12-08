#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.99.0-fake\n");
  process.exit(0);
}

if (args[0] === "login" && args[1] === "status") {
  process.stdout.write("Logged in using FakeAuth\n");
  process.exit(0);
}

if (args[0] !== "exec") {
  process.stderr.write(`fake-codex-cli: unsupported command: ${args.join(" ")}\n`);
  process.exit(2);
}

let kind = "run";
let resumeSessionId;
if (args[1] === "resume") {
  kind = "resume";
  const dashIdx = args.lastIndexOf("-");
  resumeSessionId = dashIdx > 2 ? args[dashIdx - 1] : args.at(-1);
} else if (args[1] === "review") {
  kind = "review";
}

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const outputPath = getFlagValue("-o");
const schemaPath = getFlagValue("--output-schema");
const useWorktree = args.includes("--worktree");
const readsStdin = args.includes("-");

let promptText = "";
if (readsStdin) {
  promptText = fs.readFileSync(0, "utf8");
}

const sandboxIdx = args.indexOf("-s");
const sandboxVal = sandboxIdx >= 0 ? args[sandboxIdx + 1] : undefined;
if (
  kind === "run" &&
  sandboxVal === "read-only" &&
  promptText.includes("Perform an independent read-only code review")
) {
  kind = "review";
}

if (schemaPath) {
  try {
    const raw = fs.readFileSync(schemaPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      throw new Error("schema root is not an object");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Failed to read output schema file ${schemaPath}: ${msg}\n`);
    process.exit(1);
  }
}

const sessionId =
  resumeSessionId ||
  `ses_e2e_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 6)}`;

if (useWorktree && process.env.CODEX_HOME) {
  const worktreeDir = path.join(
    process.env.CODEX_HOME,
    "worktrees",
    "wt-e2e",
    path.basename(process.cwd())
  );
  let createdGitWorktree = false;
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: process.cwd(),
      stdio: "ignore",
    });
    fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
    if (!fs.existsSync(worktreeDir)) {
      execFileSync("git", ["worktree", "add", "--detach", worktreeDir, "HEAD"], {
        cwd: process.cwd(),
        stdio: "ignore",
      });
    }
    createdGitWorktree = true;
  } catch {
    createdGitWorktree = false;
  }
  if (!createdGitWorktree) {
    fs.mkdirSync(worktreeDir, { recursive: true });
  }
  const sessionsDir = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "08");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-${sessionId}.jsonl`),
    `${JSON.stringify({
      type: "session_meta",
      payload: { id: sessionId, cwd: worktreeDir },
    })}\n`,
    "utf8"
  );
}

const sleepMatch = promptText.match(/SLEEP_MS=(\d+)/);
const sleepMs = sleepMatch ? Number.parseInt(sleepMatch[1], 10) : 0;

let cancelled = false;
process.on("SIGTERM", () => {
  cancelled = true;
  process.exit(143);
});

const finish = () => {
  if (cancelled) {
    return;
  }

  process.stdout.write(
    `${JSON.stringify({ type: "thread.started", thread_id: sessionId })}\n`
  );
  process.stdout.write(
    `${JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 40, output_tokens: 15 },
    })}\n`
  );

  if (outputPath) {
    const changedFiles = promptText.includes("TOUCH_TEST_FILE")
      ? ["tests/example.test.ts"]
      : [];
    const payload = {
      status: "completed",
      summary: `fake-codex(${kind}) completed role=${process.env.MARSHAI_ROLE ?? "unset"} depth=${process.env.MARSHAI_DEPTH ?? "unset"} schema=${Boolean(schemaPath)}`,
      changed_files: changedFiles,
      commands_run: [{ command: "fake-check", passed: true, notes: "ok" }],
      blockers: [],
      next_steps: [
        `MARSHAI_ROLE=${process.env.MARSHAI_ROLE ?? ""}`,
        `MARSHAI_DEPTH=${process.env.MARSHAI_DEPTH ?? ""}`,
        `MARSHAI_TASK_ID=${process.env.MARSHAI_TASK_ID ?? ""}`,
        ...(kind === "review"
          ? ["GATE_PROPOSAL: Add scripts/deploy.sh to protectedPaths"]
          : []),
      ],
    };
    fs.writeFileSync(outputPath, JSON.stringify(payload), "utf8");
  }
  process.exit(0);
};

if (sleepMs > 0) {
  setTimeout(finish, sleepMs);
} else {
  finish();
}
