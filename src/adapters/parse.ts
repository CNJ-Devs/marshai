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

const DEFAULT_MAX_INLINE_REVIEW_BYTES = 48_000;
const MAX_INLINE_SUMMARY_BYTES = 6_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const ERROR_STATUS_RE = /^(?:error|failed|failure|cancelled|canceled|timed_out|timeout)$/i;
const ERROR_SUBTYPE_RE = /^error(?:$|[_-])/i;
const SHELL_ACTION_RE = /\b(?:bash|command|shell|terminal|exec)\b/i;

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

/** Reads and parses a CLI last-message output file (e.g., Codex `-o` outputPath). */
export function parseOutputFile(outputPath: string): ParsedFinalOutput {
  if (!outputPath || !fs.existsSync(outputPath)) {
    return {};
  }
  const raw = fs.readFileSync(outputPath, "utf8").trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isStructuredTaskResult(parsed)) {
      return { result: parsed, rawLastMessage: raw };
    }
  } catch {
    // Fall back to returning the plain text message.
  }
  return { rawLastMessage: raw };
}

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

/** Extracts a non-empty error string from string or object-shaped CLI error payloads. */
export function readErrorString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    const dataMsg = readErrorString((obj.data as Record<string, unknown>).message);
    if (dataMsg) return dataMsg;
  }
  return (
    readErrorString(obj.message) ??
    readErrorString(obj.error) ??
    readErrorString(obj.detail)
  );
}

/** Extracts deduplicated denied tool/action labels from `denied_actions` (`agy`) and `permission_denials` (`claude`). */
export function extractDeniedActions(obj: Record<string, unknown>): string[] {
  const rawLists = [obj.denied_actions, obj.permission_denials];
  const labels: string[] = [];
  const seen = new Set<string>();

  const pushLabel = (label: string) => {
    const clean = label.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    labels.push(clean);
  };

  for (const list of rawLists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string") {
        pushLabel(entry);
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        continue;
      }
      const item = entry as Record<string, unknown>;
      const displayName =
        typeof item.display_name === "string" && item.display_name.trim()
          ? item.display_name.trim()
          : undefined;
      const toolName =
        typeof item.tool_name === "string" && item.tool_name.trim()
          ? item.tool_name.trim()
          : typeof item.tool === "string" && item.tool.trim()
            ? item.tool.trim()
            : typeof item.name === "string" && item.name.trim()
              ? item.name.trim()
              : undefined;
      const action =
        typeof item.action === "string" && item.action.trim()
          ? item.action.trim()
          : undefined;

      if (displayName && action && displayName.toLowerCase() !== action.toLowerCase()) {
        pushLabel(`${displayName} (${action})`);
      } else if (displayName) {
        pushLabel(displayName);
      } else if (toolName && action && toolName.toLowerCase() !== action.toLowerCase()) {
        pushLabel(`${toolName} (${action})`);
      } else if (toolName) {
        pushLabel(toolName);
      } else if (action) {
        pushLabel(action);
      } else {
        pushLabel("unknown action");
      }
    }
  }

  return labels;
}

/** Formats an actionable error message when a CLI aborts or fails due to denied tool actions. */
export function formatDeniedActionsError(denied: readonly string[]): string {
  const list = denied.join(", ");
  const hasShell = denied.some((entry) => SHELL_ACTION_RE.test(entry));
  if (hasShell) {
    return `Executor aborted due to denied tool action(s): ${list}. In read-only plan mode, shell commands are disabled; use file-read/search tools only or switch to codex-readonly.`;
  }
  return `Executor aborted due to denied tool action(s): ${list}.`;
}

/** Returns true when a CLI JSON envelope or event object signals an explicit execution error. */
export function isExplicitErrorEnvelope(obj: Record<string, unknown>): boolean {
  if (obj.is_error === true) return true;
  if (
    !isStructuredTaskResult(obj) &&
    typeof obj.status === "string" &&
    ERROR_STATUS_RE.test(obj.status.trim())
  ) {
    return true;
  }
  if (typeof obj.subtype === "string" && ERROR_SUBTYPE_RE.test(obj.subtype.trim())) {
    return true;
  }
  if (obj.type === "error" || obj.type === "turn.failed") {
    return true;
  }
  return false;
}

/** Extracts a guaranteed non-empty error message when `isExplicitErrorEnvelope(obj)` is true. */
export function extractExplicitEnvelopeError(
  obj: Record<string, unknown>,
  fallbackText?: string
): string | undefined {
  if (!isExplicitErrorEnvelope(obj)) {
    return undefined;
  }
  const explicit =
    readErrorString(obj.error) ??
    readErrorString(obj.message) ??
    (fallbackText && fallbackText.trim() ? fallbackText.trim() : undefined);
  if (explicit) {
    return explicit;
  }
  const denied = extractDeniedActions(obj);
  if (denied.length > 0) {
    return formatDeniedActionsError(denied);
  }
  if (typeof obj.subtype === "string" && obj.subtype.trim()) {
    return `Executor failed (${obj.subtype.trim()}).`;
  }
  if (typeof obj.status === "string" && obj.status.trim()) {
    return `Executor returned status "${obj.status.trim()}".`;
  }
  return "Executor returned an error envelope.";
}

/**
 * Splits `profile.extraArgs` around the first `--` terminator, optionally removing
 * static option overrides (both `--flag value` and `--flag=value`) before `--` so
 * explicit per-call options always win while preserving trailing arguments verbatim.
 */
export function stripFlagFromExtraArgs(
  extraArgs: readonly string[],
  flagNames: readonly string[],
  strip: boolean
): { beforeDoubleDash: string[]; afterDoubleDash: string[] } {
  const beforeDoubleDash: string[] = [];
  let afterDoubleDash: string[] = [];
  const exactFlags = new Set(flagNames);
  const prefixes = flagNames.map((f) => `${f}=`);

  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!;
    if (arg === "--") {
      afterDoubleDash = extraArgs.slice(i);
      break;
    }
    if (strip) {
      if (exactFlags.has(arg)) {
        if (i + 1 < extraArgs.length && extraArgs[i + 1] !== "--") {
          i += 1;
        }
        continue;
      }
      if (prefixes.some((prefix) => arg.startsWith(prefix))) {
        continue;
      }
    }
    beforeDoubleDash.push(arg);
  }
  return { beforeDoubleDash, afterDoubleDash };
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

  let error = extractExplicitEnvelopeError(envelope, rawLastMessage);
  if (!error) {
    const denied = extractDeniedActions(envelope);
    if (denied.length > 0 && (!result || result.status === "failed")) {
      error = formatDeniedActionsError(denied);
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
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Runs a read-only git command preserving leading column spaces (needed for `git status --short`),
 * and recovers partial stdout with a notice when output exceeds `GIT_MAX_BUFFER_BYTES` (`ENOBUFS`).
 */
function readGitSectionOutput(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
): string | null {
  if (!cwd) return null;
  try {
    const out = execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
    return out.length > 0 ? out : null;
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & { stdout?: string | Buffer };
    if (execErr?.code === "ENOBUFS") {
      const partial =
        typeof execErr.stdout === "string"
          ? execErr.stdout.trimEnd()
          : Buffer.isBuffer(execErr.stdout)
            ? execErr.stdout.toString("utf8").trimEnd()
            : "";
      const notice =
        "[diff exceeded 8 MiB git capture buffer; inspect remaining changed files directly with file-read/search tools]";
      return partial ? `${partial}\n... ${notice}` : notice;
    }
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

function isGitRepository(cwd: string, env?: NodeJS.ProcessEnv): boolean {
  return Boolean(readGitOutput(cwd, ["rev-parse", "--git-dir"], env));
}

function truncateUtf8Bytes(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  // Walk back at most 3 continuation bytes (0b10xxxxxx) so UTF-8 code points are never split.
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString("utf8"),
    truncated: true,
  };
}

interface ReviewContextSection {
  heading: string;
  body: string;
  summary: boolean;
}

function formatBoundedReviewSections(
  sections: readonly ReviewContextSection[],
  maxBytes: number
): string {
  const nonEmpty = sections.filter((s) => s.body.trim().length > 0);
  if (nonEmpty.length === 0) {
    return "### Pre-collected Git Review Context\n(no changes detected in git diff/status)";
  }

  const summaries = nonEmpty.filter((s) => s.summary);
  const patches = nonEmpty.filter((s) => !s.summary);
  const rendered: string[] = ["### Pre-collected Git Review Context"];
  let usedBytes = Buffer.byteLength(rendered[0]!, "utf8");
  const truncateNotice = `\n... [truncated to stay within ${maxBytes}-byte inline budget; inspect remaining changed files directly with file-read/search tools]`;
  const truncateNoticeBytes = Buffer.byteLength(truncateNotice, "utf8");

  const appendBlock = (heading: string, content: string, capBytes: number) => {
    const header = `\n\n#### ${heading}\n`;
    const headerBytes = Buffer.byteLength(header, "utf8");
    const omittedLine = "[omitted due to inline size budget; inspect changed files directly with file-read/search tools]";
    const available = Math.min(capBytes, maxBytes - usedBytes - headerBytes);
    if (available <= 64) {
      const omittedBlock = `${header}${omittedLine}`;
      if (usedBytes + Buffer.byteLength(omittedBlock, "utf8") <= maxBytes + 256) {
        rendered.push(omittedBlock);
      }
      usedBytes = maxBytes;
      return;
    }

    const contentBytes = Buffer.byteLength(content, "utf8");
    let block: string;
    if (contentBytes <= available) {
      block = `${header}${content}`;
    } else {
      const bodyBudget = Math.max(0, available - truncateNoticeBytes);
      const { text } = truncateUtf8Bytes(content, bodyBudget);
      block = `${header}${text}${truncateNotice}`;
    }
    rendered.push(block);
    usedBytes += Buffer.byteLength(block, "utf8");
  };

  for (const s of summaries) {
    appendBlock(s.heading, s.body, MAX_INLINE_SUMMARY_BYTES);
  }

  const remainingForPatches = Math.max(0, maxBytes - usedBytes);
  const perPatchShare =
    patches.length > 0
      ? Math.max(512, Math.floor(remainingForPatches / patches.length))
      : remainingForPatches;

  for (let i = 0; i < patches.length; i += 1) {
    const patch = patches[i]!;
    const remaining = Math.max(0, maxBytes - usedBytes);
    const leftCount = patches.length - i;
    const cap =
      leftCount === 1
        ? remaining
        : Math.min(remaining, Math.max(perPatchShare, Math.floor(remaining / leftCount)));
    appendBlock(patch.heading, patch.body, cap);
  }

  return rendered.join("");
}

function collectInlineGitReviewContext(
  cwd: string,
  mode:
    | { kind: "base"; anchor: string }
    | { kind: "commit"; sha: string }
    | { kind: "uncommitted" },
  env: NodeJS.ProcessEnv | undefined,
  maxBytes: number
): string {
  const sections: ReviewContextSection[] = [];
  const pushIfPresent = (heading: string, args: readonly string[], summary: boolean): boolean => {
    const out = readGitSectionOutput(cwd, args, env);
    if (out) {
      sections.push({ heading, body: out, summary });
      return true;
    }
    return false;
  };

  if (mode.kind === "commit") {
    pushIfPresent(`Commit stat (${mode.sha})`, ["show", "--no-color", "--stat", mode.sha], true);
    pushIfPresent(`Commit diff (${mode.sha})`, ["show", "--no-color", mode.sha], false);
  } else if (mode.kind === "base") {
    const hasStatus = pushIfPresent(
      "Working tree status",
      ["status", "--short", "--untracked-files=all"],
      true
    );
    pushIfPresent(
      `Committed diff stat (${mode.anchor}..HEAD)`,
      ["diff", "--no-color", "--stat", `${mode.anchor}..HEAD`],
      true
    );
    pushIfPresent("Staged diff stat", ["diff", "--no-color", "--cached", "--stat"], true);
    pushIfPresent("Unstaged diff stat", ["diff", "--no-color", "--stat"], true);
    if (!hasStatus) {
      pushIfPresent("Untracked files", ["ls-files", "--others", "--exclude-standard"], true);
    }
    pushIfPresent(
      `Committed diff (${mode.anchor}..HEAD)`,
      ["diff", "--no-color", `${mode.anchor}..HEAD`],
      false
    );
    pushIfPresent("Staged diff", ["diff", "--no-color", "--cached"], false);
    pushIfPresent("Unstaged diff", ["diff", "--no-color"], false);
  } else {
    const hasStatus = pushIfPresent(
      "Working tree status",
      ["status", "--short", "--untracked-files=all"],
      true
    );
    pushIfPresent("Staged diff stat", ["diff", "--no-color", "--cached", "--stat"], true);
    pushIfPresent("Unstaged diff stat", ["diff", "--no-color", "--stat"], true);
    if (!hasStatus) {
      pushIfPresent("Untracked files", ["ls-files", "--others", "--exclude-standard"], true);
    }
    pushIfPresent("Staged diff", ["diff", "--no-color", "--cached"], false);
    pushIfPresent("Unstaged diff", ["diff", "--no-color"], false);
  }

  return formatBoundedReviewSections(sections, maxBytes);
}

export interface BuildGitReviewPromptOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * When true, avoids instructing the worker to run shell/git commands and, when `req.cwd`
   * is a Git repository, pre-collects bounded read-only diff/status context in Node for
   * plan-mode executors where Bash/shell is disabled or unapproved in headless runs.
   */
  noShell?: boolean;
  /** Byte budget for pre-collected inline Git context (defaults to 48 KiB for argv safety). */
  maxInlineBytes?: number;
}

/** Builds a read-only code review prompt for executors without a native review subcommand (or when honoring output schemas). */
export function buildGitReviewPrompt(
  req: ReviewRequest,
  { env, noShell = false, maxInlineBytes = DEFAULT_MAX_INLINE_REVIEW_BYTES }: BuildGitReviewPromptOptions = {}
): string {
  let targetClause: string;
  let inlineContext: string | undefined;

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
      if (noShell) {
        targetClause = `Review all changes relative to merge-base ${mergeBase} (base "${req.base}"): committed changes, staged changes, unstaged changes, and untracked files.`;
        inlineContext = collectInlineGitReviewContext(
          req.cwd,
          { kind: "base", anchor: mergeBase },
          env,
          maxInlineBytes
        );
      } else {
        targetClause = `Review all changes relative to merge-base ${mergeBase} (base "${req.base}") by inspecting committed changes (git diff ${mergeBase}..HEAD), staged changes (git diff --cached), unstaged changes (git diff), and untracked files (git status) separately.`;
      }
    } else if (baseCommit) {
      if (noShell) {
        targetClause = `Review all changes relative to base commit ${baseCommit} (base "${req.base}"; no common merge-base was found): committed changes, staged changes, unstaged changes, and untracked files.`;
        inlineContext = collectInlineGitReviewContext(
          req.cwd,
          { kind: "base", anchor: baseCommit },
          env,
          maxInlineBytes
        );
      } else {
        targetClause = `Review all changes relative to base commit ${baseCommit} (base "${req.base}"; no common merge-base was found — verify fetched history if shallow/diverged) by inspecting committed changes (git diff ${baseCommit}..HEAD), staged changes (git diff --cached), unstaged changes (git diff), and untracked files (git status) separately.`;
      }
    } else {
      if (isGitRepository(req.cwd, env)) {
        throw new Error(`Failed to resolve Git base ref "${req.base}" in "${req.cwd}".`);
      }
      if (noShell) {
        targetClause = `Review all changes against base branch "${req.base}" (committed, staged, unstaged, and untracked files).`;
      } else {
        const quotedBase = shellSingleQuote(req.base);
        targetClause = `Review all changes against base branch "${req.base}" by inspecting committed changes (git diff ${quotedBase}..HEAD), staged changes (git diff --cached), unstaged changes (git diff), and untracked files (git status) separately.`;
      }
    }
  } else if (req.commit) {
    const commitSha = tryResolveGitReviewRef(req.cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${req.commit}^{commit}`,
    ], env);
    if (commitSha) {
      if (noShell) {
        targetClause = `Review the changes introduced by commit ${commitSha}.`;
        inlineContext = collectInlineGitReviewContext(
          req.cwd,
          { kind: "commit", sha: commitSha },
          env,
          maxInlineBytes
        );
      } else {
        targetClause = `Review the changes introduced by commit ${commitSha} (e.g. git show ${commitSha}).`;
      }
    } else {
      if (isGitRepository(req.cwd, env)) {
        throw new Error(`Failed to resolve Git commit ref "${req.commit}" in "${req.cwd}".`);
      }
      if (noShell) {
        targetClause = `Review the changes introduced by commit "${req.commit}".`;
      } else {
        const quotedCommit = shellSingleQuote(req.commit);
        targetClause = `Review the changes introduced by commit "${req.commit}" (e.g. git show ${quotedCommit}).`;
      }
    }
  } else if (noShell) {
    targetClause = "Review all uncommitted changes (staged, unstaged, and untracked files).";
    if (isGitRepository(req.cwd, env)) {
      inlineContext = collectInlineGitReviewContext(
        req.cwd,
        { kind: "uncommitted" },
        env,
        maxInlineBytes
      );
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
  if (noShell) {
    parts.push(
      inlineContext
        ? "Shell/Bash execution is disabled or restricted in read-only plan mode. Do NOT invoke Bash or shell commands (such as git diff, git status, or git show). Inspect the pre-collected Git review context below and use file-read/search tools only to examine surrounding code or untracked/truncated files."
        : "Shell/Bash execution is disabled or restricted in read-only plan mode. Do NOT invoke Bash or shell commands; inspect the workspace using file-read/search tools only."
    );
  }
  if (req.title) {
    parts.push(`Review title: ${req.title}`);
  }
  if (req.instructions) {
    parts.push(`Additional review focus:\n${req.instructions}`);
  }
  if (inlineContext) {
    parts.push(inlineContext);
  }
  parts.push(
    "Report blocking defects in blockers and non-blocking notes or follow-ups in next_steps."
  );
  return parts.join("\n\n");
}
