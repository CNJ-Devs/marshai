import { extractUsage, type OneshotCliAdapter } from "exogent/adapters";
import { parseCliEnvelope, parseCliEnvelopes } from "exogent/core";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  computeCombinedWorktreeDiff,
  NoCommonMergeBaseError,
  stripGitLocationEnv,
  truncateUtf8Bytes,
} from "../worktree.js";
import {
  StructuredTaskResultSchema,
  TASK_RESULT_SCHEMA_MINIFIED,
} from "../schema.js";
import type {
  ParsedFinalOutput,
  ParsedStdoutEvent,
  ReviewRequest,
  StructuredTaskResult,
} from "../types.js";

const STRUCTURED_OUTPUT_MARKER = "[MarshAI Output Format:";
const STRUCTURED_OUTPUT_SUFFIX =
  '\n\n[MarshAI Output Format: Reply with a single raw JSON object (no markdown fences) matching {"status":"completed"|"partial"|"blocked"|"failed","summary":string,"changed_files":string[],"commands_run":[{"command":string,"passed":boolean,"notes":string}],"blockers":string[],"next_steps":string[]}.]';

export function appendStructuredSuffix(prompt: string, useOutputSchema: boolean): string {
  if (!useOutputSchema || prompt.includes(STRUCTURED_OUTPUT_MARKER)) {
    return prompt;
  }
  return `${prompt}${STRUCTURED_OUTPUT_SUFFIX}`;
}

const DEFAULT_MAX_INLINE_REVIEW_BYTES = 48_000;
const MAX_INLINE_SUMMARY_BYTES = 6_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const ERROR_STATUS_RE = /^(?:error|failed|failure|cancelled|canceled|timed_out|timeout)$/i;
const ERROR_SUBTYPE_RE = /^error(?:$|[_-])/i;
const SHELL_ACTION_RE = /\b(?:bash|command|shell|terminal|exec)\b/i;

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
  return StructuredTaskResultSchema.safeParse(value).success;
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
  const parsed = parseCliEnvelope(raw);
  return isStructuredTaskResult(parsed)
    ? { result: parsed, rawLastMessage: raw }
    : { rawLastMessage: raw };
}

export function tryParseStructuredFromText(text: string): StructuredTaskResult | undefined {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  const parsed = parseCliEnvelope(fenced?.[1]?.trim() ?? trimmed);
  return isStructuredTaskResult(parsed) ? parsed : undefined;
}

function sumCounters(...values: unknown[]): number | undefined {
  const counters = values.filter((value): value is number => typeof value === "number");
  return counters.length ? counters.reduce((a, b) => a + b, 0) : undefined;
}

// MarshAI counts cache writes and respects native totals, including zero.
// Exogent's normalized metrics omit both, so retain the original counters.
export function extractTokensUsed(usage: unknown, includeCache = true): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const { raw } = extractUsage({ usage });
  if (typeof raw.total_tokens === "number") return raw.total_tokens;
  if (typeof raw.totalTokens === "number") return raw.totalTokens;
  return sumCounters(
    raw.input_tokens ?? raw.inputTokens,
    raw.output_tokens ?? raw.outputTokens,
    includeCache && (raw.cache_creation_input_tokens ?? raw.cacheWriteInputTokens ?? raw.cacheWriteTokens),
    includeCache && (raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cacheReadTokens),
  );
}

export function extractOpenCodeTokens(obj: Record<string, unknown>): number | undefined {
  // MarshAI also accepts step counters without an explicit event type.
  const part = obj.part as Record<string, unknown> | undefined;
  const usage = extractUsage({ type: "step_finish", tokens: part?.tokens ?? obj.tokens });
  if (usage.kind === "step") {
    const { raw } = usage;
    if (typeof raw.total === "number" && raw.total > 0) return raw.total;
    const cache = raw.cache as Record<string, unknown> | undefined;
    const total = sumCounters(raw.input, raw.output, raw.reasoning, cache?.read, cache?.write);
    if (total !== undefined) return total;
  }
  return extractTokensUsed(obj.usage);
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

export function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  return parseCliEnvelope(text.trim());
}

/**
 * Extracts all JSON envelope/event objects in wire order using Exogent's `parseCliEnvelopes`,
 * normalizing outer Unicode whitespace (BOM/NBSP) per line so warning banners followed by
 * single-line or pretty-printed multi-line JSON objects are recovered consistently.
 */
export function parseJsonEnvelopes(text: string): Record<string, unknown>[] {
  const normalized = text
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .join("\n");
  return parseCliEnvelopes(normalized);
}

export function* jsonRecords(lines: readonly string[]) {
  yield* parseCliEnvelopes(lines.map((line) => line.trim()).join("\n"));
}

export function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  // Some releases write a warning banner before a single-line or pretty-printed JSON envelope.
  const whole = parseJsonRecord(text);
  if (whole) return whole;
  return parseJsonEnvelopes(text).at(-1);
}

const DEFAULT_LOG_TAIL_BYTES = 512 * 1024;

/** Reads up to `maxBytes` from the end of a regular non-symlink log file, trimming any partial leading line. */
export function readLogTailText(logPath: string, maxBytes = DEFAULT_LOG_TAIL_BYTES): string | null {
  if (!logPath) return null;
  let fd: number | undefined;
  try {
    const pre = fs.lstatSync(logPath, { throwIfNoEntry: false });
    if (!pre || pre.isSymbolicLink() || !pre.isFile()) return null;
    if (pre.size <= 0) return "";
    fd = fs.openSync(
      logPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== pre.dev || stat.ino !== pre.ino) return null;
    if (stat.size <= 0) return "";
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = fs.readSync(fd, buf, offset, len - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    let text = buf.subarray(0, offset).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function extractThreadFields(obj: Record<string, unknown>, dialect: "codex" | "custom"): ParsedStdoutEvent {
  const thread = obj.thread as Record<string, unknown> | undefined;
  const worktree = obj.worktree as Record<string, unknown> | undefined;
  const codex = dialect === "codex";
  const id = codex ? obj.thread_id ?? obj.session_id ?? thread?.id
    : obj.session_id ?? obj.thread_id ?? obj.conversation_id ?? thread?.id;
  const dir = obj.worktree_path ?? obj.worktreePath ?? worktree?.path ?? thread?.worktree_path;
  return {
    sessionId: typeof id === "string" && (codex || id.length > 0) ? id : undefined,
    tokensUsed: extractTokensUsed(obj.usage, !codex),
    worktreePath: typeof dir === "string" && dir.length > 0 ? dir : undefined,
  };
}

// Read native answer parts without treating tool failures or a failed task
// verdict as a failed transport. MarshAI reconciles terminal records separately.
export function nativeAnswer(adapter: OneshotCliAdapter, record: Record<string, unknown>): string | undefined {
  let text: string | undefined;
  const accept = (value: string) => { text = value.trim() || undefined; };
  adapter.readEvent?.(record, {
    message: accept, resultPart: accept,
    delta() {}, progress() {}, fail() {}, tool() {}, addUsage() {},
  });
  return text;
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
    const inner = parseCliEnvelope(rawLastMessage);
    if (isStructuredTaskResult(inner)) result = inner;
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
    const out = execFileSync("git", ["--no-optional-locks", ...args], {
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
    | { kind: "base"; diff: ReturnType<typeof computeCombinedWorktreeDiff> }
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
    const { diff } = mode;
    sections.push({
      heading: "Working tree status",
      body: diff.status_files.map(file => `${file.status} ${file.path}`).join("\n"),
      summary: true,
    }, {
      heading: "Combined diff stat",
      body: diff.diff_stats.map(file => `${file.added ?? "-"}\t${file.deleted ?? "-"}\t${file.path}`).join("\n"),
      summary: true,
    }, {
      heading: `Combined diff from ${diff.merge_base_commit}${diff.truncated ? " (truncated)" : ""}`,
      body: diff.diff_text,
      summary: false,
    });
    // A net patch can hide committed or staged lines overwritten by later local edits.
    if (diff.has_uncommitted_changes) {
      const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
      pushIfPresent("Staged diff", [...args, "--cached", diff.head_commit, "--"], false);
      pushIfPresent("Unstaged diff", args, false);
    }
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

function buildGitProbeEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!env) return undefined;
  const pathEntries = Object.entries(env).filter(([key]) => key.toLowerCase() === "path");
  let nonEmptyPath: string | undefined;
  let hasEmptyPath = false;
  for (const [, value] of pathEntries) {
    if (typeof value === "string" && value.trim().length > 0) {
      nonEmptyPath = value;
    } else {
      hasEmptyPath = true;
    }
  }
  // Keep single non-empty PATH/Path entries untouched; normalize Windows mixed-casing or empty PATH overrides.
  if (nonEmptyPath && !hasEmptyPath && pathEntries.length === 1) return env;
  let hostPath = nonEmptyPath;
  if (!hostPath) {
    for (const [key, value] of Object.entries(process.env)) {
      if (key.toLowerCase() === "path" && typeof value === "string" && value.trim().length > 0) {
        hostPath = value;
      }
    }
  }
  if (!hostPath) return env;
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== "path") next[key] = value;
  }
  next.PATH = hostPath;
  return next;
}

/** Builds a read-only code review prompt for executors without a native review subcommand (or when honoring output schemas). */
export function buildGitReviewPrompt(
  req: ReviewRequest,
  { env, noShell = false, maxInlineBytes = DEFAULT_MAX_INLINE_REVIEW_BYTES }: BuildGitReviewPromptOptions = {}
): string {
  const gitEnv = buildGitProbeEnv(env);
  let targetClause: string;
  let inlineContext: string | undefined;

  if (req.base && noShell) {
    const cleanEnv = stripGitLocationEnv(gitEnv ?? process.env);
    if (isGitRepository(req.cwd, cleanEnv)) {
      const options = { env: cleanEnv, maxDiffBytes: maxInlineBytes };
      let diff;
      try {
        diff = computeCombinedWorktreeDiff(req.cwd, { ...options, baseRef: req.base });
        targetClause = `Review all changes relative to merge-base ${diff.merge_base_commit} (base "${req.base}"): committed changes, staged changes, unstaged changes, and untracked files.`;
      } catch (err) {
        if (!(err instanceof NoCommonMergeBaseError)) throw err;
        diff = computeCombinedWorktreeDiff(req.cwd, options);
        targetClause = `${err.message} Review the uncommitted changes and flag the unavailable committed comparison against "${req.base}".`;
      }
      inlineContext = collectInlineGitReviewContext(req.cwd, { kind: "base", diff }, cleanEnv, maxInlineBytes);
    } else {
      targetClause = `Review all changes against base branch "${req.base}" (committed, staged, unstaged, and untracked files).`;
    }
  } else if (req.base) {
    const baseCommit = tryResolveGitReviewRef(req.cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${req.base}^{commit}`,
    ], gitEnv);
    const mergeBase = baseCommit
      ? tryResolveGitReviewRef(req.cwd, ["merge-base", baseCommit, "HEAD"], gitEnv)
      : null;
    if (mergeBase) {
      targetClause = `Review all changes relative to merge-base ${mergeBase} (base "${req.base}") by inspecting committed changes (git diff ${mergeBase}..HEAD), staged changes (git diff --cached), unstaged changes (git diff), and untracked files (git status) separately.`;
    } else if (baseCommit) {
      targetClause = `Review all changes relative to base commit ${baseCommit} (base "${req.base}"; no common merge-base was found — verify fetched history if shallow/diverged) by inspecting committed changes (git diff ${baseCommit}..HEAD), staged changes (git diff --cached), unstaged changes (git diff), and untracked files (git status) separately.`;
    } else {
      if (isGitRepository(req.cwd, gitEnv)) {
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
    ], gitEnv);
    if (commitSha) {
      if (noShell) {
        targetClause = `Review the changes introduced by commit ${commitSha}.`;
        inlineContext = collectInlineGitReviewContext(
          req.cwd,
          { kind: "commit", sha: commitSha },
          gitEnv,
          maxInlineBytes
        );
      } else {
        targetClause = `Review the changes introduced by commit ${commitSha} (e.g. git show ${commitSha}).`;
      }
    } else {
      if (isGitRepository(req.cwd, gitEnv)) {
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
    if (isGitRepository(req.cwd, gitEnv)) {
      inlineContext = collectInlineGitReviewContext(
        req.cwd,
        { kind: "uncommitted" },
        gitEnv,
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
