import fs from "node:fs";
import path from "node:path";
import { getMarshaiHome } from "./config.js";
import { getTasksRoot, TaskRecordSchema } from "./store.js";
import type { AdapterKind, TaskKind, TaskRecord, TaskStatus } from "./types.js";

export interface TaskStatsFilters {
  since?: string;
  since_ms?: number;
  executor?: string;
  kind?: TaskKind;
  cwd?: string;
}

export interface DurationStats {
  count: number;
  min_ms: number | null;
  max_ms: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  avg_ms: number | null;
  total_ms: number;
}

export interface TokenStats {
  reported_tasks: number;
  total: number;
  avg: number | null;
}

export interface ReviewStats {
  total: number;
  completed: number;
  with_blockers: number;
  total_blockers: number;
}

export interface WorktreeStats {
  total_used: number;
  verified: number;
}

export interface ExecutorStatsRow {
  executor: string;
  adapter: AdapterKind;
  total_tasks: number;
  terminal_tasks: number;
  by_status: Record<TaskStatus, number>;
  success_rate: number | null;
  duration_ms: DurationStats;
  tokens: TokenStats;
  reviews: ReviewStats;
  worktrees: WorktreeStats;
}

export interface TaskStatsSummary {
  total_tasks: number;
  corrupt_tasks: number;
  by_status: Record<TaskStatus, number>;
  by_kind: Record<TaskKind, number>;
  terminal_tasks: number;
  success_rate: number | null;
  duration_ms: DurationStats;
  tokens: TokenStats;
  reviews: ReviewStats;
  worktrees: WorktreeStats;
}

export interface TaskStatsReport {
  schema: "marshai-stats/v1";
  ok: true;
  tasks_root: string;
  filters: TaskStatsFilters;
  summary: TaskStatsSummary;
  by_executor: ExecutorStatsRow[];
}

interface StatsBucket {
  totalTasks: number;
  byStatus: Record<TaskStatus, number>;
  byKind: Record<TaskKind, number>;
  durations: number[];
  tokenTasks: number;
  tokenTotal: number;
  reviews: ReviewStats;
  worktrees: WorktreeStats;
  latestAdapter?: AdapterKind;
  latestCreatedAt: string;
  latestTaskId: string;
}

const VALID_KINDS = new Set<TaskKind>(["run", "resume", "review"]);

function createBucket(): StatsBucket {
  return {
    totalTasks: 0,
    byStatus: {
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      timed_out: 0,
    },
    byKind: {
      run: 0,
      resume: 0,
      review: 0,
    },
    durations: [],
    tokenTasks: 0,
    tokenTotal: 0,
    reviews: {
      total: 0,
      completed: 0,
      with_blockers: 0,
      total_blockers: 0,
    },
    worktrees: {
      total_used: 0,
      verified: 0,
    },
    latestCreatedAt: "",
    latestTaskId: "",
  };
}

function stripTrailingSeparators(targetPath: string): string {
  const root = path.parse(targetPath).root;
  let result = targetPath;
  while (result.length > root.length && result.endsWith(path.sep)) {
    result = result.slice(0, -1);
  }
  return result;
}

function canonicalizePath(targetPath: string): string {
  try {
    // Resolve OS symlinks before lexical `..` collapse so `/symlink/..` resolves from the physical target.
    return stripTrailingSeparators(fs.realpathSync.native(targetPath));
  } catch {
    const root = path.parse(targetPath).root;
    const suffix: string[] = [];
    let current = targetPath;
    while (current.length > root.length) {
      while (current.length > root.length && (current.endsWith("/") || current.endsWith(path.sep))) {
        current = current.slice(0, -1);
      }
      const sepIdx = Math.max(current.lastIndexOf("/"), current.lastIndexOf(path.sep));
      if (sepIdx === -1) {
        if (current) suffix.unshift(current);
        current = "";
        break;
      }
      if (sepIdx < root.length) {
        const tail = current.slice(root.length);
        if (tail) suffix.unshift(tail);
        current = root;
      } else {
        const tail = current.slice(sepIdx + 1);
        if (tail) suffix.unshift(tail);
        current = current.slice(0, sepIdx) || (root || ".");
      }
      try {
        const realPrefix = fs.realpathSync.native(current);
        return stripTrailingSeparators(path.resolve(realPrefix, ...suffix));
      } catch {
        // Continue walking raw segments without collapsing `..` before resolving existing symlinks.
      }
    }
    if (!root) {
      try {
        return stripTrailingSeparators(path.resolve(fs.realpathSync.native("."), ...suffix));
      } catch {
        // Fall back to lexical resolution when cwd itself cannot be resolved.
      }
    }
    return stripTrailingSeparators(path.resolve(targetPath));
  }
}

function assertPinnedRoot(tasksRoot: string, expected: fs.Stats): void {
  const cur = fs.lstatSync(tasksRoot, { throwIfNoEntry: false });
  if (
    !cur ||
    cur.isSymbolicLink() ||
    !cur.isDirectory() ||
    cur.dev !== expected.dev ||
    cur.ino !== expected.ino
  ) {
    throw new Error(`Refusing symlink or non-directory at tasks root: ${tasksRoot}`);
  }
}

function isPinnedDir(dirPath: string, expected: fs.Stats): boolean {
  try {
    const cur = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    return Boolean(
      cur &&
        !cur.isSymbolicLink() &&
        cur.isDirectory() &&
        cur.dev === expected.dev &&
        cur.ino === expected.ino
    );
  } catch {
    return false;
  }
}

function readTaskMetaOnce(
  tasksRoot: string,
  rootFstat: fs.Stats,
  taskDir: string
): { present: boolean; raw?: string; unsafe?: boolean; retryable?: boolean } {
  const dirFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_DIRECTORY ?? 0);
  let dirFd: number;
  try {
    dirFd = fs.openSync(taskDir, dirFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { present: false } : { present: true, unsafe: true };
  }

  let metaFd: number | undefined;
  try {
    let dirFstat: fs.Stats;
    try {
      dirFstat = fs.fstatSync(dirFd);
    } catch {
      return { present: true, unsafe: true };
    }
    if (!dirFstat.isDirectory()) {
      return { present: true, unsafe: true };
    }
    assertPinnedRoot(tasksRoot, rootFstat);
    if (!isPinnedDir(taskDir, dirFstat)) {
      return { present: true, unsafe: true };
    }

    const metaPath = path.join(taskDir, "meta.json");
    let metaPre: fs.Stats | undefined;
    try {
      metaPre = fs.lstatSync(metaPath, { throwIfNoEntry: false });
    } catch {
      return { present: true, unsafe: true };
    }
    if (!metaPre) {
      return { present: false };
    }
    // Check lstat before open so platforms without O_NOFOLLOW (e.g. 0 on Windows) and FIFOs fail closed early.
    if (metaPre.isSymbolicLink() || !metaPre.isFile()) {
      return { present: true, unsafe: true };
    }

    try {
      metaFd = fs.openSync(
        metaPath,
        fs.constants.O_RDONLY |
          (fs.constants.O_NOFOLLOW ?? 0) |
          (fs.constants.O_NONBLOCK ?? 0)
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? { present: false } : { present: true, unsafe: true };
    }

    let metaFstat: fs.Stats;
    let metaPost: fs.Stats | undefined;
    try {
      metaFstat = fs.fstatSync(metaFd);
      metaPost = fs.lstatSync(metaPath, { throwIfNoEntry: false });
    } catch {
      return { present: true, unsafe: true };
    }
    assertPinnedRoot(tasksRoot, rootFstat);
    if (
      !metaFstat.isFile() ||
      !metaPost ||
      metaPost.isSymbolicLink() ||
      !metaPost.isFile() ||
      !isPinnedDir(taskDir, dirFstat)
    ) {
      return { present: true, unsafe: true };
    }
    if (
      metaFstat.dev !== metaPre.dev ||
      metaFstat.ino !== metaPre.ino ||
      metaPost.dev !== metaFstat.dev ||
      metaPost.ino !== metaFstat.ino
    ) {
      return { present: true, unsafe: true, retryable: true };
    }
    try {
      return { present: true, raw: fs.readFileSync(metaFd, "utf8") };
    } catch {
      return { present: true, unsafe: true };
    }
  } finally {
    if (metaFd !== undefined) fs.closeSync(metaFd);
    fs.closeSync(dirFd);
  }
}

function readTaskMetaNoFollow(
  tasksRoot: string,
  rootFstat: fs.Stats,
  taskDir: string
): { present: boolean; raw?: string; unsafe?: boolean } {
  // Retry once on regular-file inode replacement so concurrent atomic saveTask renames stay visible.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = readTaskMetaOnce(tasksRoot, rootFstat, taskDir);
    if (!res.retryable) {
      return res;
    }
  }
  return { present: true, unsafe: true };
}

function resolveDurationMs(task: TaskRecord): number | null {
  if (
    typeof task.durationMs === "number" &&
    Number.isFinite(task.durationMs) &&
    task.durationMs >= 0
  ) {
    return task.durationMs;
  }
  // Never synthesize running durations from wall clock; only terminal tasks with timestamps qualify.
  if (task.status === "running" || !task.completedAt) {
    return null;
  }
  const started = Date.parse(task.createdAt);
  const finished = Date.parse(task.completedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) {
    return null;
  }
  return finished - started;
}

function nearestRankPercentile(sortedAsc: number[], percentile: number): number {
  const idx = Math.max(0, Math.ceil((percentile / 100) * sortedAsc.length) - 1);
  return sortedAsc[Math.min(idx, sortedAsc.length - 1)]!;
}

function summarizeDurations(raw: number[]): DurationStats {
  if (raw.length === 0) {
    return {
      count: 0,
      min_ms: null,
      max_ms: null,
      p50_ms: null,
      p95_ms: null,
      avg_ms: null,
      total_ms: 0,
    };
  }
  const sorted = [...raw].sort((a, b) => a - b);
  const total = sorted.reduce((acc, val) => acc + val, 0);
  return {
    count: sorted.length,
    min_ms: sorted[0]!,
    max_ms: sorted[sorted.length - 1]!,
    p50_ms: nearestRankPercentile(sorted, 50),
    p95_ms: nearestRankPercentile(sorted, 95),
    avg_ms: Math.round(total / sorted.length),
    total_ms: Math.round(total),
  };
}

function recordTaskInBucket(bucket: StatsBucket, task: TaskRecord): void {
  bucket.totalTasks += 1;
  bucket.byStatus[task.status] += 1;
  bucket.byKind[task.kind] += 1;

  if (
    !bucket.latestAdapter ||
    task.createdAt > bucket.latestCreatedAt ||
    (task.createdAt === bucket.latestCreatedAt && task.taskId > bucket.latestTaskId)
  ) {
    bucket.latestAdapter = task.adapter;
    bucket.latestCreatedAt = task.createdAt;
    bucket.latestTaskId = task.taskId;
  }

  const duration = resolveDurationMs(task);
  if (duration !== null) {
    bucket.durations.push(duration);
  }

  if (
    typeof task.tokensUsed === "number" &&
    Number.isFinite(task.tokensUsed) &&
    task.tokensUsed >= 0
  ) {
    bucket.tokenTasks += 1;
    bucket.tokenTotal += task.tokensUsed;
  }

  if (task.kind === "review") {
    bucket.reviews.total += 1;
    if (task.status === "completed") {
      bucket.reviews.completed += 1;
    }
    const blockers = task.result?.blockers.length ?? 0;
    if (blockers > 0 || task.result?.status === "blocked") {
      bucket.reviews.with_blockers += 1;
    }
    bucket.reviews.total_blockers += blockers;
  }

  if (task.worktree === true) {
    bucket.worktrees.total_used += 1;
    if (task.worktreePathVerified === true) {
      bucket.worktrees.verified += 1;
    }
  }
}

function finalizeMetrics(bucket: StatsBucket): {
  terminal_tasks: number;
  success_rate: number | null;
  duration_ms: DurationStats;
  tokens: TokenStats;
  reviews: ReviewStats;
  worktrees: WorktreeStats;
} {
  const terminalTasks = bucket.totalTasks - bucket.byStatus.running;
  const successRate =
    terminalTasks > 0
      ? Number((bucket.byStatus.completed / terminalTasks).toFixed(4))
      : null;

  return {
    terminal_tasks: terminalTasks,
    success_rate: successRate,
    duration_ms: summarizeDurations(bucket.durations),
    tokens: {
      reported_tasks: bucket.tokenTasks,
      total: bucket.tokenTotal,
      avg: bucket.tokenTasks > 0 ? Math.round(bucket.tokenTotal / bucket.tokenTasks) : null,
    },
    reviews: bucket.reviews,
    worktrees: bucket.worktrees,
  };
}

/** Computes fail-closed local observability statistics across persisted task metadata. */
export function computeTaskStats(options?: {
  marshaiHome?: string;
  sinceMs?: number;
  sinceRaw?: string;
  executor?: string;
  kind?: TaskKind;
  cwd?: string;
  nowMs?: number;
}): TaskStatsReport {
  const marshaiHome = options?.marshaiHome ?? getMarshaiHome();
  const tasksRoot = getTasksRoot(marshaiHome);

  if (options?.kind !== undefined && !VALID_KINDS.has(options.kind)) {
    throw new Error(
      `Invalid kind "${String(options.kind)}". Expected run, resume, or review.`
    );
  }
  if (
    options?.sinceMs !== undefined &&
    (!Number.isFinite(options.sinceMs) || options.sinceMs < 0)
  ) {
    throw new Error(`Invalid since duration (${String(options.sinceMs)}ms).`);
  }

  const canonicalCwd =
    options?.cwd !== undefined ? canonicalizePath(options.cwd) : undefined;
  const filters: TaskStatsFilters = {
    ...(options?.sinceRaw !== undefined ? { since: options.sinceRaw } : {}),
    ...(options?.sinceMs !== undefined ? { since_ms: options.sinceMs } : {}),
    ...(options?.executor !== undefined ? { executor: options.executor } : {}),
    ...(options?.kind !== undefined ? { kind: options.kind } : {}),
    ...(canonicalCwd !== undefined ? { cwd: canonicalCwd } : {}),
  };

  let rootFd: number | undefined;
  let rootFstat: fs.Stats | undefined;
  const rootStat = fs.lstatSync(tasksRoot, { throwIfNoEntry: false });
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory at tasks root: ${tasksRoot}`);
    }
    try {
      rootFd = fs.openSync(
        tasksRoot,
        fs.constants.O_RDONLY |
          (fs.constants.O_NOFOLLOW ?? 0) |
          (fs.constants.O_DIRECTORY ?? 0)
      );
      rootFstat = fs.fstatSync(rootFd);
      if (!rootFstat.isDirectory()) {
        throw new Error(`Refusing non-directory at tasks root: ${tasksRoot}`);
      }
    } catch (err) {
      if (rootFd !== undefined) fs.closeSync(rootFd);
      throw err instanceof Error && err.message.includes("tasks root")
        ? err
        : new Error(`Refusing symlink or non-directory at tasks root: ${tasksRoot}`);
    }
  }

  const totalBucket = createBucket();
  const executorBuckets = new Map<string, StatsBucket>();
  let corruptTasks = 0;

  if (rootFd !== undefined && rootFstat) {
    try {
      const nowMs = options?.nowMs ?? Date.now();
      const cutoffMs = options?.sinceMs !== undefined ? nowMs - options.sinceMs : null;
      const entries = fs.readdirSync(tasksRoot, { withFileTypes: true });
      assertPinnedRoot(tasksRoot, rootFstat);

      for (const entry of entries) {
        // Dirent.isDirectory() stays false for symlinks, preventing symlink dir traversal under tasksRoot.
        if (!entry.isDirectory()) {
          continue;
        }
        const taskDir = path.join(tasksRoot, entry.name);
        const metaRead = readTaskMetaNoFollow(tasksRoot, rootFstat, taskDir);
        if (!metaRead.present) {
          continue;
        }
        if (metaRead.unsafe || metaRead.raw === undefined) {
          corruptTasks += 1;
          continue;
        }

        let record: TaskRecord;
        try {
          const parsed = JSON.parse(metaRead.raw) as unknown;
          const validated = TaskRecordSchema.safeParse(parsed);
          if (!validated.success || validated.data.taskId !== entry.name) {
            corruptTasks += 1;
            continue;
          }
          record = validated.data;
        } catch {
          corruptTasks += 1;
          continue;
        }

        if (cutoffMs !== null) {
          const createdMs = Date.parse(record.createdAt);
          const effectiveMs = Number.isFinite(createdMs)
            ? createdMs
            : Date.parse(record.updatedAt);
          if (!Number.isFinite(effectiveMs) || effectiveMs < cutoffMs || effectiveMs > nowMs) {
            continue;
          }
        }
        if (options?.executor !== undefined && record.executor !== options.executor) {
          continue;
        }
        if (options?.kind !== undefined && record.kind !== options.kind) {
          continue;
        }
        if (canonicalCwd !== undefined && canonicalizePath(record.cwd) !== canonicalCwd) {
          continue;
        }

        recordTaskInBucket(totalBucket, record);
        let execBucket = executorBuckets.get(record.executor);
        if (!execBucket) {
          execBucket = createBucket();
          executorBuckets.set(record.executor, execBucket);
        }
        recordTaskInBucket(execBucket, record);
      }
    } finally {
      fs.closeSync(rootFd);
    }
  }

  const totalMetrics = finalizeMetrics(totalBucket);
  const byExecutor: ExecutorStatsRow[] = [...executorBuckets.entries()]
    .map(([executor, bucket]) => ({
      executor,
      adapter: bucket.latestAdapter!,
      total_tasks: bucket.totalTasks,
      by_status: bucket.byStatus,
      ...finalizeMetrics(bucket),
    }))
    .sort((a, b) => b.total_tasks - a.total_tasks || a.executor.localeCompare(b.executor));

  return {
    schema: "marshai-stats/v1",
    ok: true,
    tasks_root: tasksRoot,
    filters,
    summary: {
      total_tasks: totalBucket.totalTasks,
      corrupt_tasks: corruptTasks,
      by_status: totalBucket.byStatus,
      by_kind: totalBucket.byKind,
      ...totalMetrics,
    },
    by_executor: byExecutor,
  };
}

function formatMs(ms: number | null): string {
  if (ms === null) return "-";
  if (ms < 1_000) return `${ms}ms`;
  return `${(ms / 1_000).toFixed(ms >= 10_000 ? 1 : 2)}s`;
}

function formatRate(rate: number | null): string {
  return rate === null ? "-" : `${(rate * 100).toFixed(1)}%`;
}

/** Formats a computed stats report as a concise terminal summary. */
export function formatStatsReport(report: TaskStatsReport): string {
  const { summary, by_executor: executors, filters } = report;
  const lines: string[] = [`Tasks root: ${report.tasks_root}`];

  const activeFilters = [
    filters.since ? `since=${filters.since}` : null,
    filters.executor ? `executor=${filters.executor}` : null,
    filters.kind ? `kind=${filters.kind}` : null,
    filters.cwd ? `cwd=${filters.cwd}` : null,
  ].filter(Boolean);
  if (activeFilters.length > 0) {
    lines.push(`Filters:    ${activeFilters.join(", ")}`);
  }

  lines.push(
    `Tasks:      ${summary.total_tasks} (terminal=${summary.terminal_tasks}, running=${summary.by_status.running}, corrupt=${summary.corrupt_tasks})`
  );
  lines.push(
    `Status:     completed=${summary.by_status.completed}, failed=${summary.by_status.failed}, cancelled=${summary.by_status.cancelled}, timed_out=${summary.by_status.timed_out} | success_rate=${formatRate(summary.success_rate)}`
  );
  lines.push(
    `Kind:       run=${summary.by_kind.run}, resume=${summary.by_kind.resume}, review=${summary.by_kind.review}`
  );
  lines.push(
    `Duration:   avg=${formatMs(summary.duration_ms.avg_ms)} p50=${formatMs(summary.duration_ms.p50_ms)} p95=${formatMs(summary.duration_ms.p95_ms)} min=${formatMs(summary.duration_ms.min_ms)} max=${formatMs(summary.duration_ms.max_ms)} (n=${summary.duration_ms.count})`
  );
  lines.push(
    `Tokens:     total=${summary.tokens.total} avg=${summary.tokens.avg ?? "-"} (reported=${summary.tokens.reported_tasks})`
  );
  lines.push(
    `Reviews:    total=${summary.reviews.total} completed=${summary.reviews.completed} with_blockers=${summary.reviews.with_blockers} total_blockers=${summary.reviews.total_blockers}`
  );
  lines.push(
    `Worktrees:  used=${summary.worktrees.total_used} verified=${summary.worktrees.verified}`
  );

  if (executors.length === 0) {
    lines.push("Executors:  (none)");
    return lines.join("\n");
  }

  lines.push("\nBy Executor:");
  for (const row of executors) {
    lines.push(
      `  - ${row.executor} (${row.adapter}): total=${row.total_tasks} ok=${row.by_status.completed}/${row.terminal_tasks} (${formatRate(row.success_rate)}) avg=${formatMs(row.duration_ms.avg_ms)} p95=${formatMs(row.duration_ms.p95_ms)} tokens=${row.tokens.total} review_blockers=${row.reviews.total_blockers}`
    );
  }
  return lines.join("\n");
}
