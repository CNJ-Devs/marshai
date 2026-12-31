import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  ErrorCode,
  McpError,
  type CallToolResult,
  type ServerNotification,
  type ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createCommanderSession } from "./commanders.js";
import {
  discoverModelsForProfiles,
  getAdapter,
  type ListModelsFn,
  type QuotaProbeFn,
} from "./adapters/index.js";
import {
  EffortLevelSchema,
  getConfigPath,
  getMarshaiHome,
  loadConfig,
  resolveActiveStrategy,
} from "./config.js";
import { assertDelegationAllowed, TaskRunner } from "./runner.js";
import {
  inspectServerRuntime,
  MARSHAI_VERSION,
  type ServerRuntimeInfo,
} from "./runtime.js";
import { loadTask, readLogTail } from "./store.js";
import { resolveStrategyInfo } from "./strategy.js";
import type { TaskRecord } from "./types.js";
import {
  CANCEL_ANNOTATIONS,
  confirmHighRiskAction,
  createDefaultHostRegistry,
  emitServerLog,
  genericFallbackHostAdapter,
  HostEventDispatcher,
  type HostAdapterRegistry,
  type HostSignals,
  MARSHAI_HOST_ENV,
  MarshaiMcpTaskStore,
  McpTaskCapacityError,
  normalizeHostId,
  READ_ONLY_ANNOTATIONS,
  registerUniversalPromptsAndResources,
  REVIEW_ANNOTATIONS,
  toolProgressCallback,
  WORKSPACE_MUTATING_ANNOTATIONS,
  WorkspaceRootsTracker,
} from "./hosts/index.js";
import { getMarshaiMcpIcons } from "./ui/icons.js";
import { DASHBOARD_RESOURCE_URI, registerDashboardMcpApp } from "./ui/mcp-app.js";
import { MarshaiDashboardService } from "./ui/service.js";
import { LegionEngine } from "./legion/engine.js";
import { registerLegionTools } from "./legion/tools.js";
import {
  formatRecovery,
  formatWorktreeVisibility,
  isCleanStructuredCompletion,
  resolveVisibleRawLastMessage,
} from "./wait.js";

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export interface MarshaiServerOptions {
  marshaiHome?: string;
  configPath?: string;
  runner?: TaskRunner;
  runtimeInfoFn?: () => ServerRuntimeInfo;
  listModelsFn?: ListModelsFn;
  probeQuotaFn?: QuotaProbeFn;
  dashboardOnly?: boolean;
  hostRegistry?: HostAdapterRegistry;
  env?: NodeJS.ProcessEnv;
}

function jsonTextResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function resolveRunningHint(options?: {
  isActive?: boolean;
  processAlive?: boolean | null;
  waitHint?: string;
}): string {
  if (options?.processAlive === false) {
    return "Task process appears to have exited without updating status yet; re-check marshai_status shortly or call marshai_cancel to reconcile.";
  }
  if (options?.isActive === false && options?.processAlive === null) {
    return "Task is marked running on disk without a recorded process PID and is not active in this server process; inspect its log or pass an explicit timeout_ms if waiting.";
  }
  const baseHint =
    options?.waitHint ??
    "Task is still running in the background. For zero-polling wakeup in hosts with background shell tasks, run 'marshai wait <task_id>' in the background; otherwise call marshai_status with task_id and wait_ms (e.g. 120000).";
  if (options?.isActive === false && options?.processAlive === true) {
    return `Task is running in another local process. ${baseHint}`;
  }
  return baseHint;
}

function formatTaskSummary(
  record: TaskRecord,
  options?: {
    includeRaw?: boolean;
    isActive?: boolean;
    processAlive?: boolean | null;
    waitHint?: string;
  }
) {
  const visibleRaw = resolveVisibleRawLastMessage(record, options?.includeRaw);
  return {
    task_id: record.taskId,
    kind: record.kind,
    status: record.status,
    executor: record.executor,
    adapter: record.adapter,
    model: record.model,
    effort: record.effort,
    cwd: record.cwd,
    session_id: record.sessionId,
    ...formatRecovery(record),
    parent_task_id: record.parentTaskId,
    worktree: record.worktree,
    ...formatWorktreeVisibility(record),
    ...(record.gitSnapshot ? { git_snapshot: record.gitSnapshot } : {}),
    duration_ms: record.durationMs,
    exit_code: record.exitCode,
    tokens_used: record.tokensUsed,
    result: record.result,
    ...(visibleRaw !== undefined ? { raw_last_message: visibleRaw } : {}),
    error: record.error,
    log_path: record.logPath,
    ...(record.status === "running"
      ? {
          hint: resolveRunningHint(options),
        }
      : {}),
  };
}

export function createMarshaiServer(options: MarshaiServerOptions = {}): McpServer {
  const resolvedConfigPath =
    options.configPath ??
    (options.marshaiHome ? path.join(options.marshaiHome, "config.json") : undefined);
  const marshaiHome = options.marshaiHome ?? getMarshaiHome();
  const runner =
    options.runner ??
    new TaskRunner({
      marshaiHome,
      configPath: resolvedConfigPath,
    });

  const getRuntimeInfo = options.runtimeInfoFn ?? (() => inspectServerRuntime());

  const serverEnv = options.env ?? process.env;
  const hostRegistry = options.hostRegistry ?? createDefaultHostRegistry();

  const readConfigFeatures = () => {
    try {
      const cfgPath = resolvedConfigPath ?? getConfigPath();
      return loadConfig(cfgPath, marshaiHome).hostFeatures;
    } catch {
      return undefined;
    }
  };

  const resolveEffectiveSandbox = (
    executorName: string | undefined,
    sandboxOverride: "read-only" | "workspace-write" | "danger-full-access" | undefined
  ): "read-only" | "workspace-write" | "danger-full-access" | undefined => {
    if (sandboxOverride) {
      return sandboxOverride;
    }
    try {
      const cfgPath = resolvedConfigPath ?? getConfigPath();
      const cfg = loadConfig(cfgPath, marshaiHome);
      const profile = cfg.executors[executorName || cfg.defaultExecutor];
      return profile?.sandbox;
    } catch {
      return undefined;
    }
  };

  const resolveResumeEffectiveSandbox = (
    taskId: string | undefined,
    executorName: string | undefined
  ): "read-only" | "workspace-write" | "danger-full-access" | undefined => {
    try {
      const cfgPath = resolvedConfigPath ?? getConfigPath();
      const cfg = loadConfig(cfgPath, marshaiHome);
      const parentTask = taskId ? loadTask(taskId, marshaiHome) : null;
      const targetExecutor =
        (executorName || parentTask?.executor) || cfg.defaultExecutor;
      const profile = cfg.executors[targetExecutor];
      if (executorName && executorName !== parentTask?.executor) {
        return profile?.sandbox ?? parentTask?.sandbox;
      }
      return parentTask?.sandbox ?? profile?.sandbox;
    } catch {
      return undefined;
    }
  };

  const startupSignals: HostSignals = {
    explicitHost: serverEnv[MARSHAI_HOST_ENV],
    env: serverEnv,
    features: readConfigFeatures(),
  };
  const startupAdapter = hostRegistry.resolve(startupSignals);
  const mcpTasksEnabled = !options.dashboardOnly && startupSignals.features?.mcpTasks !== false;
  const mcpTaskStore = mcpTasksEnabled ? new MarshaiMcpTaskStore() : undefined;
  const serverAdvertisedClaudeChannel =
    !options.dashboardOnly &&
    startupSignals.features?.claudeChannels !== false &&
    startupAdapter.id === "claude";

  const server = new McpServer(
    {
      name: "marshai",
      title: "MarshAI",
      version: MARSHAI_VERSION,
      description:
        "Command swappable CLI coding agents (Codex, Claude Code, Antigravity, OpenCode, Cursor) with isolated worktrees, persistent Legions, and a live visual dashboard.",
      websiteUrl: "https://github.com/CNJ-Devs/marshai",
      icons: getMarshaiMcpIcons(),
    },
    {
      capabilities: {
        logging: {},
        ...(mcpTasksEnabled
          ? {
              tasks: {
                list: {},
                cancel: {},
                requests: {
                  tools: {
                    call: {},
                  },
                },
              },
            }
          : {}),
        ...(serverAdvertisedClaudeChannel
          ? {
              experimental: {
                "claude/channel": {},
              },
            }
          : {}),
      },
      ...(mcpTaskStore ? { taskStore: mcpTaskStore } : {}),
      instructions: startupAdapter.getServerInstructions(startupSignals),
    }
  );

  const getHostSignals = (): HostSignals => {
    const clientVersion = server.server.getClientVersion();
    const clientCaps = server.server.getClientCapabilities();
    return {
      explicitHost: serverEnv[MARSHAI_HOST_ENV],
      env: serverEnv,
      clientInfo: clientVersion
        ? { name: clientVersion.name, version: clientVersion.version }
        : undefined,
      capabilities: clientCaps
        ? (clientCaps as unknown as Record<string, unknown>)
        : undefined,
      features: readConfigFeatures(),
    };
  };

  const getCommander = createCommanderSession(() => {
    const signals = getHostSignals();
    return { host: hostRegistry.resolve(signals).id, clientName: signals.clientInfo?.name };
  });

  const formatOutcomePayload = (record: TaskRecord) => {
    const runtime = getRuntimeInfo();
    const summary = formatTaskSummary(record);
    const runningExtras =
      record.status === "running"
        ? (() => {
            const signals = getHostSignals();
            const hostAdapter = hostRegistry.resolve(signals);
            const openBoard = hostAdapter.getOpenBoardHint(
              { taskId: record.taskId, cwd: record.cwd },
              signals
            );
            return {
              hint: hostAdapter.getWaitHint("task", signals),
              ...(openBoard ? { open_board: openBoard } : {}),
            };
          })()
        : {};
    return {
      ...summary,
      ...runningExtras,
      ...(runtime.stale && runtime.warning ? { server_warning: runtime.warning } : {}),
    };
  };

  const legionEngine = new LegionEngine({
    getCommander,
    marshaiHome,
    configPath: resolvedConfigPath,
    runner,
    listModelsFn: options.listModelsFn,
  });

  const dashboardService = new MarshaiDashboardService({
    getCommander,
    marshaiHome,
    configPath: resolvedConfigPath,
    runner,
    legionEngine,
    allowMutations: true,
    mode: "mcp",
    runtimeInfoFn: getRuntimeInfo,
    probeQuotaFn: options.probeQuotaFn,
    editorSchemeFn: () => {
      const signals = getHostSignals();
      return hostRegistry.resolve(signals).getEditorScheme(signals);
    },
  });

  const prevOnClose = server.server.onclose;
  const unsubQuotaCache = runner.addTerminalListener(() => {
    dashboardService.invalidateQuotaCache();
  });
  let unsubscribe: (() => void) | undefined;
  if (!options.dashboardOnly) {
    const eventDispatcher = new HostEventDispatcher({
      server,
      hostRegistry,
      getHostSignals,
      serverAdvertisedClaudeChannel,
      env: serverEnv,
    });
    const unsubTaskEvents = runner.addTerminalListener((record) => {
      void eventDispatcher.dispatchTaskTerminal(record).catch(() => undefined);
    });
    const unsubBoardEvents = legionEngine.addBoardEventListener(({ legion, message }) => {
      void eventDispatcher.dispatchBoardEvent(legion, message).catch(() => undefined);
    });
    unsubscribe = () => {
      unsubTaskEvents();
      unsubBoardEvents();
    };
  }
  server.server.onclose = () => {
    legionEngine.dispose();
    unsubQuotaCache();
    unsubscribe?.();
    mcpTaskStore?.cleanup();
    prevOnClose?.();
  };

  if (!options.dashboardOnly) {
  const rootsTracker = new WorkspaceRootsTracker(server, getHostSignals);
  server.registerTool(
    "marshai_list",
    {
      title: "List Executors",
      description:
        "List configured MarshAI execution profiles (with roles, tags, model, effort), current routing policy, active strategy & workspace paths, default executor, optional auth-aware CLI health checks, and optional dynamic CLI model discovery.",
      inputSchema: {
        check_health: z
          .boolean()
          .optional()
          .describe("Run auth-aware CLI health checks (ready / needs_auth / unavailable) for configured profiles."),
        include_models: z
          .boolean()
          .optional()
          .describe(
            "Query live CLI model catalogs via Exogent (deduplicated per adapter/profile into discovered_models; omitted by default to avoid subprocess latency)."
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ check_health, include_models }) => {
      try {
        const configPath = resolvedConfigPath ?? getConfigPath();
        const cfg = loadConfig(configPath, marshaiHome);
        const strategy = resolveStrategyInfo(
          resolveActiveStrategy(cfg),
          marshaiHome
        );
        const [entries, modelDiscovery] = await Promise.all([
          Promise.all(
            Object.entries(cfg.executors).map(async ([name, profile]) => {
              const adapter = getAdapter(profile.adapter);
              const health = check_health
                ? await adapter.healthcheck(profile)
                : undefined;
              return {
                name,
                is_default: name === cfg.defaultExecutor,
                adapter: profile.adapter,
                adapter_supported: adapter.supported,
                ...(profile.trustProfile && { trust_profile: profile.trustProfile }),
                enabled: profile.enabled,
                command: profile.command,
                sandbox: profile.sandbox,
                model: profile.model,
                effort: profile.effort,
                role: profile.role,
                tags: profile.tags,
                description: profile.description,
                ...(health ? { health } : {}),
              };
            })
          ),
          include_models
            ? discoverModelsForProfiles(cfg.executors, {
                listModelsFn: options.listModelsFn,
              })
            : Promise.resolve(undefined),
        ]);
        const executorsPayload = modelDiscovery
          ? entries.map((entry) => ({
              ...entry,
              ...(modelDiscovery.byExecutor[entry.name]
                ? { models_key: modelDiscovery.byExecutor[entry.name] }
                : {}),
            }))
          : entries;
        const session = runner.getSessionContext();
        const serverRuntime = getRuntimeInfo();
        const hostDescriptor = hostRegistry.describe(getHostSignals());
        const detectedRoots = await rootsTracker.getRootsAsync();
        return jsonTextResult({
          config_path: configPath,
          default_executor: cfg.defaultExecutor,
          default_wait_ms: cfg.defaultWaitMs,
          default_timeout_ms: cfg.defaultTimeoutMs,
          server: serverRuntime,
          host: hostDescriptor,
          detected_roots: detectedRoots,
          session: {
            role: session.role,
            depth: session.depth,
            max_depth: session.maxDepth,
            task_id: session.taskId,
          },
          policy: cfg.policy ?? null,
          strategy,
          executors: executorsPayload,
          ...(modelDiscovery
            ? { discovered_models: modelDiscovery.discovered }
            : {}),
        });
      } catch (err) {
        return jsonTextResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  const effortOverride = EffortLevelSchema.optional().describe(
    `Reasoning effort override (${EffortLevelSchema.options.join(", ")}). ` +
    "Codex rejects max. Claude Code and Antigravity reject ultra and persistent (Antigravity elides --effort when the model ID embeds a matching tier suffix and rejects mismatches). " +
    "OpenCode v2 encodes effort into --model provider/model#variant (requiring a model) while v1 forwards --variant; Cursor ignores effort; custom templates can use {{effort}}."
  );
  const marshaiRunInputSchema = {
    cwd: z.string().min(1).describe("Absolute path to the target repository or directory."),
    prompt: z.string().min(1).describe("Deterministic task specification for the executor."),
    executor: z
      .string()
      .optional()
      .describe("Profile name from config (defaults to config.defaultExecutor)."),
    model: z.string().optional().describe("Override model for this run."),
    effort: effortOverride,
    sandbox: z
      .enum(["read-only", "workspace-write", "danger-full-access"])
      .optional()
      .describe("Override sandbox mode for this run."),
    worktree: z
      .boolean()
      .optional()
      .describe("Run in a detached Git worktree created by MarshAI."),
    base_ref: z.string().min(1).optional().describe("Starting Git ref for worktree runs (defaults to HEAD)."),
    ephemeral: z
      .boolean()
      .optional()
      .describe("Run without persisting executor session history."),
    skip_git_repo_check: z
      .boolean()
      .optional()
      .describe("Allow execution outside a Git repository."),
    use_output_schema: z
      .boolean()
      .optional()
      .describe("Enforce MarshAI structured JSON task-result output schema."),
    wait_ms: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Max milliseconds to wait synchronously before returning running status."),
    timeout_ms: z
      .number()
      .int()
      .refine((v) => v === 0 || v >= 1000, {
        message: "timeout_ms must be 0 (no timeout) or >= 1000",
      })
      .optional()
      .describe("Hard execution timeout in milliseconds (0 disables timeout; defaults to config.defaultTimeoutMs)."),
  };

  type MarshaiRunArgs = {
    cwd: string;
    prompt: string;
    executor?: string;
    model?: string;
    effort?: z.infer<typeof EffortLevelSchema>;
    sandbox?: "read-only" | "workspace-write" | "danger-full-access";
    worktree?: boolean;
    base_ref?: string;
    ephemeral?: boolean;
    skip_git_repo_check?: boolean;
    use_output_schema?: boolean;
    wait_ms?: number;
    timeout_ms?: number;
  };

  const guardMarshaiRunPreconditions = async (
    args: MarshaiRunArgs,
    signal?: AbortSignal
  ): Promise<CallToolResult | null> => {
    const sessionCtx = runner.getSessionContext();
    if (sessionCtx.depth >= sessionCtx.maxDepth) {
      assertDelegationAllowed({
        MARSHAI_ROLE: sessionCtx.role,
        MARSHAI_DEPTH: String(sessionCtx.depth),
        MARSHAI_MAX_DEPTH: String(sessionCtx.maxDepth),
        ...(sessionCtx.taskId ? { MARSHAI_TASK_ID: sessionCtx.taskId } : {}),
      });
    }
    if (resolveEffectiveSandbox(args.executor, args.sandbox) === "danger-full-access") {
      const check = await confirmHighRiskAction(server, getHostSignals(), {
        action: "marshai_run(sandbox=danger-full-access)",
        message: `Allow running "${args.executor || "default"}" in ${args.cwd} with sandbox="danger-full-access"?`,
        detail: "danger-full-access disables workspace sandbox containment for the executor CLI.",
        signal,
      });
      if (!check.allowed) {
        return jsonTextResult({ error: check.reason ?? "Action declined." }, true);
      }
    }
    return null;
  };

  const executeMarshaiRunSync = async (
    args: MarshaiRunArgs,
    extra?: ToolExtra
  ): Promise<CallToolResult> => {
    try {
      const blocked = await guardMarshaiRunPreconditions(args, extra?.signal);
      if (blocked) return blocked;
      const record = await runner.run({
        commander: getCommander(),
        cwd: args.cwd,
        prompt: args.prompt,
        executor: args.executor,
        model: args.model,
        effort: args.effort,
        sandbox: args.sandbox,
        worktree: args.worktree,
        baseRef: args.base_ref,
        ephemeral: args.ephemeral,
        skipGitRepoCheck: args.skip_git_repo_check,
        useOutputSchema: args.use_output_schema,
        waitMs: args.wait_ms,
        timeoutMs: args.timeout_ms,
        onProgress: toolProgressCallback(extra),
      });
      emitServerLog(
        server,
        record.status === "failed" || record.status === "timed_out" ? "warning" : "info",
        "marshai.runner",
        {
          event: "marshai_run",
          task_id: record.taskId,
          executor: record.executor,
          status: record.status,
          duration_ms: record.durationMs,
        }
      );
      return jsonTextResult(
        formatOutcomePayload(record),
        record.status === "failed" || record.status === "timed_out"
      );
    } catch (err) {
      if (err instanceof McpError && err.code === ErrorCode.UrlElicitationRequired) {
        throw err;
      }
      return jsonTextResult(
        { error: err instanceof Error ? err.message : String(err) },
        true
      );
    }
  };

  if (mcpTaskStore) {
    const emitTaskStatusNotification = async (taskId: string, sessionId?: string) => {
      if (!server.isConnected()) return;
      const latest = await mcpTaskStore.getTask(taskId, sessionId);
      if (!latest) return;
      void server.server
        .notification({
          method: "notifications/tasks/status",
          params: latest,
        })
        .catch(() => undefined);
    };

    const settleBackingRecord = async (
      mcpTaskId: string,
      finalRecord: TaskRecord,
      sessionId?: string
    ): Promise<boolean> => {
      const isErr = finalRecord.status === "failed" || finalRecord.status === "timed_out";
      const payload = jsonTextResult(formatOutcomePayload(finalRecord), isErr);
      if (finalRecord.status === "cancelled") {
        return mcpTaskStore.cancelIfNonTerminal(
          mcpTaskId,
          `MarshAI task ${finalRecord.taskId} cancelled.`,
          payload,
          sessionId
        );
      }
      return mcpTaskStore.completeIfNonTerminal(
        mcpTaskId,
        isErr ? "failed" : "completed",
        payload,
        sessionId
      );
    };

    server.experimental.tasks.registerToolTask(
      "marshai_run",
      {
        title: "Dispatch Task to Executor",
        description:
          "Dispatch a deterministic coding or analysis task specification to the active or chosen executor CLI (e.g. codex). Waits up to wait_ms, then returns status='running' with task_id for background polling; also supports standard MCP Tasks execution.",
        inputSchema: marshaiRunInputSchema,
        annotations: WORKSPACE_MUTATING_ANNOTATIONS,
        execution: { taskSupport: "optional" },
      },
      {
        createTask: async (args, extra) => {
          const mcpTask = await extra.taskStore.createTask({
            ttl: extra.taskRequestedTtl ?? 3_600_000,
            pollInterval: 250,
          }).catch(error => {
            // The SDK masks creation errors when validating the task response.
            if (error instanceof McpTaskCapacityError) {
              emitServerLog(server, "warning", "marshai.runner", { event: "mcp_task_capacity", message: error.message });
            }
            throw error;
          });
          // Non-augmented callers preserve 100% identical synchronous/background behavior with 0ms polling overhead.
          if (!mcpTaskStore.isTaskAugmented(mcpTask.taskId)) {
            let result: CallToolResult;
            try {
              result = await executeMarshaiRunSync(args, extra);
            } catch (err) {
              mcpTaskStore.deleteTask(mcpTask.taskId);
              throw err;
            }
            const finalStatus = result.isError ? "failed" : "completed";
            await mcpTaskStore.completeIfNonTerminal(
              mcpTask.taskId,
              finalStatus,
              result,
              extra.sessionId
            );
            const updated = await mcpTaskStore.getTask(mcpTask.taskId, extra.sessionId);
            return { task: updated ?? { ...mcpTask, status: finalStatus } };
          }

          // Standard MCP Tasks-augmented call: start immediately, link tasks/cancel -> runner.cancel, and settle asynchronously.
          let spawnedRecord: TaskRecord | null = null;
          try {
            const blocked = await guardMarshaiRunPreconditions(args, extra.signal);
            if (blocked) {
              await mcpTaskStore.completeIfNonTerminal(
                mcpTask.taskId,
                "failed",
                blocked,
                extra.sessionId
              );
              const updated = await mcpTaskStore.getTask(mcpTask.taskId, extra.sessionId);
              return { task: updated ?? { ...mcpTask, status: "failed" } };
            }

            // Re-check task state after async preconditions (e.g. form elicitation) before spawning!
            const beforeSpawn = await mcpTaskStore.getTask(mcpTask.taskId, extra.sessionId);
            if (!beforeSpawn || beforeSpawn.status === "cancelled") {
              return { task: beforeSpawn ?? { ...mcpTask, status: "cancelled" } };
            }

            const record = await runner.run({
              commander: getCommander(),
              cwd: args.cwd,
              prompt: args.prompt,
              executor: args.executor,
              model: args.model,
              effort: args.effort,
              sandbox: args.sandbox,
              worktree: args.worktree,
              baseRef: args.base_ref,
              ephemeral: args.ephemeral,
              skipGitRepoCheck: args.skip_git_repo_check,
              useOutputSchema: args.use_output_schema,
              waitMs: 0,
              timeoutMs: args.timeout_ms,
              onProgress: toolProgressCallback(extra),
            });
            spawnedRecord = record;

            emitServerLog(
              server,
              record.status === "failed" || record.status === "timed_out" ? "warning" : "info",
              "marshai.runner",
              {
                event: "marshai_run",
                task_id: record.taskId,
                executor: record.executor,
                status: record.status,
                duration_ms: record.durationMs,
              }
            );

            // Guard against cancellation or TTL eviction while runner.run() was initializing so child is never orphaned.
            const afterSpawn = await mcpTaskStore.getTask(mcpTask.taskId, extra.sessionId);
            if (!afterSpawn || afterSpawn.status === "cancelled") {
              if (record.status === "running") {
                await runner.cancel(record.taskId).catch(() => undefined);
              }
              return { task: afterSpawn ?? { ...mcpTask, status: "cancelled" } };
            }

            if (record.status !== "running") {
              await settleBackingRecord(mcpTask.taskId, record, extra.sessionId);
              const updated = await mcpTaskStore.getTask(mcpTask.taskId, extra.sessionId);
              const fallbackStatus =
                record.status === "cancelled"
                  ? "cancelled"
                  : record.status === "failed" || record.status === "timed_out"
                    ? "failed"
                    : "completed";
              return { task: updated ?? { ...mcpTask, status: fallbackStatus } };
            }

            mcpTaskStore.registerCancelHandler(mcpTask.taskId, async () => {
              await runner.cancel(record.taskId);
            });
            await mcpTaskStore.updateTaskStatus(
              mcpTask.taskId,
              "working",
              `Running MarshAI task ${record.taskId} (${record.executor})`,
              extra.sessionId
            );

            void (async () => {
              try {
                const finalRecord = (await runner.awaitCompletion(record.taskId)) ?? record;
                const settled = await settleBackingRecord(
                  mcpTask.taskId,
                  finalRecord,
                  extra.sessionId
                );
                if (settled) {
                  await emitTaskStatusNotification(mcpTask.taskId, extra.sessionId);
                }
              } catch (err) {
                const errPayload = jsonTextResult(
                  { error: err instanceof Error ? err.message : String(err) },
                  true
                );
                const settled = await mcpTaskStore
                  .completeIfNonTerminal(mcpTask.taskId, "failed", errPayload, extra.sessionId)
                  .catch(() => false);
                if (settled) {
                  await emitTaskStatusNotification(mcpTask.taskId, extra.sessionId);
                }
              }
            })();

            const current = await mcpTaskStore.getTask(mcpTask.taskId, extra.sessionId);
            return { task: current ?? mcpTask };
          } catch (err) {
            if (spawnedRecord && spawnedRecord.status === "running") {
              await runner.cancel(spawnedRecord.taskId).catch(() => undefined);
            }
            if (err instanceof McpError && err.code === ErrorCode.UrlElicitationRequired) {
              mcpTaskStore.deleteTask(mcpTask.taskId);
              throw err;
            }
            const errPayload = jsonTextResult(
              { error: err instanceof Error ? err.message : String(err) },
              true
            );
            await mcpTaskStore
              .completeIfNonTerminal(mcpTask.taskId, "failed", errPayload, extra.sessionId)
              .catch(() => undefined);
            const updated = await mcpTaskStore.getTask(mcpTask.taskId, extra.sessionId);
            return { task: updated ?? { ...mcpTask, status: "failed" } };
          }
        },
        getTask: async (_args, extra) => {
          const task = await mcpTaskStore.getTask(extra.taskId, extra.sessionId);
          if (!task) {
            throw new Error(`Task not found: ${extra.taskId}`);
          }
          return task;
        },
        getTaskResult: async (_args, extra) => {
          return (await extra.taskStore.getTaskResult(extra.taskId)) as CallToolResult;
        },
      }
    );
  } else {
    server.registerTool(
      "marshai_run",
      {
        title: "Dispatch Task to Executor",
        description:
          "Dispatch a deterministic coding or analysis task specification to the active or chosen executor CLI (e.g. codex). Waits up to wait_ms, then returns status='running' with task_id for background polling.",
        inputSchema: marshaiRunInputSchema,
        annotations: WORKSPACE_MUTATING_ANNOTATIONS,
      },
      async (args, extra) => executeMarshaiRunSync(args, extra)
    );
  }

  server.registerTool(
    "marshai_resume",
    {
      title: "Resume Executor Session",
      description:
        "Continue or send follow-up fix instructions to an existing executor session by MarshAI task_id or executor session_id.",
      inputSchema: {
        prompt: z.string().min(1).describe("Follow-up instruction or review feedback."),
        task_id: z
          .string()
          .optional()
          .describe("Previous MarshAI task_id (automatically resolves session_id, executor, and cwd)."),
        session_id: z
          .string()
          .optional()
          .describe("Explicit executor session_id when not providing task_id."),
        cwd: z
          .string()
          .optional()
          .describe("Working directory override (required if only session_id is passed)."),
        executor: z
          .string()
          .optional()
          .describe(
            "Compatible executor profile override (must match the parent task's adapter, command, and session-isolation env such as CODEX_HOME)."
          ),
        model: z.string().optional().describe("Model override."),
        effort: effortOverride,
        worktree: z.boolean().optional().describe("Resume in the parent task's recorded Git worktree. Worktree tasks reuse it automatically."),
        skip_git_repo_check: z.boolean().optional(),
        use_output_schema: z.boolean().optional(),
        wait_ms: z.number().int().min(0).optional(),
        timeout_ms: z
          .number()
          .int()
          .refine((v) => v === 0 || v >= 1000, {
            message: "timeout_ms must be 0 (no timeout) or >= 1000",
          })
          .optional()
          .describe("Hard execution timeout in milliseconds (0 disables timeout)."),
      },
      annotations: WORKSPACE_MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      try {
        const sessionCtx = runner.getSessionContext();
        if (sessionCtx.depth >= sessionCtx.maxDepth) {
          assertDelegationAllowed({
            MARSHAI_ROLE: sessionCtx.role,
            MARSHAI_DEPTH: String(sessionCtx.depth),
            MARSHAI_MAX_DEPTH: String(sessionCtx.maxDepth),
            ...(sessionCtx.taskId ? { MARSHAI_TASK_ID: sessionCtx.taskId } : {}),
          });
        }
        if (
          resolveResumeEffectiveSandbox(args.task_id, args.executor) ===
          "danger-full-access"
        ) {
          const targetDesc = args.task_id
            ? `task "${args.task_id}"`
            : `session "${args.session_id ?? "unknown"}"`;
          const check = await confirmHighRiskAction(server, getHostSignals(), {
            action: "marshai_resume(sandbox=danger-full-access)",
            message: `Allow resuming ${targetDesc} with "${args.executor || "inherited executor"}" under sandbox="danger-full-access"?`,
            detail:
              "danger-full-access disables workspace sandbox containment for the resumed executor CLI.",
            signal: extra?.signal,
          });
          if (!check.allowed) {
            return jsonTextResult({ error: check.reason ?? "Action declined." }, true);
          }
        }
        const record = await runner.resume({
          commander: getCommander(),
          prompt: args.prompt,
          taskId: args.task_id,
          sessionId: args.session_id,
          cwd: args.cwd,
          executor: args.executor,
          model: args.model,
          effort: args.effort,
          worktree: args.worktree,
          skipGitRepoCheck: args.skip_git_repo_check,
          useOutputSchema: args.use_output_schema,
          waitMs: args.wait_ms,
          timeoutMs: args.timeout_ms,
          onProgress: toolProgressCallback(extra),
        });
        emitServerLog(
          server,
          record.status === "failed" || record.status === "timed_out" ? "warning" : "info",
          "marshai.runner",
          {
            event: "marshai_resume",
            task_id: record.taskId,
            parent_task_id: record.parentTaskId,
            executor: record.executor,
            status: record.status,
            duration_ms: record.durationMs,
          }
        );
        return jsonTextResult(
          formatOutcomePayload(record),
          record.status === "failed" || record.status === "timed_out"
        );
      } catch (err) {
        return jsonTextResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  server.registerTool(
    "marshai_review",
    {
      title: "Run Executor Code Review",
      description:
        "Run an independent non-interactive code review via the configured executor against uncommitted changes, a base branch, or a specific commit.",
      inputSchema: {
        cwd: z.string().min(1).describe("Absolute path to the target Git repository."),
        executor: z.string().optional().describe("Executor profile override."),
        base: z.string().optional().describe("Base branch to diff against."),
        commit: z.string().optional().describe("Specific commit SHA to review."),
        uncommitted: z
          .boolean()
          .optional()
          .describe("Review staged, unstaged, and untracked changes (default when no base/commit given)."),
        title: z.string().optional().describe("Optional title for the review summary."),
        instructions: z
          .string()
          .optional()
          .describe("Optional custom review focus instructions."),
        model: z.string().optional().describe("Model override."),
        effort: effortOverride,
        skip_git_repo_check: z.boolean().optional(),
        use_output_schema: z.boolean().optional(),
        wait_ms: z.number().int().min(0).optional(),
        timeout_ms: z
          .number()
          .int()
          .refine((v) => v === 0 || v >= 1000, {
            message: "timeout_ms must be 0 (no timeout) or >= 1000",
          })
          .optional()
          .describe("Hard execution timeout in milliseconds (0 disables timeout)."),
      },
      annotations: REVIEW_ANNOTATIONS,
    },
    async (args, extra) => {
      try {
        const record = await runner.review({
          commander: getCommander(),
          cwd: args.cwd,
          executor: args.executor,
          base: args.base,
          commit: args.commit,
          uncommitted: args.uncommitted,
          title: args.title,
          instructions: args.instructions,
          model: args.model,
          effort: args.effort,
          skipGitRepoCheck: args.skip_git_repo_check,
          useOutputSchema: args.use_output_schema,
          waitMs: args.wait_ms,
          timeoutMs: args.timeout_ms,
          onProgress: toolProgressCallback(extra),
        });
        emitServerLog(
          server,
          record.status === "failed" || record.status === "timed_out" ? "warning" : "info",
          "marshai.review",
          {
            event: "marshai_review",
            task_id: record.taskId,
            executor: record.executor,
            status: record.status,
            duration_ms: record.durationMs,
          }
        );
        return jsonTextResult(
          formatOutcomePayload(record),
          record.status === "failed" || record.status === "timed_out"
        );
      } catch (err) {
        return jsonTextResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  const resolveProcessAlive = (record: TaskRecord, active: boolean): boolean | null => {
    if (active) return true;
    if (record.status !== "running") return false;
    const liveness = runner.inspectTaskLiveness(record);
    if (liveness.status === "dead") return false;
    if (liveness.status === "unknown") return null;
    return true;
  };

  server.registerTool(
    "marshai_status",
    {
      title: "Inspect Task Status",
      description:
        "Check status, structured result, and log tail for a specific task_id (optionally waiting up to wait_ms milliseconds for completion), or list recent MarshAI tasks.",
      inputSchema: {
        task_id: z
          .string()
          .optional()
          .describe("Specific task_id to inspect. Omit to list recent tasks."),
        wait_ms: z
          .number()
          .int()
          .min(0)
          .max(3600000)
          .optional()
          .describe(
            "Wait up to wait_ms milliseconds for a running task_id to complete before returning (avoids tight polling loops; default 0)."
          ),
        tail_lines: z
          .number()
          .int()
          .min(0)
          .max(500)
          .optional()
          .describe(
            "Number of log lines to include when inspecting a task (omitted on clean structured completion unless explicitly specified)."
          ),
        include_raw: z
          .boolean()
          .optional()
          .describe(
            "Include raw_last_message even on clean structured completion (omitted by default to keep Commander context clean)."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of recent tasks to list when task_id is omitted."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ task_id, wait_ms, tail_lines, include_raw, limit }, extra) => {
      try {
        const signals = getHostSignals();
        const hostAdapter = hostRegistry.resolve(signals);
        const waitHint = hostAdapter.getWaitHint("task", signals);

        if (task_id) {
          let task: TaskRecord;
          let isActive: boolean;

          if (wait_ms && wait_ms > 0) {
            const waited = await runner.waitForTask(
              task_id,
              wait_ms,
              toolProgressCallback(extra)
            );
            task = waited.task;
            isActive = waited.isActive;
          } else {
            const status = runner.getStatus(task_id, 0, limit ?? 20);
            if (!("task" in status)) {
              throw new Error(`Unexpected status payload for task "${task_id}".`);
            }
            task = status.task;
            isActive = status.isActive;
          }

          const processAlive = resolveProcessAlive(task, isActive);
          const effectiveTailLines =
            tail_lines !== undefined
              ? tail_lines
              : isCleanStructuredCompletion(task)
                ? 0
                : 40;
          const logTail =
            effectiveTailLines > 0
              ? readLogTail(task.logPath, effectiveTailLines)
              : "";

          return jsonTextResult({
            ...formatTaskSummary(task, {
              includeRaw: include_raw,
              isActive,
              processAlive,
              waitHint,
            }),
            is_active: isActive,
            ...(task.status === "running" ? { process_alive: processAlive } : {}),
            ...(effectiveTailLines > 0 ? { log_tail: logTail } : {}),
          });
        }

        const status = runner.getStatus(undefined, 0, limit ?? 20);
        if ("task" in status) {
          throw new Error("Expected task list payload.");
        }
        return jsonTextResult({
          tasks: status.tasks.map((task) => {
            const active = runner.isActive(task.taskId, task);
            const processAlive = resolveProcessAlive(task, active);
            return formatTaskSummary(task, {
              includeRaw: include_raw,
              isActive: active,
              processAlive,
              waitHint,
            });
          }),
          ...(status.corrupt.length > 0
            ? { skipped_corrupt_tasks: status.corrupt }
            : {}),
        });
      } catch (err) {
        return jsonTextResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );

  server.registerTool(
    "marshai_cancel",
    {
      title: "Cancel Running Task",
      description: "Terminate a background MarshAI task by task_id.",
      inputSchema: {
        task_id: z.string().min(1).describe("The running task_id to cancel."),
      },
      annotations: CANCEL_ANNOTATIONS,
    },
    async ({ task_id }) => {
      try {
        const outcome = await runner.cancel(task_id);
        emitServerLog(server, "notice", "marshai.runner", {
          event: "marshai_cancel",
          task_id,
          signal_sent: outcome.signalSent,
          status: outcome.task.status,
        });
        const activeAfterCancel = runner.isActive(task_id);
        const processAliveAfterCancel = resolveProcessAlive(outcome.task, activeAfterCancel);
        return jsonTextResult({
          signal_sent: outcome.signalSent,
          message: outcome.message,
          task: formatTaskSummary(outcome.task, {
            isActive: activeAfterCancel,
            processAlive: processAliveAfterCancel,
          }),
        });
      } catch (err) {
        return jsonTextResult(
          { error: err instanceof Error ? err.message : String(err) },
          true
        );
      }
    }
  );
  registerLegionTools(server, legionEngine, {
    confirmHighRiskAction: (req) => confirmHighRiskAction(server, getHostSignals(), req),
    resolveEffectiveSandbox,
    getOpenBoardHint: (ctx) => {
      const signals = getHostSignals();
      return hostRegistry.resolve(signals).getOpenBoardHint(ctx, signals);
    },
    onLifecycleLog: (level, data) => emitServerLog(server, level, "marshai.legion", data),
  });
  registerUniversalPromptsAndResources(server, {
    marshaiHome,
    configPath: resolvedConfigPath,
    rootsTracker,
  });
  }

  // Ambient executor variables cannot identify the host that will consume the static tool list.
  const startupMetaAdapter = normalizeHostId(startupSignals.explicitHost)
    ? startupAdapter
    : genericFallbackHostAdapter;
  registerDashboardMcpApp(server, dashboardService, {
    dashboardToolMeta: startupMetaAdapter.getDashboardToolMeta(
      startupSignals,
      DASHBOARD_RESOURCE_URI
    ),
  });

  return server;
}
