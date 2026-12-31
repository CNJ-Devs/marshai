import type { TaskRecord } from "../types.js";

const QUOTA_ERROR_PATTERN =
  /\b429\b|quota|rate[ _-]?limit|resource[ _-]?exhausted|too many requests|usage limit/i;

export function isQuotaErrorText(text: string | undefined): boolean {
  return Boolean(text && QUOTA_ERROR_PATTERN.test(text));
}

export function quotaHit(task: TaskRecord): boolean {
  if (task.status === "completed" && (!task.result || task.result.status === "completed")) {
    return false;
  }
  const messages = [task.error, ...(task.result?.blockers ?? []), task.result?.summary, task.rawLastMessage];
  return messages.some(isQuotaErrorText);
}
