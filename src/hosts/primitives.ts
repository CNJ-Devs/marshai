import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { completable } from "@modelcontextprotocol/sdk/server/completable.js";
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  ErrorCode,
  McpError,
  RootsListChangedNotificationSchema,
  type LoggingLevel,
  type ServerNotification,
  type ServerRequest,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { createProgressReporter, type Progress } from "endogent/server";
import { z } from "zod";
import { getConfigPath, getMarshaiHome, loadConfig } from "../config.js";
import {
  assertSafeLegionDir,
  assertSafeLegionId,
  listLegions as listStoredLegions,
  loadLegion,
  loadMembers,
  loadPlan,
  readBoardMessages,
} from "../legion/store.js";
import { getTasksRoot, TaskRecordSchema } from "../store.js";
import type { TaskRecord } from "../types.js";
import {
  assertSafeTaskId,
  readBoundedTextFile,
  resolveSafeTaskFile,
} from "../ui/safe-fs.js";
import { formatWorktreeVisibility } from "../wait.js";
import { isFormElicitationSupported, isRootsSupported } from "./detect.js";
import type { HostSignals } from "./types.js";

const MAX_SAFE_META_BYTES = 2 * 1024 * 1024;
const ROOTS_LIST_TIMEOUT_MS = 3_000;

export function toolProgressCallback(
  extra?: Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, "_meta" | "sendNotification">
): ((event: Progress) => void) | undefined {
  if (extra?._meta?.progressToken === undefined) return undefined;
  // The SDK adds the JSON-RPC envelope. A disconnected listener must never interrupt a task or wait.
  const reporter = createProgressReporter(extra._meta.progressToken, ({ method, params }) =>
    extra.sendNotification({ method, params })
  );
  return (event) => { void reporter.report(event).catch(() => undefined); };
}

/** Truthful MCP tool annotations for pure read-only inspection & dashboard opening tools. */
export const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Truthful MCP tool annotations for code-review tools (read-only on repo, invokes external CLI). */
export const REVIEW_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

/** Truthful MCP tool annotations for coding-agent execution & legion orchestration tools. */
export const WORKSPACE_MUTATING_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/** Truthful MCP tool annotations for idempotent task cancellation tools. */
export const CANCEL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

/** Truthful MCP tool annotations for append-only legion message board operations. */
export const BOARD_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

function parseFileRootUri(uri: string): string | null {
  if (!uri.startsWith("file://")) {
    return null;
  }
  try {
    return path.resolve(fileURLToPath(uri));
  } catch {
    return null;
  }
}

/**
 * Tracks MCP client workspace roots (`roots/list` + `notifications/roots/list_changed`).
 * Safely chains onto any existing `server.server.oninitialized` callback and guards
 * against out-of-order concurrent `listRoots()` responses with monotonic request sequencing.
 */
export class WorkspaceRootsTracker {
  private readonly server: McpServer;
  private readonly getSignals: () => HostSignals;
  private roots: string[] = [];
  private synced = false;
  private requestSeq = 0;
  private appliedSeq = 0;
  private inFlight: Promise<string[]> | null = null;

  constructor(server: McpServer, getSignals: () => HostSignals) {
    this.server = server;
    this.getSignals = getSignals;

    const prevOnInitialized = server.server.oninitialized;
    server.server.oninitialized = () => {
      prevOnInitialized?.();
      if (isRootsSupported(this.getSignals())) {
        void this.refresh();
      }
    };

    server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
      if (isRootsSupported(this.getSignals())) {
        await this.refresh();
      }
    });
  }

  /** Synchronously returns the latest cached workspace roots. */
  getRoots(): string[] {
    return [...this.roots];
  }

  /** Returns the primary (first) detected workspace root, if any. */
  getPrimaryRoot(): string | undefined {
    return this.roots[0];
  }

  /**
   * Ensures at least one roots sync has settled if the client supports `roots`,
   * avoiding startup race conditions right after `notifications/initialized`.
   */
  async getRootsAsync(): Promise<string[]> {
    if (this.inFlight) {
      return [...(await this.inFlight)];
    }
    if (
      !this.synced &&
      this.server.isConnected() &&
      this.server.server.getClientCapabilities() !== undefined &&
      isRootsSupported(this.getSignals())
    ) {
      return [...(await this.refresh())];
    }
    return [...this.roots];
  }

  /** Actively fetches `roots/list` from the connected client and updates the cache. */
  async refresh(): Promise<string[]> {
    if (!this.server.isConnected() || this.server.server.getClientCapabilities() === undefined) {
      return [...this.roots];
    }
    if (!isRootsSupported(this.getSignals())) {
      this.synced = true;
      return [...this.roots];
    }

    const seq = ++this.requestSeq;
    const run = (async () => {
      try {
        const res = await this.server.server.listRoots(undefined, {
          timeout: ROOTS_LIST_TIMEOUT_MS,
        });
        const next: string[] = [];
        const seen = new Set<string>();
        for (const root of res.roots ?? []) {
          const parsed = parseFileRootUri(root.uri);
          if (parsed && !seen.has(parsed)) {
            seen.add(parsed);
            next.push(parsed);
          }
        }
        if (seq >= this.appliedSeq) {
          this.roots = next;
          this.appliedSeq = seq;
        }
      } catch {
        // Non-fatal: keep last known roots if client declines or times out.
      } finally {
        this.synced = true;
      }
      return [...this.roots];
    })();

    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    }
  }
}

/**
 * Emits a Context-Firewall-safe structured MCP log notification (`notifications/message`).
 * Never throws or writes to stdout.
 */
export function emitServerLog(
  server: McpServer,
  level: LoggingLevel,
  logger: string,
  data: Record<string, unknown>
): void {
  if (!server.isConnected()) {
    return;
  }
  void server
    .sendLoggingMessage({
      level,
      logger,
      data,
    })
    .catch(() => undefined);
}

export interface HighRiskConfirmationRequest {
  mode?: "fail-closed" | "best-effort";
  action: string;
  message: string;
  detail: string;
  signal?: AbortSignal;
}

export interface HighRiskConfirmationResult {
  allowed: boolean;
  source: "elicitation" | "skipped";
  reason?: string;
}

/**
 * Gates high-risk actions (`sandbox="danger-full-access"`, dirty-worktree `kill(force: true)`)
 * behind MCP form Elicitations (`elicitation/create`) when the client advertises form
 * elicitation support and `hostFeatures.elicitations !== false`.
 * Some hosts advertise a method they do not implement. Treat that as unavailable.
 */
export async function confirmHighRiskAction(
  server: McpServer,
  signals: HostSignals,
  req: HighRiskConfirmationRequest
): Promise<HighRiskConfirmationResult> {
  const skipped: HighRiskConfirmationResult = req.mode === "fail-closed"
    ? { allowed: false, source: "skipped", reason: `Cannot approve "${req.action}" without MCP elicitation.` }
    : { allowed: true, source: "skipped" };
  if (
    !server.isConnected() ||
    !isFormElicitationSupported(signals) ||
    signals.features?.elicitations === false
  ) {
    return skipped;
  }

  try {
    const result = await server.server.elicitInput(
      {
        mode: "form",
        message: req.message,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: `Confirm ${req.action}`,
              description: req.detail,
              default: false,
            },
          },
          required: ["confirm"],
        },
      },
      req.signal ? { signal: req.signal } : undefined
    );

    if (result.action === "accept" && result.content?.confirm === true) {
      return { allowed: true, source: "elicitation" };
    }
    return {
      allowed: false,
      source: "elicitation",
      reason: `High-risk action "${req.action}" was not approved via MCP elicitation (action=${result.action}).`,
    };
  } catch (err) {
    if (err instanceof McpError && err.code === ErrorCode.MethodNotFound) {
      return skipped;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      allowed: false,
      source: "elicitation",
      reason: `High-risk action "${req.action}" aborted because elicitation failed: ${msg}`,
    };
  }
}

export interface UniversalPrimitivesDeps {
  marshaiHome?: string;
  configPath?: string;
  rootsTracker: WorkspaceRootsTracker;
}

function resolveHome(deps: UniversalPrimitivesDeps): string {
  return (
    deps.marshaiHome ??
    (deps.configPath ? path.dirname(deps.configPath) : getMarshaiHome())
  );
}

function resolveConfigFile(deps: UniversalPrimitivesDeps): string {
  return (
    deps.configPath ??
    (deps.marshaiHome ? path.join(deps.marshaiHome, "config.json") : getConfigPath())
  );
}

/**
 * Reads a single task record strictly inside `<marshaiHome>/tasks/<taskId>/meta.json`
 * with symlink rejection (`resolveSafeTaskFile`) and `O_NOFOLLOW` bounded read.
 */
function readSafeTaskRecord(taskId: string, marshaiHome: string): TaskRecord | null {
  const safeId = assertSafeTaskId(taskId);
  const safeMetaPath = resolveSafeTaskFile(safeId, "meta.json", marshaiHome);
  if (!safeMetaPath) {
    return null;
  }
  const read = readBoundedTextFile(safeMetaPath, MAX_SAFE_META_BYTES);
  if (!read || read.truncated) {
    return null;
  }
  const parsed = TaskRecordSchema.safeParse(JSON.parse(read.text));
  return parsed.success ? parsed.data : null;
}

/**
 * Enumerates valid tasks strictly inside `<marshaiHome>/tasks/` without following symlinks
 * on the tasks root, task directories, or `meta.json` files.
 */
function listSafeTasksDetailed(
  marshaiHome: string,
  limit?: number
): { tasks: TaskRecord[]; corruptCount: number } {
  const tasksRoot = getTasksRoot(marshaiHome);
  const rootStat = fs.lstatSync(tasksRoot, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { tasks: [], corruptCount: 0 };
  }
  const canonicalRoot = fs.realpathSync.native(tasksRoot);
  const entries = fs.readdirSync(canonicalRoot, { withFileTypes: true });
  const records: TaskRecord[] = [];
  let corruptCount = 0;

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    try {
      const safeId = assertSafeTaskId(entry.name);
      const safeMetaPath = resolveSafeTaskFile(safeId, "meta.json", marshaiHome);
      if (!safeMetaPath) {
        continue;
      }
      const read = readBoundedTextFile(safeMetaPath, MAX_SAFE_META_BYTES);
      if (!read || read.truncated) {
        corruptCount += 1;
        continue;
      }
      const validated = TaskRecordSchema.safeParse(JSON.parse(read.text));
      if (!validated.success) {
        corruptCount += 1;
        continue;
      }
      records.push(validated.data);
    } catch {
      corruptCount += 1;
    }
  }

  records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    tasks: limit !== undefined ? records.slice(0, Math.max(0, limit)) : records,
    corruptCount,
  };
}

function filterPrefix(candidates: string[], prefix: string | undefined, limit = 25): string[] {
  const needle = (prefix ?? "").trim().toLowerCase();
  const matched = needle
    ? candidates.filter((item) => item.toLowerCase().includes(needle))
    : candidates;
  return matched.slice(0, limit);
}

function listExecutorNames(deps: UniversalPrimitivesDeps): string[] {
  try {
    const cfg = loadConfig(resolveConfigFile(deps));
    return Object.keys(cfg.executors);
  } catch {
    return [];
  }
}

function listLegionIds(deps: UniversalPrimitivesDeps): string[] {
  try {
    return listStoredLegions(50, resolveHome(deps)).map((legion) => legion.legionId);
  } catch {
    return [];
  }
}

function listTaskIds(deps: UniversalPrimitivesDeps): string[] {
  try {
    return listSafeTasksDetailed(resolveHome(deps), 50).tasks.map((task) => task.taskId);
  } catch {
    return [];
  }
}

function formatResourceTaskSummary(record: TaskRecord): Record<string, unknown> {
  return {
    task_id: record.taskId,
    kind: record.kind,
    status: record.status,
    executor: record.executor,
    adapter: record.adapter,
    model: record.model,
    effort: record.effort,
    sandbox: record.sandbox,
    cwd: record.cwd,
    prompt_preview: record.promptPreview,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    completed_at: record.completedAt,
    duration_ms: record.durationMs,
    exit_code: record.exitCode,
    tokens_used: record.tokensUsed,
    worktree: record.worktree ?? false,
    ...formatWorktreeVisibility(record),
    ...(record.gitSnapshot ? { git_snapshot: record.gitSnapshot } : {}),
    ...(record.result ? { result: record.result } : {}),
    ...(record.error ? { error: record.error } : {}),
    log_path: record.logPath,
  };
}

function truncateBoardSnippet(text: string, maxLen = 400): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function normalizeTemplateVar(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

/**
 * Registers universal MCP Prompts (with `completable` autocompletions) and
 * Context-Firewall-safe MCP Resources & ResourceTemplates.
 */
export function registerUniversalPromptsAndResources(
  server: McpServer,
  deps: UniversalPrimitivesDeps
): void {
  const completeExecutor = (value: string | undefined) =>
    filterPrefix(listExecutorNames(deps), value);

  const completeLegionId = (value: string | undefined) =>
    filterPrefix(listLegionIds(deps), value);

  const completeView = (value: string | undefined) =>
    filterPrefix(["legions", "tasks", "stats"], value);

  const completeReviewTarget = (value: string | undefined) =>
    filterPrefix(["uncommitted", "main", "master", "HEAD~1"], value);

  // --- Universal MCP Prompts (portable slash commands across MCP clients) ---

  server.registerPrompt(
    "marshai_open_dashboard",
    {
      title: "Open MarshAI Dashboard",
      description: "Open or focus the live MarshAI Legion & Task dashboard.",
      argsSchema: {
        view: completable(
          z.enum(["legions", "tasks", "stats"]).optional().describe("Initial dashboard view."),
          completeView as (value: "legions" | "tasks" | "stats" | undefined) => ("legions" | "tasks" | "stats")[]
        ),
        legion_id: completable(
          z.string().optional().describe("Optional legion ID to focus."),
          completeLegionId
        ),
      },
    },
    ({ view, legion_id }) => {
      const args: Record<string, string> = {};
      if (view) args.view = view;
      if (legion_id?.trim()) args.legion_id = legion_id.trim();
      const argHint = Object.keys(args).length > 0 ? JSON.stringify(args) : "{}";
      return {
        description: "Open the live MarshAI visual dashboard.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Call \`marshai_dashboard\` with arguments ${argHint} so the user can inspect active legions, tasks, logs, and executor health.`,
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "marshai_start_legion",
    {
      title: "Start a MarshAI Multi-Agent Legion",
      description:
        "Orchestrate a multi-agent MarshAI Legion with isolated worktrees, shared board, and visual dashboard tracking.",
      argsSchema: {
        goal: z.string().min(1).describe("High-level goal for the Legion."),
        cwd: z
          .string()
          .optional()
          .describe("Target repository path (defaults to the first detected MCP root)."),
        workers: z
          .string()
          .optional()
          .describe("Comma-separated worker roles or count hint (e.g. 'implementer,verifier')."),
        executor: completable(
          z.string().optional().describe("Preferred executor profile name."),
          completeExecutor
        ),
      },
    },
    async ({ goal, cwd, workers, executor }) => {
      const detectedRoots = await deps.rootsTracker.getRootsAsync();
      const targetCwd = cwd?.trim() || detectedRoots[0] || "<absolute_repo_path>";
      const workerLine = workers?.trim()
        ? `- Suggested workers: ${workers.trim()}`
        : "- Choose 2–4 focused workers with disjoint file ownership.";
      const execLine = executor?.trim()
        ? `- Preferred executor: \`${executor.trim()}\``
        : "- Call `marshai_list` to verify ready executors and routing policy.";
      return {
        description: `Start a MarshAI Legion for: ${goal}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Orchestrate a MarshAI Legion for the following goal:`,
                `Goal: ${goal}`,
                `Workspace: ${targetCwd}`,
                execLine,
                workerLine,
                "",
                "Steps:",
                "1. Call `marshai_mission(action=\"create\", title=..., goal=..., cwd=...)`.",
                "2. Call `marshai_dashboard(legion_id=...)` so the user has live visibility.",
                "3. Register plan steps via `marshai_mission(action=\"plan\", ...)` and dispatch workers via `marshai_mission(action=\"add\", workspace=\"share\"|\"branch\", ...)`.",
                "4. Wait for completion without tight polling (`marshai legion wait` in a background shell or `marshai_board(action=\"wait\")`), then verify and summarize results.",
              ].join("\n"),
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "marshai_parallel_audit",
    {
      title: "Run Parallel Read-Only Audit Legion",
      description:
        "Launch read-only parallel auditor workers across architecture, security, and test-coverage angles.",
      argsSchema: {
        scope: z.string().min(1).describe("Feature, diff, PR, or subsystem to audit."),
        cwd: z
          .string()
          .optional()
          .describe("Target repository path (defaults to the first detected MCP root)."),
        executor: completable(
          z.string().optional().describe("Preferred executor profile name."),
          completeExecutor
        ),
      },
    },
    async ({ scope, cwd, executor }) => {
      const detectedRoots = await deps.rootsTracker.getRootsAsync();
      const targetCwd = cwd?.trim() || detectedRoots[0] || "<absolute_repo_path>";
      const execNote = executor?.trim() ? ` using executor \`${executor.trim()}\`` : "";
      return {
        description: `Parallel read-only audit of: ${scope}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Run a parallel read-only audit Legion for: ${scope}`,
                `Workspace: ${targetCwd}`,
                "",
                `1. Create a Legion with \`marshai_mission(action="create", title="Audit: ${scope}", cwd="${targetCwd}")\` and open \`marshai_dashboard\`.`,
                `2. Spawn parallel \`sandbox="read-only"\` workers${execNote} (e.g. correctness, security/containment, tests/edge-cases) via \`marshai_mission(action="add", tasks=[...], sandbox="read-only")\`.`,
                `3. Synthesize all findings by severity (P0/P1/P2) with file:line evidence before proposing edits.`,
              ].join("\n"),
            },
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "marshai_review_changes",
    {
      title: "Run Independent Code Review",
      description: "Dispatch an independent non-interactive code review via `marshai_review`.",
      argsSchema: {
        target: completable(
          z
            .string()
            .optional()
            .describe("Review target: 'uncommitted', base branch name (e.g. 'main'), or commit SHA."),
          completeReviewTarget
        ),
        cwd: z
          .string()
          .optional()
          .describe("Target Git repository path (defaults to the first detected MCP root)."),
        executor: completable(
          z.string().optional().describe("Preferred executor profile name."),
          completeExecutor
        ),
      },
    },
    async ({ target, cwd, executor }) => {
      const detectedRoots = await deps.rootsTracker.getRootsAsync();
      const targetCwd = cwd?.trim() || detectedRoots[0] || "<absolute_repo_path>";
      const resolvedTarget = target?.trim() || "uncommitted";
      const targetClause =
        resolvedTarget === "uncommitted"
          ? "`uncommitted: true`"
          : /^[0-9a-f]{7,40}$/i.test(resolvedTarget)
            ? `\`commit: "${resolvedTarget}"\``
            : `\`base: "${resolvedTarget}"\``;
      const execClause = executor?.trim() ? `, \`executor: "${executor.trim()}"\`` : "";
      return {
        description: `Independent code review (${resolvedTarget})`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Run \`marshai_review\` on \`cwd: "${targetCwd}"\` with ${targetClause}${execClause}. Report actionable defects by severity and propose concrete fixes.`,
            },
          },
        ],
      };
    }
  );

  // --- Context-Firewall-Safe MCP Resources & ResourceTemplates ---

  server.registerResource(
    "marshai-active-tasks",
    "marshai://tasks/active",
    {
      title: "Active MarshAI Tasks",
      description:
        "Context-Firewall-safe snapshot of currently running MarshAI tasks and recent task counts (omits raw logs and secret env vars).",
      mimeType: "application/json",
    },
    async (uri) => {
      const home = resolveHome(deps);
      const { tasks, corruptCount } = listSafeTasksDetailed(home);
      const running = tasks
        .filter((t) => t.status === "running")
        .map(formatResourceTaskSummary);
      const counts = {
        all: tasks.length,
        running: running.length,
        completed: tasks.filter((t) => t.status === "completed").length,
        failed: tasks.filter((t) => t.status === "failed").length,
        timed_out: tasks.filter((t) => t.status === "timed_out").length,
        cancelled: tasks.filter((t) => t.status === "cancelled").length,
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                generated_at: new Date().toISOString(),
                status_counts: counts,
                corrupt_count: corruptCount,
                active_tasks: running,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    "marshai-active-legions",
    "marshai://legions/active",
    {
      title: "Active MarshAI Legions",
      description: "Context-Firewall-safe summary of active multi-agent MarshAI legions.",
      mimeType: "application/json",
    },
    async (uri) => {
      const home = resolveHome(deps);
      const allLegions = listStoredLegions(50, home);
      const active = allLegions
        .filter((l) => l.status === "active")
        .map((legion) => {
          let members: ReturnType<typeof loadMembers> = [];
          let membersUnreadable = false;
          try {
            members = loadMembers(legion.legionId, home);
          } catch {
            membersUnreadable = true;
          }
          return {
            legion_id: legion.legionId,
            title: legion.title,
            goal: legion.goal,
            cwd: legion.cwd,
            status: legion.status,
            ...(legion.outcome ? { outcome: legion.outcome } : {}),
            created_at: legion.createdAt,
            updated_at: legion.updatedAt,
            member_count: members.filter((m) => m.status !== "killed").length,
            working_count: members.filter((m) => m.status === "working").length,
            ...(membersUnreadable ? { members_unreadable: true } : {}),
          };
        });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                generated_at: new Date().toISOString(),
                total_legions: allLegions.length,
                active_legions: active,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    "marshai-executors",
    "marshai://executors",
    {
      title: "Configured MarshAI Executors",
      description:
        "Configured MarshAI executor profiles and routing defaults (environment secrets are strictly omitted).",
      mimeType: "application/json",
    },
    async (uri) => {
      const cfgPath = resolveConfigFile(deps);
      const cfg = loadConfig(cfgPath);
      const executors = Object.entries(cfg.executors).map(([name, profile]) => ({
        name,
        is_default: name === cfg.defaultExecutor,
        adapter: profile.adapter,
        enabled: profile.enabled,
        sandbox: profile.sandbox,
        model: profile.model,
        effort: profile.effort,
        role: profile.role,
        tags: profile.tags,
        description: profile.description,
      }));
      const detectedRoots = await deps.rootsTracker.getRootsAsync();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                default_executor: cfg.defaultExecutor,
                default_wait_ms: cfg.defaultWaitMs,
                default_timeout_ms: cfg.defaultTimeoutMs,
                detected_roots: detectedRoots,
                executors,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  const taskTemplate = new ResourceTemplate("marshai://tasks/{task_id}", {
    list: async () => {
      const home = resolveHome(deps);
      const { tasks } = listSafeTasksDetailed(home, 25);
      return {
        resources: tasks.map((task) => ({
          uri: `marshai://tasks/${task.taskId}`,
          name: task.taskId,
          title: `${task.executor} · ${task.status} (${task.taskId})`,
          description: task.promptPreview || `${task.kind} task in ${path.basename(task.cwd)}`,
          mimeType: "application/json",
        })),
      };
    },
    complete: {
      task_id: (value) => filterPrefix(listTaskIds(deps), value),
    },
  });

  server.registerResource(
    "marshai-task-summary",
    taskTemplate,
    {
      title: "MarshAI Task Summary",
      description:
        "Context-Firewall-safe summary of a single MarshAI task (strictly contained within MARSHAI_HOME; omits raw logs and env secrets).",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = normalizeTemplateVar(variables.task_id);
      const safeId = assertSafeTaskId(rawId);
      const home = resolveHome(deps);
      const parsed = readSafeTaskRecord(safeId, home);
      if (!parsed) {
        throw new Error(`Task not found: ${safeId}`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(formatResourceTaskSummary(parsed), null, 2),
          },
        ],
      };
    }
  );

  const legionTemplate = new ResourceTemplate("marshai://legions/{legion_id}", {
    list: async () => {
      const home = resolveHome(deps);
      const legions = listStoredLegions(25, home);
      return {
        resources: legions.map((legion) => ({
          uri: `marshai://legions/${legion.legionId}`,
          name: legion.legionId,
          title: `${legion.title} (${legion.status})`,
          description: legion.goal || `Legion in ${path.basename(legion.cwd)}`,
          mimeType: "application/json",
        })),
      };
    },
    complete: {
      legion_id: (value) => filterPrefix(listLegionIds(deps), value),
    },
  });

  server.registerResource(
    "marshai-legion-summary",
    legionTemplate,
    {
      title: "MarshAI Legion Overview",
      description:
        "Context-Firewall-safe overview of a single MarshAI Legion including status, plan, member roster, and bounded recent board entries.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = normalizeTemplateVar(variables.legion_id);
      const safeId = assertSafeLegionId(rawId);
      const home = resolveHome(deps);
      assertSafeLegionDir(safeId, home);
      const legion = loadLegion(safeId, home);
      if (!legion) {
        throw new Error(`Legion not found: ${safeId}`);
      }
      const members = loadMembers(safeId, home).map((m) => ({
        name: m.name,
        role: m.role,
        status: m.status,
        executor: m.executor,
        model: m.model,
        effort: m.effort,
        workspace_mode: m.workspaceMode,
        last_task_id: m.lastTaskId,
        updated_at: m.updatedAt,
      }));
      const plan = loadPlan(safeId, home);
      const recentBoard = readBoardMessages(safeId, { limit: 20 }, home).map((msg) => ({
        seq: msg.seq,
        author: msg.author,
        channel: msg.channel,
        kind: msg.kind,
        tags: msg.tags,
        mentions: msg.mentions,
        timestamp: msg.timestamp,
        text: truncateBoardSnippet(msg.text),
      }));

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                legion: {
                  legion_id: legion.legionId,
                  title: legion.title,
                  goal: legion.goal,
                  cwd: legion.cwd,
                  status: legion.status,
                  ...(legion.outcome ? { outcome: legion.outcome } : {}),
                  created_at: legion.createdAt,
                  updated_at: legion.updatedAt,
                  channels: legion.channels.map((c) => c.name),
                },
                members,
                plan: plan ?? null,
                recent_board: recentBoard,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );
}
