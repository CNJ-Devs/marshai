import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "../config.js";
import { listLegions as listStoredLegions, readBoardMessages } from "../legion/store.js";
import { getTasksRoot, TaskRecordSchema } from "../store.js";
import type { TaskRecord } from "../types.js";
import {
  assertSafeTaskId,
  readBoundedTextFile,
  resolveSafeTaskFile,
} from "../ui/safe-fs.js";

const MAX_HOOK_META_BYTES = 2 * 1024 * 1024;
const MAX_CURSOR_BYTES = 256 * 1024;
const MAX_DIGEST_ITEMS = 8;
const MAX_TRACKED_TASKS = 500;
const MAX_SCANNED_TASKS = 250;

interface HookCursorState {
  lastTaskUpdatedAt: string;
  seenTaskStates: Record<string, string>;
  legionBoardSeq: Record<string, number>;
}

export interface PendingDigestResult {
  hasUpdates: boolean;
  summary: string;
  newTaskIds: string[];
  newBoardEvents: Array<{ legionId: string; seq: number; author: string }>;
}

function sanitizeCursorKey(raw: string | undefined): string {
  const cleaned = (raw ?? "default").trim().replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.slice(0, 80) || "default";
}

function isPathInsideDir(rootDir: string, candidate: string): boolean {
  const rel = path.relative(rootDir, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveSafeCursorPath(marshaiHome: string, key: string): string | null {
  try {
    // Reject symlinked or non-directory marshaiHome BEFORE calling mkdirSync.
    const existingHome = fs.lstatSync(marshaiHome, { throwIfNoEntry: false });
    if (existingHome) {
      if (existingHome.isSymbolicLink() || !existingHome.isDirectory()) return null;
    } else {
      fs.mkdirSync(marshaiHome, { recursive: true });
      const createdHome = fs.lstatSync(marshaiHome);
      if (createdHome.isSymbolicLink() || !createdHome.isDirectory()) return null;
    }
    const canonicalHome = fs.realpathSync.native(marshaiHome);

    const stateDir = path.join(canonicalHome, "state");
    const stateStat = fs.lstatSync(stateDir, { throwIfNoEntry: false });
    if (!stateStat) {
      fs.mkdirSync(stateDir, { recursive: true });
    } else if (stateStat.isSymbolicLink() || !stateStat.isDirectory()) {
      return null;
    }
    const canonicalState = fs.realpathSync.native(stateDir);
    if (!isPathInsideDir(canonicalHome, canonicalState)) return null;

    const filePath = path.join(canonicalState, `hook-cursor-${sanitizeCursorKey(key)}.json`);
    const fileStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
      return null;
    }
    return filePath;
  } catch {
    return null;
  }
}

function loadCursorState(cursorPath: string | null): HookCursorState {
  const empty: HookCursorState = {
    lastTaskUpdatedAt: "",
    seenTaskStates: {},
    legionBoardSeq: {},
  };
  if (!cursorPath) return empty;
  const read = readBoundedTextFile(cursorPath, MAX_CURSOR_BYTES);
  if (!read || read.truncated) return empty;
  try {
    const parsed = JSON.parse(read.text) as Partial<HookCursorState>;
    return {
      lastTaskUpdatedAt:
        typeof parsed.lastTaskUpdatedAt === "string" ? parsed.lastTaskUpdatedAt : "",
      seenTaskStates:
        parsed.seenTaskStates && typeof parsed.seenTaskStates === "object"
          ? { ...parsed.seenTaskStates }
          : {},
      legionBoardSeq:
        parsed.legionBoardSeq && typeof parsed.legionBoardSeq === "object"
          ? { ...parsed.legionBoardSeq }
          : {},
    };
  } catch {
    return empty;
  }
}

function extractUpdatedAtFromSig(sig: string): string {
  const idx = sig.indexOf(":");
  return idx >= 0 ? sig.slice(idx + 1) : "";
}

function saveCursorState(cursorPath: string | null, state: HookCursorState): void {
  if (!cursorPath) return;
  let tmpPath: string | null = null;
  try {
    // Keep the newest MAX_TRACKED_TASKS entries by updatedAt descending so new tasks are never evicted.
    const entries = Object.entries(state.seenTaskStates);
    const trimmedSeen =
      entries.length > MAX_TRACKED_TASKS
        ? Object.fromEntries(
            entries
              .sort((a, b) =>
                extractUpdatedAtFromSig(b[1]).localeCompare(extractUpdatedAtFromSig(a[1]))
              )
              .slice(0, MAX_TRACKED_TASKS)
          )
        : state.seenTaskStates;
    const payload = JSON.stringify(
      {
        lastTaskUpdatedAt: state.lastTaskUpdatedAt,
        seenTaskStates: trimmedSeen,
        legionBoardSeq: state.legionBoardSeq,
      },
      null,
      2
    );

    const suffix = crypto.randomBytes(6).toString("hex");
    tmpPath = `${cursorPath}.${process.pid}.${suffix}.tmp`;
    const openFlags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(tmpPath, openFlags, 0o600);
    try {
      fs.writeFileSync(fd, `${payload}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, cursorPath);
    tmpPath = null;
  } catch {
    // Non-fatal: hooks must stay fail-open.
  } finally {
    if (tmpPath) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
}

function listSafeRecentTasks(marshaiHome: string): TaskRecord[] {
  try {
    const tasksRoot = getTasksRoot(marshaiHome);
    const rootStat = fs.lstatSync(tasksRoot, { throwIfNoEntry: false });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return [];
    }
    const canonicalRoot = fs.realpathSync.native(tasksRoot);
    const entries = fs.readdirSync(canonicalRoot, { withFileTypes: true });

    // Pre-sort newest directories by mtime descending and cap reads to keep hooks <5ms.
    const candidates: Array<{ name: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      try {
        const st = fs.lstatSync(path.join(canonicalRoot, entry.name));
        if (!st.isSymbolicLink() && st.isDirectory()) {
          candidates.push({ name: entry.name, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Skip unreadable entries.
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const records: TaskRecord[] = [];
    for (const cand of candidates.slice(0, MAX_SCANNED_TASKS)) {
      try {
        const safeId = assertSafeTaskId(cand.name);
        const metaPath = resolveSafeTaskFile(safeId, "meta.json", marshaiHome);
        if (!metaPath) continue;
        const read = readBoundedTextFile(metaPath, MAX_HOOK_META_BYTES);
        if (!read || read.truncated) continue;
        const parsed = TaskRecordSchema.safeParse(JSON.parse(read.text));
        if (parsed.success) {
          records.push(parsed.data);
        }
      } catch {
        // Skip corrupt/unsafe task dirs.
      }
    }
    records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return records;
  } catch {
    return [];
  }
}

function listSafeRecentLegions(marshaiHome: string): ReturnType<typeof listStoredLegions> {
  try {
    return listStoredLegions(25, marshaiHome);
  } catch {
    return [];
  }
}

function isCoordinatorRelevantBoardMsg(msg: {
  author: string;
  mentions: string[];
  tags: string[];
  kind?: string;
}): boolean {
  if (msg.author === "coordinator") return false;
  return (
    msg.mentions.includes("coordinator") ||
    msg.mentions.includes("all") ||
    msg.tags.includes("stall") ||
    msg.tags.includes("done") ||
    msg.tags.includes("quota") ||
    msg.kind === "stall"
  );
}

export interface BuildPendingDigestOptions {
  marshaiHome?: string;
  cursorKey?: string;
  /** When true, initializes cursor baseline without emitting historical backlog on the very first run. */
  seedBaselineIfMissing?: boolean;
  /** Include Antigravity sidecar deep link pill when true. */
  includeSidecarLink?: boolean;
}

/**
 * Fast (<5ms) Context-Firewall-safe disk scan of newly finished tasks and unread
 * `@coordinator`/stall Legion board messages, deduplicated by a persisted cursor under `MARSHAI_HOME/state/`.
 */
export function buildPendingDigest(options: BuildPendingDigestOptions = {}): PendingDigestResult {
  const empty: PendingDigestResult = {
    hasUpdates: false,
    summary: "",
    newTaskIds: [],
    newBoardEvents: [],
  };

  try {
    const marshaiHome = options.marshaiHome ?? getMarshaiHome();
    const cursorPath = resolveSafeCursorPath(marshaiHome, options.cursorKey ?? "default");
    // Fail open immediately if MARSHAI_HOME or state/ is unsafe (e.g. symlinked).
    if (!cursorPath) {
      return empty;
    }

    const cursorExisted = fs.existsSync(cursorPath);
    const state = loadCursorState(cursorPath);

    const tasks = listSafeRecentTasks(marshaiHome);
    const legions = listSafeRecentLegions(marshaiHome);

    if (!cursorExisted && options.seedBaselineIfMissing) {
      for (const task of tasks) {
        if (task.status !== "running") {
          state.seenTaskStates[task.taskId] = `${task.status}:${task.updatedAt}`;
        }
      }
      state.lastTaskUpdatedAt = tasks[0]?.updatedAt ?? new Date().toISOString();
      for (const legion of legions) {
        try {
          const msgs = readBoardMessages(legion.legionId, { limit: 1 }, marshaiHome);
          state.legionBoardSeq[legion.legionId] = msgs.at(-1)?.seq ?? 0;
        } catch {
          // Skip unsafe/corrupt legion board.
        }
      }
      saveCursorState(cursorPath, state);
      return empty;
    }

    const newTaskLines: string[] = [];
    const newTaskIds: string[] = [];
    for (const task of tasks) {
      if (task.status === "running") continue;
      const sig = `${task.status}:${task.updatedAt}`;
      if (state.seenTaskStates[task.taskId] === sig) continue;
      state.seenTaskStates[task.taskId] = sig;
      newTaskIds.push(task.taskId);
      if (newTaskLines.length < MAX_DIGEST_ITEMS) {
        const brief = task.result?.summary
          ? ` — ${task.result.summary.slice(0, 120)}`
          : task.error
            ? ` — ${task.error.slice(0, 120)}`
            : "";
        newTaskLines.push(`- Task \`${task.taskId}\` (${task.executor}): **${task.status}**${brief}`);
      }
    }
    if (tasks[0]?.updatedAt) {
      state.lastTaskUpdatedAt = tasks[0].updatedAt;
    }

    const newBoardLines: string[] = [];
    const newBoardEvents: Array<{ legionId: string; seq: number; author: string }> = [];
    for (const legion of legions) {
      const prevSeq = state.legionBoardSeq[legion.legionId] ?? 0;
      let msgs: ReturnType<typeof readBoardMessages> = [];
      try {
        msgs = readBoardMessages(legion.legionId, { sinceSeq: prevSeq, limit: 50 }, marshaiHome);
      } catch {
        continue;
      }
      const maxSeq = msgs.at(-1)?.seq ?? prevSeq;
      if (maxSeq > prevSeq) {
        state.legionBoardSeq[legion.legionId] = maxSeq;
      }
      for (const msg of msgs) {
        if (!isCoordinatorRelevantBoardMsg(msg)) continue;
        newBoardEvents.push({ legionId: legion.legionId, seq: msg.seq, author: msg.author });
        if (newBoardLines.length < MAX_DIGEST_ITEMS) {
          const snippet = msg.text.replace(/\s+/g, " ").trim().slice(0, 140);
          newBoardLines.push(
            `- Legion \`${legion.legionId}\` #${msg.seq} (@${msg.author}): ${snippet}`
          );
        }
      }
    }

    const hasUpdates = newTaskIds.length > 0 || newBoardEvents.length > 0;
    if (hasUpdates || !cursorExisted) {
      saveCursorState(cursorPath, state);
    }

    if (!hasUpdates) {
      return empty;
    }

    const lines = ["[MarshAI Background Digest] New background updates ready:"];
    if (newTaskLines.length > 0) {
      lines.push(...newTaskLines);
      if (newTaskIds.length > newTaskLines.length) {
        lines.push(`- …and ${newTaskIds.length - newTaskLines.length} more task update(s).`);
      }
    }
    if (newBoardLines.length > 0) {
      lines.push(...newBoardLines);
      if (newBoardEvents.length > newBoardLines.length) {
        lines.push(`- …and ${newBoardEvents.length - newBoardLines.length} more board post(s).`);
      }
    }
    if (options.includeSidecarLink) {
      lines.push("Open live panel: [Open MarshAI UI](sidecar://marshai/dashboard/)");
    } else {
      lines.push("Inspect details via `marshai_status` / `marshai_board` / `marshai_dashboard`.");
    }

    return {
      hasUpdates: true,
      summary: lines.join("\n"),
      newTaskIds,
      newBoardEvents,
    };
  } catch {
    return empty;
  }
}

export interface AntigravityPreInvocationInput {
  conversationId?: string;
  invocationNum?: unknown;
  hookEventName?: string;
}

export interface AntigravityPreInvocationOutput {
  injectSteps?: Array<{
    systemMessage: {
      systemMessage: string;
    };
  }>;
}

/**
 * Evaluates an Antigravity `PreInvocation` hook payload and returns strict protojson
 * `PreInvocationHookResult` (always fail-open `{}` on mid-turn calls, bad input, or no updates).
 */
export function evaluateAntigravityPreInvocationHook(
  rawStdin: string,
  options?: { marshaiHome?: string; seedBaselineIfMissing?: boolean }
): AntigravityPreInvocationOutput {
  try {
    let payload: AntigravityPreInvocationInput = {};
    if (rawStdin.trim()) {
      const parsed: unknown = JSON.parse(rawStdin);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as AntigravityPreInvocationInput;
      } else {
        return {};
      }
    }

    // Strict invocationNum === 0 gate (also rejects non-numeric values like "2").
    if (payload.invocationNum !== undefined && payload.invocationNum !== 0) {
      return {};
    }

    const digest = buildPendingDigest({
      marshaiHome: options?.marshaiHome,
      cursorKey: `antigravity-${typeof payload.conversationId === "string" ? payload.conversationId : "default"}`,
      seedBaselineIfMissing: options?.seedBaselineIfMissing ?? true,
      includeSidecarLink: true,
    });

    if (!digest.hasUpdates) {
      return {};
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: digest.summary,
          },
        },
      ],
    };
  } catch {
    return {};
  }
}

export interface CodexHookInput {
  hook_event_name?: string;
  session_id?: string;
  thread_id?: string;
  turn_id?: string;
  cwd?: string;
  stop_hook_active?: boolean;
}

export interface CodexHookOutput {
  systemMessage?: string;
  hookSpecificOutput?: {
    hookEventName: "UserPromptSubmit";
    additionalContext: string;
  };
}

/**
 * Evaluates a Codex CLI lifecycle hook payload (`UserPromptSubmit` or `Stop`) and returns
 * fail-open JSON (`{}` when no updates, unsupported event, `stop_hook_active === true`, or invalid input).
 */
export function evaluateCodexHook(
  rawStdin: string,
  options?: { marshaiHome?: string; seedBaselineIfMissing?: boolean }
): CodexHookOutput {
  try {
    let payload: CodexHookInput = {};
    if (rawStdin.trim()) {
      const parsed: unknown = JSON.parse(rawStdin);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as CodexHookInput;
      } else {
        return {};
      }
    }

    const eventName =
      typeof payload.hook_event_name === "string" && payload.hook_event_name.trim()
        ? payload.hook_event_name.trim()
        : "UserPromptSubmit";

    if (eventName !== "UserPromptSubmit" && eventName !== "Stop") {
      return {};
    }

    // Never emit on recursive Stop invocations so we cannot trigger a Stop loop.
    if (eventName === "Stop" && payload.stop_hook_active === true) {
      return {};
    }

    const sessionKey =
      (typeof payload.session_id === "string" && payload.session_id.trim()) ||
      (typeof payload.thread_id === "string" && payload.thread_id.trim()) ||
      "default";

    const digest = buildPendingDigest({
      marshaiHome: options?.marshaiHome,
      cursorKey: `codex-${sessionKey}`,
      seedBaselineIfMissing: options?.seedBaselineIfMissing ?? true,
      includeSidecarLink: false,
    });

    if (!digest.hasUpdates) {
      return {};
    }

    if (eventName === "Stop") {
      return {
        systemMessage: digest.summary,
      };
    }

    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: digest.summary,
      },
    };
  } catch {
    return {};
  }
}

export interface ClaudeHookInput {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  stop_hook_active?: boolean;
}

export interface ClaudeHookOutput {
  systemMessage?: string;
  hookSpecificOutput?: {
    hookEventName: "UserPromptSubmit";
    additionalContext: string;
  };
}

/**
 * Evaluates a Claude Code lifecycle hook payload (`UserPromptSubmit` or `Stop`) and returns
 * fail-open JSON (`{}` on no updates, unsupported event, `stop_hook_active === true`, or bad input).
 */
export function evaluateClaudeHook(
  rawStdin: string,
  options?: { marshaiHome?: string; seedBaselineIfMissing?: boolean }
): ClaudeHookOutput {
  try {
    let payload: ClaudeHookInput = {};
    if (rawStdin.trim()) {
      const parsed: unknown = JSON.parse(rawStdin);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as ClaudeHookInput;
      } else {
        return {};
      }
    }

    const eventName =
      typeof payload.hook_event_name === "string" && payload.hook_event_name.trim()
        ? payload.hook_event_name.trim()
        : "UserPromptSubmit";

    if (eventName !== "UserPromptSubmit" && eventName !== "Stop") {
      return {};
    }

    if (eventName === "Stop" && payload.stop_hook_active === true) {
      return {};
    }

    const sessionKey =
      (typeof payload.session_id === "string" && payload.session_id.trim()) || "default";

    const digest = buildPendingDigest({
      marshaiHome: options?.marshaiHome,
      cursorKey: `claude-${sessionKey}`,
      seedBaselineIfMissing: options?.seedBaselineIfMissing ?? true,
      includeSidecarLink: false,
    });

    if (!digest.hasUpdates) {
      return {};
    }

    if (eventName === "Stop") {
      return {
        systemMessage: digest.summary,
      };
    }

    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: digest.summary,
      },
    };
  } catch {
    return {};
  }
}

export interface CursorHookInput {
  version?: number;
  hook_event_name?: string;
  conversation_id?: string;
  generation_id?: string;
  workspace_roots?: string[];
  status?: string;
  loop_count?: number;
}

export interface CursorHookOutput {
  continue?: boolean;
  user_message?: string;
}

/**
 * Evaluates a Cursor lifecycle hook payload (`beforeSubmitPrompt` or `stop`) and returns
 * fail-open JSON (`{ continue: true }` on `beforeSubmitPrompt` so prompts are never blocked;
 * `{}` on `stop` when `loop_count > 0`, no updates, or unknown event).
 */
export function evaluateCursorHook(
  rawStdin: string,
  options?: { marshaiHome?: string; seedBaselineIfMissing?: boolean }
): CursorHookOutput {
  try {
    let payload: CursorHookInput = {};
    if (rawStdin.trim()) {
      const parsed: unknown = JSON.parse(rawStdin);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as CursorHookInput;
      } else {
        return { continue: true };
      }
    }

    const eventName =
      typeof payload.hook_event_name === "string" && payload.hook_event_name.trim()
        ? payload.hook_event_name.trim()
        : "beforeSubmitPrompt";

    if (eventName !== "beforeSubmitPrompt" && eventName !== "stop") {
      return {};
    }

    if (eventName === "stop" && payload.loop_count !== undefined && payload.loop_count !== 0) {
      return {};
    }

    const sessionKey =
      (typeof payload.conversation_id === "string" && payload.conversation_id.trim()) ||
      (typeof payload.generation_id === "string" && payload.generation_id.trim()) ||
      "default";

    const digest = buildPendingDigest({
      marshaiHome: options?.marshaiHome,
      cursorKey: `cursor-${sessionKey}`,
      seedBaselineIfMissing: options?.seedBaselineIfMissing ?? true,
      includeSidecarLink: false,
    });

    if (eventName === "stop") {
      return digest.hasUpdates ? { user_message: digest.summary } : {};
    }

    return digest.hasUpdates
      ? { continue: true, user_message: digest.summary }
      : { continue: true };
  } catch {
    return { continue: true };
  }
}
