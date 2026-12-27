import type { DashboardTaskItem, LivenessState, TaskStatus } from "./types";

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
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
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
