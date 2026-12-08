import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  ensureRuntimeSchemaFile,
  TASK_RESULT_SCHEMA_MINIFIED,
} from "../schema.js";
import type {
  ParsedFinalOutput,
  ReviewRequest,
  StructuredTaskResult,
} from "../types.js";

/** Returns the runtime materialized path to MarshAI's structured task result JSON schema. */
export function getTaskResultSchemaPath(): string {
  return ensureRuntimeSchemaFile();
}

/** Loads and minifies the task-result JSON schema (returns embedded schema when no custom path is given). */
export function loadTaskResultSchemaText(schemaPath?: string): string {
  if (!schemaPath) {
    return TASK_RESULT_SCHEMA_MINIFIED;
  }
  const raw = fs.readFileSync(schemaPath, "utf8");
  return JSON.stringify(JSON.parse(raw));
}

/** Type guard checking whether a parsed value matches StructuredTaskResult. */
export function isStructuredTaskResult(
  value: unknown
): value is StructuredTaskResult {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.status === "string" &&
    typeof obj.summary === "string" &&
    Array.isArray(obj.changed_files) &&
    Array.isArray(obj.commands_run)
  );
}

/** Extracts total token count from common CLI usage objects. */
export function extractTokensUsed(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") {
    return undefined;
  }
  const u = usage as Record<string, unknown>;
  if (typeof u.total_tokens === "number") {
    return u.total_tokens;
  }
  const fields = [
    u.input_tokens,
    u.output_tokens,
    u.cache_creation_input_tokens,
    u.cache_read_input_tokens,
  ];
  let sum = 0;
  let sawNumber = false;
  for (const val of fields) {
    if (typeof val === "number") {
      sum += val;
      sawNumber = true;
    }
  }
  return sawNumber ? sum : undefined;
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Try scanning lines from the bottom in case warnings preceded the JSON line.
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Keep scanning upward.
    }
  }
  return null;
}

/** Parses JSON envelope stdout from CLIs such as Claude Code and Antigravity (`agy`). */
export function parseJsonEnvelopeOutput(stdout: string): ParsedFinalOutput {
  const envelope = tryParseJsonObject(stdout);
  if (!envelope) {
    const raw = stdout.trim();
    return raw ? { rawLastMessage: raw } : {};
  }

  const rawSession =
    envelope.conversation_id ??
    envelope.session_id ??
    envelope.thread_id ??
    undefined;
  const sessionId =
    typeof rawSession === "string" && rawSession.length > 0
      ? rawSession
      : undefined;

  const tokensUsed = extractTokensUsed(envelope.usage);

  let result: StructuredTaskResult | undefined;
  if (isStructuredTaskResult(envelope.structured_output)) {
    result = envelope.structured_output;
  } else if (isStructuredTaskResult(envelope)) {
    result = envelope;
  }

  const textCandidates = [
    envelope.result,
    envelope.response,
    envelope.text,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  const rawLastMessage = textCandidates[0]?.trim();

  if (!result && rawLastMessage) {
    try {
      const inner: unknown = JSON.parse(rawLastMessage);
      if (isStructuredTaskResult(inner)) {
        result = inner;
      }
    } catch {
      // Keep plain text rawLastMessage.
    }
  }

  const rawWorktree =
    envelope.worktree_path ??
    envelope.worktreePath ??
    (envelope.worktree && typeof envelope.worktree === "object"
      ? (envelope.worktree as Record<string, unknown>).path
      : undefined);
  const worktreePath =
    typeof rawWorktree === "string" && rawWorktree.length > 0
      ? rawWorktree
      : undefined;

  let error: string | undefined;
  if (envelope.is_error === true || envelope.status === "ERROR") {
    if (typeof envelope.error === "string" && envelope.error.trim()) {
      error = envelope.error.trim();
    } else if (rawLastMessage) {
      error = rawLastMessage;
    }
  }

  return {
    sessionId,
    tokensUsed,
    worktreePath,
    result,
    rawLastMessage,
    error,
  };
}

/** Shared objective blocking gate and three-track convergence rules injected into marshai_review guidance. */
export const REVIEW_CONVERGENCE_GUIDANCE = [
  "Review convergence rules:",
  "1. Objective Blocking Gate: mark a finding as Blocking (requiring rework) ONLY when it satisfies BOTH criteria: (a) violates an explicit contract/acceptance criterion OR provides a concrete input/failing test proving a real bug (never vague 'theoretically possible' claims), AND (b) falls within the system's realistic threat model (practical engineering safeguards, not speculative multi-rare-condition hypothetical chains). Log style preferences and non-blocking hypotheticals in notes/next_steps without blocking acceptance.",
  "2. Scoped re-review (round 2+): focus by default on verifying whether prior Blocking findings are fixed and whether fixes introduced regressions. Reporting a newly spotted concrete, reproducible, in-contract hard bug that satisfies BOTH Blocking criteria is permitted; open-ended speculative edge-case hunting on the same code is prohibited.",
  "3. Three-track gate evolution: during feature/fix tasks, run stable locked gates and emit recurring gate/test blind spots passively in next_steps prefixed with 'GATE_PROPOSAL: ' (proposed rule/target fault fixture) without modifying gate logic mid-task. Human-only gate authority applies to every gate change; new gates remain low-frequency, derive only from concrete fault fixtures (never coincidental patterns in existing code), and dedicated gate reviews verify target-fault coverage, false-positive/runtime (budget_ms) cost, justified complexity, and a false-positive check against legitimate future extensions.",
].join("\n");

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function readGitOutput(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
): string | null {
  if (!cwd) return null;
  try {
    return execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function tryResolveGitReviewRef(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
): string | null {
  const out = readGitOutput(cwd, args, env);
  return out && /^[0-9a-f]{7,64}$/i.test(out) ? out : null;
}

function isInsideGitWorkTree(cwd: string, env?: NodeJS.ProcessEnv): boolean {
  return readGitOutput(cwd, ["rev-parse", "--is-inside-work-tree"], env) === "true";
}

/** Builds a read-only code review prompt for executors without a native review subcommand (or when honoring output schemas). */
export function buildGitReviewPrompt(
  req: ReviewRequest,
  { env }: { env?: NodeJS.ProcessEnv } = {}
): string {
  let targetClause: string;
  if (req.base) {
    const baseCommit = tryResolveGitReviewRef(req.cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${req.base}^{commit}`,
    ], env);
    const mergeBase = baseCommit
      ? tryResolveGitReviewRef(req.cwd, ["merge-base", baseCommit, "HEAD"], env)
      : null;
    if (mergeBase) {
      targetClause = `Review all changes relative to merge-base ${mergeBase} (base "${req.base}") by inspecting committed changes (git diff ${mergeBase}..HEAD), staged changes (git diff --cached), unstaged changes (git diff), and untracked files (git status) separately.`;
    } else if (baseCommit) {
      targetClause = `Review all changes relative to base commit ${baseCommit} (base "${req.base}"; no common merge-base was found — verify fetched history if shallow/diverged) by inspecting committed changes (git diff ${baseCommit}..HEAD), staged changes (git diff --cached), unstaged changes (git diff), and untracked files (git status) separately.`;
    } else {
      if (isInsideGitWorkTree(req.cwd, env)) {
        throw new Error(`Failed to resolve Git base ref "${req.base}" in "${req.cwd}".`);
      }
      const quotedBase = shellSingleQuote(req.base);
      targetClause = `Review all changes against base branch "${req.base}" by inspecting committed changes (git diff ${quotedBase}..HEAD), staged changes (git diff --cached), unstaged changes (git diff), and untracked files (git status) separately.`;
    }
  } else if (req.commit) {
    const commitSha = tryResolveGitReviewRef(req.cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${req.commit}^{commit}`,
    ], env);
    if (commitSha) {
      targetClause = `Review the changes introduced by commit ${commitSha} (e.g. git show ${commitSha}).`;
    } else {
      if (isInsideGitWorkTree(req.cwd, env)) {
        throw new Error(`Failed to resolve Git commit ref "${req.commit}" in "${req.cwd}".`);
      }
      const quotedCommit = shellSingleQuote(req.commit);
      targetClause = `Review the changes introduced by commit "${req.commit}" (e.g. git show ${quotedCommit}).`;
    }
  } else {
    targetClause =
      "Review all uncommitted changes (staged, unstaged, and untracked files via git status and git diff).";
  }

  const parts: string[] = [];
  if (!req.instructions?.includes("[MarshAI Executor Context:")) {
    parts.push(
      "[MarshAI Executor Context: role=executor. You are a read-only review worker dispatched by a Commander, not the Commander. Do NOT delegate back through marshai_* tools.]"
    );
  }
  parts.push(
    "Perform an independent read-only code review without modifying any files.",
    targetClause
  );
  if (req.title) {
    parts.push(`Review title: ${req.title}`);
  }
  if (req.instructions) {
    parts.push(`Additional review focus:\n${req.instructions}`);
  }
  parts.push(REVIEW_CONVERGENCE_GUIDANCE);
  parts.push(
    "Perform a passive Gate Gap Audit: check whether newly added files, entrypoints, workflows, or rework failures expose blind spots in tests or review gates; emit any concrete tightening suggestions in next_steps prefixed with 'GATE_PROPOSAL: ' (emit none if existing gates cover the change) without modifying any files."
  );
  parts.push(
    "Report Blocking defects (concrete contract violations or reproducible bugs within the realistic threat model) in blockers, and non-blocking notes, style suggestions, or GATE_PROPOSAL items in next_steps."
  );
  return parts.join("\n\n");
}
