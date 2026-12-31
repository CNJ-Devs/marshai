import type {
  DashboardTaskItem,
  EditorScheme,
  LegionOutcome,
  LivenessState,
  TaskStatus,
} from "./types";

export function shortTaskId(taskId: string): string {
  const parts = taskId.split("_");
  if (parts.length >= 3) {
    return parts.at(-1) ?? taskId.slice(-6);
  }
  return taskId.length > 10 ? taskId.slice(-8) : taskId;
}

export function formatDurationMs(ms?: number | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) {
    return totalSec < 10 ? `${(ms / 1000).toFixed(1)}s` : `${totalSec}s`;
  }
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return `${min}m ${sec.toString().padStart(2, "0")}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${(min % 60).toString().padStart(2, "0")}m`;
}

export function getTaskElapsedMs(task: DashboardTaskItem, nowMs: number): number | null {
  if (typeof task.duration_ms === "number" && Number.isFinite(task.duration_ms)) {
    return task.duration_ms;
  }
  const started = Date.parse(task.created_at);
  if (!Number.isFinite(started)) return null;
  if (task.status === "running") {
    return Math.max(0, nowMs - started);
  }
  const ended = task.completed_at ? Date.parse(task.completed_at) : Date.parse(task.updated_at);
  if (!Number.isFinite(ended)) return null;
  return Math.max(0, ended - started);
}

export function formatRelativeAge(isoOrMs: string | number | null, nowMs: number): string {
  if (isoOrMs === null) return "—";
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return "—";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 3) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatTokens(tokens?: number | null): string {
  if (tokens === undefined || tokens === null || !Number.isFinite(tokens)) return "—";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

export function formatRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export type LegionStatusTone = "active" | "ok" | "warn" | "subtle";

export function legionOutcomeLabel(
  status: "active" | "finished",
  outcome?: LegionOutcome
): string {
  if (status !== "finished") return "Active";
  switch (outcome) {
    case "completed":
      return "Completed";
    case "partial":
      return "Partial";
    case "cancelled":
      return "Cancelled";
    default:
      return "Finished";
  }
}

export function legionOutcomeTone(
  status: "active" | "finished",
  outcome?: LegionOutcome
): LegionStatusTone {
  if (status !== "finished") return "active";
  switch (outcome) {
    case "completed":
      return "ok";
    case "partial":
      return "warn";
    case "cancelled":
    default:
      return "subtle";
  }
}

export function legionOutcomeChipClass(
  status: "active" | "finished",
  outcome?: LegionOutcome
): string {
  const tone = legionOutcomeTone(status, outcome);
  return tone === "active" ? "chip running" : `chip ${tone}`;
}

export function legionOutcomeDotColor(outcome?: LegionOutcome): string {
  switch (outcome) {
    case "completed":
      return "var(--marsh-ok)";
    case "partial":
      return "var(--marsh-warn)";
    case "cancelled":
    default:
      return "var(--marsh-text-muted)";
  }
}

export function truthfulProgressPercent(done: number, total: number, allowFull = true): number {
  if (total <= 0) return 0;
  if (done >= total) return allowFull ? 100 : 99;
  return Math.min(99, Math.round((done / total) * 100));
}

export function canMarkWorkerWorkstreamDone(
  legion: { status: "active" | "finished"; outcome?: LegionOutcome } | undefined,
  plan: { steps: ReadonlyArray<{ status: string }> } | null | undefined
): boolean {
  if (legion?.status !== "finished") return true;
  if (legion.outcome === "cancelled" || legion.outcome === "partial") return false;
  if (!plan || plan.steps.length === 0) return true;
  return plan.steps.every((step) => step.status === "done" || step.status === "skipped");
}

export function statusLabel(status: TaskStatus | "all"): string {
  switch (status) {
    case "all":
      return "All";
    case "running":
      return "Running";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "timed_out":
      return "Timed out";
    case "cancelled":
      return "Cancelled";
  }
}

export function livenessLabel(state: LivenessState): string {
  switch (state) {
    case "active":
      return "Live";
    case "working":
      return "Working";
    case "quiet":
      return "Quiet";
    case "orphaned":
      return "Orphaned?";
    case "terminal":
      return "";
  }
}

export function buildResumePrompt(task: DashboardTaskItem): string {
  return `Continue MarshAI task ${task.task_id} via marshai_resume(task_id: "${task.task_id}", prompt: "...")`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  const focused = document.activeElement;
  const textarea = document.createElement("textarea");
  try {
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.left = "-9999px";
    // Native modal dialogs make the rest of the document inert.
    const host = focused?.closest("dialog[open]") ?? document.querySelector("dialog[open]") ?? document.body;
    host.appendChild(textarea);
    textarea.focus();
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export function pathToFileUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, "/");
  const encoded = normalized
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return normalized.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

const ALLOWED_EDITOR_URI_RE = /^(cursor|vscode|vscode-insiders|zed):\/\/file\//i;

export function isAllowedEditorUri(url: string): boolean {
  if (!ALLOWED_EDITOR_URI_RE.test(url)) return false;
  if (/[\x00-\x1f\x7f?#]/.test(url)) return false;
  const marker = "://file/";
  const idx = url.toLowerCase().indexOf(marker);
  if (idx === -1) return false;
  const afterFile = url.slice(idx + marker.length);
  if (!afterFile) return false;
  return !afterFile.split("/").some((seg) => seg === ".." || seg === ".");
}

/**
 * Builds a safe OS editor deep-link (`cursor://file/...`, `vscode://file/...`,
 * `vscode-insiders://file/...`, `zed://file/...`) after validating absolute path containment.
 * Returns null for `antigravity-pane`, `copy`, or unsafe/relative paths.
 */
export function buildEditorDeepLink(
  scheme: EditorScheme,
  absPath: string,
  line?: number
): string | null {
  if (
    scheme !== "cursor" &&
    scheme !== "vscode" &&
    scheme !== "vscode-insiders" &&
    scheme !== "zed"
  ) {
    return null;
  }
  const trimmed = absPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return null;
  }
  if (trimmed.replace(/\\/g, "/").split("/").includes("..")) {
    return null;
  }
  const parsed = normalizeSegments(trimmed);
  if (!parsed || parsed.segments.length === 0) {
    return null;
  }
  const encodedSegments = parsed.segments.map((seg) => encodeURIComponent(seg)).join("/");
  const uriPath = parsed.isWinDrive
    ? `/${parsed.prefix}${encodedSegments}`
    : `/${encodedSegments}`;
  const lineSuffix =
    typeof line === "number" && Number.isInteger(line) && line >= 1 ? `:${line}` : "";
  const url = `${scheme}://file${uriPath}${lineSuffix}`;
  return isAllowedEditorUri(url) ? url : null;
}

export function editorSchemeOpenLabel(scheme: EditorScheme): string {
  switch (scheme) {
    case "antigravity-pane":
      return "Open in side pane";
    case "cursor":
      return "Open in Cursor";
    case "vscode":
      return "Open in VS Code";
    case "vscode-insiders":
      return "Open in VS Code Insiders";
    case "zed":
      return "Open in Zed";
    case "copy":
      return "Copy";
  }
}

function normalizeSegments(
  rawPath: string
): { prefix: string; isWinDrive: boolean; segments: string[] } | null {
  if (!rawPath || rawPath.includes("\0")) return null;
  const slash = rawPath.replace(/\\/g, "/");
  // Reject UNC paths (//server/share or \\server\share).
  if (slash.startsWith("//")) return null;

  let prefix = "";
  let rest = slash;
  let isWinDrive = false;
  if (/^[a-zA-Z]:\//.test(slash)) {
    prefix = `${slash[0]!.toUpperCase()}:/`;
    rest = slash.slice(3);
    isWinDrive = true;
  } else if (slash.startsWith("/")) {
    prefix = "/";
    rest = slash.slice(1);
  } else {
    return null;
  }

  const out: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return { prefix, isWinDrive, segments: out };
}

/**
 * Resolves a task-reported file path strictly inside `baseDir` (verified worktree or cwd).
 * Rejects NUL bytes, UNC paths, Windows drive-relative paths, directory-self paths, and any
 * relative or absolute path escaping `baseDir`.
 */
export function resolveTaskFilePath(baseDir: string, filePath: string): string | null {
  const trimmedFile = filePath.trim();
  if (!trimmedFile || trimmedFile.includes("\0")) return null;
  const base = normalizeSegments(baseDir.trim());
  if (!base) return null;

  const slashFile = trimmedFile.replace(/\\/g, "/");
  // Reject UNC paths and Windows drive-relative paths (e.g. "D:secret.txt" or "C:..\\foo").
  if (slashFile.startsWith("//")) return null;
  const hasDrivePrefix = /^[a-zA-Z]:/.test(slashFile);
  if (hasDrivePrefix && !/^[a-zA-Z]:\//.test(slashFile)) return null;

  const isAbs = slashFile.startsWith("/") || hasDrivePrefix;

  if (isAbs) {
    const target = normalizeSegments(slashFile);
    if (!target || target.prefix !== base.prefix) return null;
    // Must be strictly inside baseDir (not baseDir itself).
    if (target.segments.length <= base.segments.length) return null;
    for (let i = 0; i < base.segments.length; i += 1) {
      const a = base.isWinDrive ? target.segments[i]!.toLowerCase() : target.segments[i]!;
      const b = base.isWinDrive ? base.segments[i]!.toLowerCase() : base.segments[i]!;
      if (a !== b) return null;
    }
    return `${target.prefix}${target.segments.join("/")}`;
  }

  const combined = [...base.segments];
  const minDepth = base.segments.length;
  for (const part of slashFile.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (combined.length <= minDepth) return null;
      combined.pop();
    } else {
      combined.push(part);
    }
  }
  if (combined.length <= minDepth) return null;
  return `${base.prefix}${combined.join("/")}`;
}

export function buildTriagePrompt(
  task: DashboardTaskItem,
  summary?: string,
  blockers?: string[]
): string {
  const lines = [
    `Triage and fix MarshAI task ${task.task_id} (${task.status}, executor: ${task.executor}${task.model ? ` / ${task.model}` : ""}).`,
    `Workspace: ${task.worktree_path_verified !== false && task.worktree_path ? task.worktree_path : task.cwd}`,
    task.error ? `Error: ${task.error}` : null,
    summary ? `Summary: ${summary}` : null,
    blockers && blockers.length > 0 ? `Blockers:\n- ${blockers.join("\n- ")}` : null,
    `Inspect via marshai_status(task_id: "${task.task_id}", include_raw: true) or resume with marshai_resume(task_id: "${task.task_id}", prompt: "...").`,
  ];
  return lines.filter(Boolean).join("\n");
}
