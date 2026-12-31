import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { initialDashboardView } from "../../src/ui/initial-view";
import { createDashboardClient, type DashboardClient } from "./client";
import type { CommanderOrigin } from "./components/CommanderReturnCapsule";
import { commanderIdentity, commanderKey, CommandersView, useCommanders } from "./components/CommandersView";
import { DropdownSelect } from "./components/DropdownSelect";
import {
  AlertIcon,
  BarChartIcon,
  FolderIcon,
  GitBranchIcon,
  CrownIcon,
  LayersIcon,
  MarshLogo,
  MaximizeIcon,
  MinimizeIcon,
  MonitorIcon,
  MoonIcon,
  RefreshIcon,
  SearchIcon,
  SunIcon,
  UsersIcon,
} from "./components/Icons";
import { QuotaControl } from "./components/QuotaPanel";
import { StatsHealthView } from "./components/StatsHealthView";
import { LegionView } from "./components/LegionView";
import { TaskDetail } from "./components/TaskDetail";
import {
  initThemeController,
  nextThemePreference,
  setThemePreference,
  subscribeTheme,
  type ThemePreference,
} from "./theme";
import type {
  DashboardMainView,
  DashboardTaskItem,
  DashboardTasksResponse,
  DisplayMode,
  TaskStatus,
} from "./types";
import { useDashboardPolling } from "./useDashboardPolling";
import {
  formatBytes,
  formatDurationMs,
  formatRelativeAge,
  formatTokens,
  getTaskElapsedMs,
  livenessLabel,
  shortTaskId,
  statusLabel,
} from "./utils";

type MainView = DashboardMainView;
type GroupMode = "flat" | "cwd";
type TaskSource = "list" | "legion" | "direct";

interface ToastState {
  id: number;
  message: string;
  tone: "info" | "success" | "error";
}

const NARROW_BREAKPOINT = 780;

export const App: React.FC<{ client?: DashboardClient }> = ({ client: injectedClient }) => {
  const [client, setClient] = useState<DashboardClient | null>(null);
  const [selectedView, setView] = useState<MainView | null>(null);
  const [selectedCommanderKey, setSelectedCommanderKey] = useState<string | null>(null);
  const commanderLobbyScrollTop = useRef(0);
  const [fromCommander, setFromCommander] = useState<CommanderOrigin | null>(null);
  const view = selectedView ?? "legions";
  const [focusLegionRequest, setFocusLegionRequest] = useState<{
    legionId: string;
    nonce: number;
  } | null>(null);
  const [legionActiveCount, setLegionActiveCount] = useState<number | null>(null);
  const [legionWorkingCount, setLegionWorkingCount] = useState(0);
  const [statusFilter, setStatusFilter] = useState<TaskStatus | "all">("all");
  const [executorFilter, setExecutorFilter] = useState<string>("");
  const [cwdFilter, setCwdFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [groupMode, setGroupMode] = useState<GroupMode>("flat");

  const [snapshot, setSnapshot] = useState<DashboardTasksResponse | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listRefreshing, setListRefreshing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ id: string; source: TaskSource } | null>(null);
  const selectedTaskId = selection?.id;
  const fromLegion = selection?.source === "legion";
  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const [isNarrow, setIsNarrow] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < NARROW_BREAKPOINT : false
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [toast, setToast] = useState<ToastState | null>(null);
  const [themePref, setThemePref] = useState<ThemePreference>(() => initThemeController().preference);
  const [legionRefreshTick, setLegionRefreshTick] = useState(0);
  const [statsRefreshTick, setStatsRefreshTick] = useState(0);
  const [legionRefreshing, setLegionRefreshing] = useState(false);
  const [statsRefreshing, setStatsRefreshing] = useState(false);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("inline");
  const [canToggleFullscreen, setCanToggleFullscreen] = useState(false);
  const [, setCapsVersion] = useState(0);

  useEffect(() => {
    return subscribeTheme((pref) => setThemePref(pref));
  }, []);

  const focusNonceRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const filters = useMemo(() => ({
    status: statusFilter,
    executor: executorFilter || undefined,
    cwd: cwdFilter || undefined,
    query: searchQuery || undefined,
    limit: 80,
  }), [statusFilter, executorFilter, cwdFilter, searchQuery]);
  const listInFlightRef = useRef<typeof filters | null>(null);
  const appliedFiltersRef = useRef<typeof filters | null>(null);

  const showToast = useCallback((message: string, tone: ToastState["tone"] = "info") => {
    setToast({ id: Date.now(), message, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  const handleSelectTheme = useCallback(
    (pref: ThemePreference) => {
      const resolved = setThemePreference(pref);
      setThemePref(pref);
      const label =
        pref === "system" ? `System (${resolved})` : pref === "light" ? "Light" : "Dark";
      showToast(`Theme: ${label}`, "info");
    },
    [showToast]
  );

  // Viewport listener for responsive narrow (`aux_pane`) vs wide (`global`/browser) layout
  useEffect(() => {
    const onResize = () => setIsNarrow(window.innerWidth < NARROW_BREAKPOINT);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 1s client-side clock for live running durations (0 RPCs)
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Connect dashboard client (Sidecar, OpenAI Widget, MCP App iframe, or standalone HTTP)
  useEffect(() => {
    let active = true;
    let instance: DashboardClient | null = null;
    let unsubDisplayMode: (() => void) | null = null;
    let unsubCaps: (() => void) | null = null;
    void (injectedClient ? Promise.resolve(injectedClient) : createDashboardClient()).then((c) => {
      if (!active) {
        c.dispose();
        return;
      }
      instance = c;
      setDisplayMode(c.getDisplayMode());
      setCanToggleFullscreen(c.capabilities.canToggleFullscreen);
      unsubDisplayMode = c.onDisplayModeChange((mode, canFs) => {
        if (!active) return;
        setDisplayMode(mode);
        setCanToggleFullscreen(canFs);
      });
      unsubCaps = c.onCapabilitiesChange(() => {
        if (!active) return;
        setCapsVersion((n) => n + 1);
      });
      c.onBootstrap((payload) => {
        if (!active) return;
        setFromCommander(null);
        setSelectedCommanderKey(null);
        setView(payload.initial_view);
        if (payload.initial_legion_id) {
          focusNonceRef.current += 1;
          setFocusLegionRequest({
            legionId: payload.initial_legion_id,
            nonce: focusNonceRef.current,
          });
        } else {
          setFocusLegionRequest(null);
          if (payload.initial_view === "legions") {
            setLegionRefreshTick((v) => v + 1);
          }
        }
        if (payload.legions_summary) {
          setLegionActiveCount(payload.legions_summary.active);
          setLegionWorkingCount(payload.legions_summary.working_members);
        }
        if (payload.initial_cwd !== undefined) {
          setCwdFilter(payload.initial_cwd ?? "");
        }
        if (payload.initial_status !== undefined) {
          setStatusFilter(payload.initial_status ?? "all");
        }
        // Clear stale client-side task filters so focused tasks/snapshots are never hidden by prior filters.
        if (
          payload.initial_task_id ||
          payload.initial_cwd !== undefined ||
          payload.initial_status !== undefined
        ) {
          setExecutorFilter("");
          setSearchQuery("");
        }
        setSnapshot(payload.snapshot);
        setListLoading(false);
        if (payload.initial_task_id) {
          setSelection({ id: payload.initial_task_id, source: "direct" });
          setMobileShowDetail(true);
        } else {
          setSelection((prev) => prev?.source === "list" ? prev : null);
          if (payload.initial_view !== "tasks") setMobileShowDetail(false);
        }
        if (payload.initial_view === "stats") {
          setStatsRefreshTick((v) => v + 1);
        }
      });
      setClient(c);
    });
    return () => {
      active = false;
      unsubDisplayMode?.();
      unsubCaps?.();
      instance?.dispose();
    };
  }, [injectedClient]);

  const fetchTasks = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!client || listInFlightRef.current === filters) return;
      listInFlightRef.current = filters;
      if (!opts?.silent) setListRefreshing(true);
      try {
        const data = await client.listTasks(filters);
        if (listInFlightRef.current !== filters) return;
        appliedFiltersRef.current = filters;
        setSnapshot(data);
        setListError(null);
      } catch (err) {
        if (listInFlightRef.current === filters) {
          setListError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (listInFlightRef.current === filters) {
          listInFlightRef.current = null;
          setListLoading(false);
          setListRefreshing(false);
        }
      }
    },
    [client, filters]
  );

  // Refetch on filter changes (with tiny debounce for search input)
  useEffect(() => {
    if (!client) return;
    const delay = searchQuery ? 180 : 0;
    const t = window.setTimeout(() => {
      void fetchTasks({ silent: snapshot !== null });
    }, delay);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchTasks]);

  const hasRunning = (snapshot?.status_counts.running ?? 0) > 0;
  const taskPollMs = hasRunning ? 2500 : 15000;
  const inCommanderDetail = view === "commanders" && selectedCommanderKey !== null;
  useDashboardPolling(fetchTasks, !client ? null : view === "tasks" ? taskPollMs : null);

  const watchWorkers = view === "legions" && legionWorkingCount > 0;
  const [workerTasks, setWorkerTasks] = useState<DashboardTaskItem[] | null>(null);
  const workerRequestRef = useRef<Promise<DashboardTasksResponse> | null>(null);
  const refreshWorkers = useCallback(async () => {
    if (!client || workerRequestRef.current) return;
    const request = client.listTasks({ status: "running", limit: 80 });
    workerRequestRef.current = request;
    try {
      const data = await request;
      if (workerRequestRef.current === request) setWorkerTasks(data.tasks);
    } catch {
      // Keep the last live headlines until the next poll.
    } finally {
      if (workerRequestRef.current === request) workerRequestRef.current = null;
    }
  }, [client]);
  useEffect(() => {
    if (!watchWorkers) {
      workerRequestRef.current = null;
      setWorkerTasks(null);
    }
  }, [watchWorkers]);
  useDashboardPolling(refreshWorkers, watchWorkers ? 2500 : null);

  const tasks = snapshot?.tasks ?? [];
  // Reuse LegionView's first list response. A host bootstrap or tab click wins over late data.
  useEffect(() => {
    if (selectedView !== null || listLoading || legionActiveCount === null) return;
    setView(initialDashboardView({ activeLegions: legionActiveCount, taskCount: tasks.length }));
  }, [selectedView, listLoading, legionActiveCount, tasks.length]);

  const selectedIndex = tasks.findIndex((t) => t.task_id === selectedTaskId);
  const selectedTask = selectedIndex >= 0 ? tasks[selectedIndex]! : null;
  const hasActiveFilters = Boolean(
    statusFilter !== "all" || executorFilter || cwdFilter || searchQuery.trim()
  );

  // Explicit jumps can outlive the bounded list, even after a successful refresh.
  useEffect(() => {
    if (isNarrow || view !== "tasks" || selectedTask || (selection && selection.source !== "list")) return;
    setSelection(tasks[0] ? { id: tasks[0].task_id, source: "list" } : null);
  }, [isNarrow, view, tasks, selectedTask, selection]);

  const resetTaskFilters = useCallback(() => {
    setStatusFilter("all");
    setExecutorFilter("");
    setCwdFilter("");
    setSearchQuery("");
  }, []);

  const releaseTaskJump = () => {
    setFromCommander(null);
    if (selection && selection.source !== "list") setSelection(null);
  };

  const returnToLegion = useCallback(() => {
    setView("legions");
    setMobileShowDetail(false);
    setSelection(null);
  }, []);

  const returnToTaskList = useCallback(() => {
    setFromCommander(null);
    setMobileShowDetail(false);
  }, []);

  const selectTask = useCallback((taskId: string, source: TaskSource = "list", origin: CommanderOrigin | null = null) => {
    setFromCommander(origin);
    setSelection({ id: taskId, source });
    setMobileShowDetail(true);
  }, []);

  const handleLegionsMeta = useCallback((active: number, working: number) => {
    setLegionActiveCount(active);
    setLegionWorkingCount(working);
  }, []);

  const commanders = useCommanders(view === "commanders" ? client : null, selectedCommanderKey !== null);

  const originFor = useCallback((key?: string) => {
    const group = commanders.data?.groups.find(group => commanderKey(group) === key);
    return group ? commanderIdentity(group) : null;
  }, [commanders.data]);

  const clearCommanderJump = useCallback(() => {
    setFromCommander(null);
    setFocusLegionRequest(null);
  }, []);

  const openTab = (next: MainView) => {
    if (fromCommander) clearCommanderJump();
    setSelectedCommanderKey(null);
    if (next !== "tasks") setMobileShowDetail(false);
    if (fromLegion && next === "legions") return returnToLegion();
    if (fromLegion && next === "commanders") {
      setSelection(null);
    }
    setView(next);
  };

  const returnToCommander = fromCommander ? {
    commander: fromCommander,
    onReturn: () => {
      clearCommanderJump();
      setSelection(null);
      setMobileShowDetail(false);
      setSelectedCommanderKey(fromCommander.key);
      setView("commanders");
    },
  } : undefined;

  const handleJumpToLegion = useCallback((legionId: string, key: string) => {
    setFromCommander(originFor(key));
    setFocusLegionRequest({ legionId, nonce: ++focusNonceRef.current });
    returnToLegion();
  }, [originFor, returnToLegion]);

  const handleJumpToTask = useCallback((taskId: string, key?: string) => {
    setFocusLegionRequest(null);
    setView("tasks");
    selectTask(taskId, key ? "direct" : "legion", originFor(key));
    const knownMatch = appliedFiltersRef.current === filters && tasks.some((task) => task.task_id === taskId);
    if (hasActiveFilters && !knownMatch) {
      resetTaskFilters();
    } else {
      void fetchTasks({ silent: true });
    }
  }, [fetchTasks, filters, hasActiveFilters, originFor, resetTaskFilters, selectTask, tasks]);

  const handleRefresh = useCallback(() => {
    if (view === "commanders") {
      void commanders.refresh();
    } else if (view === "legions") {
      setLegionRefreshTick((n) => n + 1);
      if (watchWorkers) void refreshWorkers();
      else void fetchTasks({ silent: true });
    } else if (view === "stats") {
      setStatsRefreshTick((n) => n + 1);
      void fetchTasks({ silent: true });
    } else {
      void fetchTasks();
    }
  }, [commanders.refresh, fetchTasks, refreshWorkers, view, watchWorkers]);

  const handleToggleFullscreen = useCallback(async () => {
    if (!client || !canToggleFullscreen) return;
    const next = displayMode === "fullscreen" ? "inline" : "fullscreen";
    const resolved = await client.requestDisplayMode(next);
    if (!resolved || resolved !== next) {
      showToast("Host declined display mode change", "error");
    }
  }, [canToggleFullscreen, client, displayMode, showToast]);

  const isActiveViewRefreshing =
    view === "commanders" ? commanders.refreshing :
    view === "legions" ? legionRefreshing : view === "stats" ? statsRefreshing : listRefreshing;

  // Keyboard navigation (`j`/`k`/`r`/`Esc`)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.getAttribute("role") === "combobox" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "r" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleRefresh();
      } else if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && view === "tasks" && isNarrow && mobileShowDetail) {
        e.preventDefault();
        returnToTaskList();
      } else if (e.key === "j" && tasks.length > 0 && view === "tasks") {
        e.preventDefault();
        const nextIdx = selectedIndex < tasks.length - 1 ? selectedIndex + 1 : 0;
        selectTask(tasks[nextIdx]!.task_id);
      } else if (e.key === "k" && tasks.length > 0 && view === "tasks") {
        e.preventDefault();
        const prevIdx = selectedIndex > 0 ? selectedIndex - 1 : tasks.length - 1;
        selectTask(tasks[prevIdx]!.task_id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleRefresh, isNarrow, mobileShowDetail, returnToTaskList, selectedIndex, selectTask, tasks, view]);

  const groupedTasks = useMemo(() => {
    if (groupMode !== "cwd") return null;
    const map = new Map<string, { name: string; path: string; items: DashboardTaskItem[] }>();
    for (const t of tasks) {
      let bucket = map.get(t.cwd);
      if (!bucket) {
        bucket = { name: t.cwd_name, path: t.cwd, items: [] };
        map.set(t.cwd, bucket);
      }
      bucket.items.push(t);
    }
    return [...map.values()].sort((a, b) => {
      const aRun = a.items.some((i) => i.status === "running") ? 1 : 0;
      const bRun = b.items.some((i) => i.status === "running") ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      return b.items.length - a.items.length;
    });
  }, [groupMode, tasks]);

  const counts = snapshot?.status_counts ?? {
    all: 0,
    running: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    timed_out: 0,
  };

  const renderTaskCard = (task: DashboardTaskItem) => {
    const isSelected = task.task_id === selectedTaskId && (!isNarrow || mobileShowDetail);
    const elapsed = getTaskElapsedMs(task, nowMs);
    return (
      <button
        key={task.task_id}
        type="button"
        className={`task-card status-${task.status} ${isSelected ? "selected" : ""}`}
        onClick={() => selectTask(task.task_id)}
      >
        <div className="task-card-top">
          <div className="task-card-title-wrap">
            <span className={`status-dot ${task.status === "running" ? "pulse" : ""}`} />
            <span className="task-card-title">{task.title}</span>
          </div>
          <span className="task-elapsed mono">{formatDurationMs(elapsed)}</span>
        </div>

        <div className="task-card-badges">
          <span className="chip xs strong">{task.executor}</span>
          {task.model && <span className="chip xs subtle mono">{task.model}</span>}
          {task.effort && <span className="chip xs subtle">{task.effort}</span>}
          {task.worktree && (
            <span className={`chip xs ${task.worktree_path_verified ? "ok" : "warn"}`}>
              <GitBranchIcon size={10} /> wt
            </span>
          )}
          {task.blockers_count > 0 && (
            <span className="chip xs err">
              <AlertIcon size={10} /> {task.blockers_count}
            </span>
          )}
          {task.kind !== "run" && <span className="chip xs accent-soft">{task.kind}</span>}
          {task.resume_children_count > 0 && (
            <span className="chip xs subtle">+{task.resume_children_count}r</span>
          )}
        </div>

        {task.status === "running" ? (
          <div className="task-card-live">
            <span className={`liveness-dot liveness-${task.liveness}`} />
            <span className="live-text">
              {task.live_headline || `${livenessLabel(task.liveness)} — waiting for output…`}
            </span>
            <span className="live-age mono">{formatRelativeAge(task.last_activity_at, nowMs)}</span>
          </div>
        ) : task.error ? (
          <div className="task-card-snippet err">{task.error}</div>
        ) : task.result_summary ? (
          <div className="task-card-snippet">{task.result_summary}</div>
        ) : null}

        <div className="task-card-foot">
          <span className="mono muted xs">{shortTaskId(task.task_id)}</span>
          <span className="foot-dot">·</span>
          <span className="muted xs truncate">{task.cwd_name}</span>
          <span className="meta-spacer" />
          {task.tokens_used !== undefined && (
            <span className="mono muted xs">{formatTokens(task.tokens_used)}t</span>
          )}
          {task.log_bytes > 0 && (
            <span className="mono muted xs">{formatBytes(task.log_bytes)}</span>
          )}
          <span className="mono muted xs">{formatRelativeAge(task.created_at, nowMs)}</span>
        </div>
      </button>
    );
  };

  const liveByTaskId = useMemo(() => {
    const map: Record<string, { headline?: string; liveness?: string; startedAt?: string }> = {};
    const liveTasks = workerTasks ? [...tasks.filter((t) => t.status !== "running"), ...workerTasks] : tasks;
    for (const t of liveTasks) {
      map[t.task_id] = {
        headline: t.live_headline || t.result_summary || t.error,
        liveness: t.liveness,
        startedAt: t.created_at,
      };
    }
    return map;
  }, [tasks, workerTasks]);

  const liveCount = view === "commanders" ? commanders.active : legionWorkingCount || counts.running;
  const quotaLiveCount = legionWorkingCount + counts.running;
  const liveLabel = view === "commanders" ? "active items" : legionWorkingCount ? "active workers" : "running tasks";
  const showListColumn = !isNarrow || !mobileShowDetail || view !== "tasks";
  const showDetailColumn = view === "tasks" && (!isNarrow || mobileShowDetail);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="topbar-brand">
            <MarshLogo size={17} />
            <span className="brand-name">
              Marsh<span className="brand-accent">AI</span>
            </span>
          </div>

          <nav className="topbar-tabs-wrap" aria-label="Primary views">
            <div className="segmented xs topbar-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={view === "legions"}
                className={view === "legions" ? "active" : ""}
                onClick={() => openTab("legions")}
              >
                <CrownIcon size={11} />
                <span>Legions</span>
                {legionActiveCount !== null && legionActiveCount > 0 && <span className="chip-count">{legionActiveCount}</span>}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "tasks"}
                className={view === "tasks" ? "active" : ""}
                onClick={() => openTab("tasks")}
              >
                <LayersIcon size={11} />
                <span>Tasks</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "stats"}
                className={view === "stats" ? "active" : ""}
                onClick={() => openTab("stats")}
              >
                <BarChartIcon size={11} />
                <span>Stats</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "commanders"}
                className={view === "commanders" ? "active" : ""}
                onClick={() => openTab("commanders")}
              >
                <UsersIcon size={11} />
                <span>Commanders</span>
              </button>
            </div>
          </nav>
        </div>

        <div className="topbar-actions">
          <QuotaControl client={client} liveCount={quotaLiveCount} />
          <span
            className={`live-ping-pill ${liveCount ? "is-live" : "is-idle"}`}
            title={liveCount === undefined ? "Activity unknown" : liveCount ? `${liveCount} ${liveLabel}` : "Idle — watching automatically"}
          >
            <span className="ping-dot" aria-hidden="true" />
            <span className="ping-text">{liveCount === undefined ? "—" : liveCount ? `${liveCount} live` : "Idle"}</span>
          </span>
          <div className="theme-switcher" role="group" aria-label="Color theme">
            {isNarrow ? (
              <button
                type="button"
                className="theme-cycle-btn"
                onClick={() => handleSelectTheme(nextThemePreference(themePref))}
                title={`Theme: ${themePref} (click to switch)`}
                aria-label={`Theme: ${themePref}. Click to switch`}
                data-theme-pref={themePref}
              >
                {themePref === "light" ? (
                  <SunIcon size={12} />
                ) : themePref === "dark" ? (
                  <MoonIcon size={12} />
                ) : (
                  <MonitorIcon size={12} />
                )}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={themePref === "system" ? "active" : ""}
                  onClick={() => handleSelectTheme("system")}
                  title="Follow system theme"
                  aria-label="Follow system theme"
                  aria-pressed={themePref === "system"}
                >
                  <MonitorIcon size={11} />
                </button>
                <button
                  type="button"
                  className={themePref === "light" ? "active" : ""}
                  onClick={() => handleSelectTheme("light")}
                  title="Light mode"
                  aria-label="Light mode"
                  aria-pressed={themePref === "light"}
                >
                  <SunIcon size={11} />
                </button>
                <button
                  type="button"
                  className={themePref === "dark" ? "active" : ""}
                  onClick={() => handleSelectTheme("dark")}
                  title="Dark mode"
                  aria-label="Dark mode"
                  aria-pressed={themePref === "dark"}
                >
                  <MoonIcon size={11} />
                </button>
              </>
            )}
          </div>
          {canToggleFullscreen && (
            <button
              type="button"
              className="icon-btn ghost xs topbar-refresh-btn"
              onClick={() => void handleToggleFullscreen()}
              title={displayMode === "fullscreen" ? "Exit fullscreen" : "Expand fullscreen"}
              aria-label={displayMode === "fullscreen" ? "Exit fullscreen" : "Expand fullscreen"}
              aria-pressed={displayMode === "fullscreen"}
            >
              {displayMode === "fullscreen" ? (
                <MinimizeIcon size={13} />
              ) : (
                <MaximizeIcon size={13} />
              )}
            </button>
          )}
          <button
            type="button"
            className="icon-btn ghost xs topbar-refresh-btn"
            onClick={handleRefresh}
            title="Refresh (r)"
            aria-label="Refresh current view"
          >
            <RefreshIcon size={13} className={isActiveViewRefreshing ? "spin" : ""} />
          </button>
        </div>
      </header>

      {/* Main Content with smooth view enter transitions */}
      {/* LegionView owns the selected Legion and tab. Hide it during a jump to pause its effects. */}
      {client && (view === "legions" || fromLegion) && (
        <React.Activity mode={view === "legions" ? "visible" : "hidden"}>
          <div className="view-stage">
            <LegionView
              client={client}
              focusRequest={focusLegionRequest}
              returnToCommander={returnToCommander}
              onLeaveCommander={clearCommanderJump}
              isNarrow={isNarrow}
              nowMs={nowMs}
              liveByTaskId={liveByTaskId}
              refreshTick={legionRefreshTick}
              onRefreshingChange={setLegionRefreshing}
              onLegionsMeta={handleLegionsMeta}
              onLoadError={() => setLegionActiveCount((count) => count ?? 0)}
              onJumpToTask={handleJumpToTask}
              onToast={showToast}
            />
          </div>
        </React.Activity>
      )}
      {view === "commanders" && client ? (
        <div key="view-commanders" className="view-stage">
          <CommandersView
            data={commanders.data}
            selectedKey={selectedCommanderKey}
            lobbyScrollTop={commanderLobbyScrollTop}
            onSelect={setSelectedCommanderKey}
            nowMs={inCommanderDetail ? nowMs : 0}
            error={commanders.error}
            onLegion={handleJumpToLegion}
            onTask={handleJumpToTask}
          />
        </div>
      ) : view === "stats" && client ? (
        <div key="view-stats" className="view-stage">
          <StatsHealthView
            client={client}
            cwds={snapshot?.facets.cwds ?? []}
            refreshTick={statsRefreshTick}
            onRefreshingChange={setStatsRefreshing}
            onToast={showToast}
          />
        </div>
      ) : view === "tasks" ? (
        <div key="view-tasks" className="view-stage">
          <main className={`workspace ${isNarrow ? "narrow" : "split"}`}>
          {showListColumn && (
            <aside className="list-pane">
              {/* Macro Progress Bar when running */}
              {hasRunning && <div className="macro-progress-bar" />}

              {/* Compact Fleet Summary + Filters */}
              <div className="filter-panel">
                <div className="status-pills">
                  {(
                    [
                      "all",
                      "running",
                      "completed",
                      "failed",
                      "timed_out",
                      "cancelled",
                    ] as Array<TaskStatus | "all">
                  ).map((st) => {
                    const c = counts[st];
                    if (st !== "all" && st !== "running" && st !== "completed" && c === 0 && statusFilter !== st) {
                      return null;
                    }
                    return (
                      <button
                        key={st}
                        type="button"
                        className={`filter-chip xs ${statusFilter === st ? "active" : ""} ${st === "running" && c > 0 ? "is-running" : ""}`}
                        onClick={() => {
                          releaseTaskJump();
                          setStatusFilter(st);
                        }}
                      >
                        {statusLabel(st)}
                        <span className="chip-count">{c}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="filter-controls">
                  <div className="search-wrap">
                    <SearchIcon size={13} className="search-icon" />
                    <input
                      type="text"
                      className="search-input"
                      placeholder="Filter tasks, models, repo…"
                      value={searchQuery}
                      onChange={(e) => {
                        releaseTaskJump();
                        setSearchQuery(e.target.value);
                      }}
                    />
                  </div>
                  <DropdownSelect
                    className="xs"
                    value={executorFilter}
                    onChange={(next) => {
                      releaseTaskJump();
                      setExecutorFilter(next);
                    }}
                    ariaLabel="Filter by executor"
                    options={[
                      { value: "", label: "All exec" },
                      ...(snapshot?.facets.executors ?? []).map((ex) => ({ value: ex, label: ex })),
                    ]}
                  />
                  <button
                    type="button"
                    className={`icon-btn ghost xs ${groupMode === "cwd" ? "active" : ""}`}
                    onClick={() => setGroupMode((m) => (m === "flat" ? "cwd" : "flat"))}
                    title={groupMode === "cwd" ? "Switch to flat timeline" : "Group by repository"}
                  >
                    <FolderIcon size={13} />
                  </button>
                </div>

                {snapshot && snapshot.facets.cwds.length > 1 && (
                  <div className="cwd-filter-row">
                    <DropdownSelect
                      className="xs full"
                      value={cwdFilter}
                      onChange={(next) => {
                        releaseTaskJump();
                        setCwdFilter(next);
                      }}
                      ariaLabel="Filter by repository path"
                      options={[
                        { value: "", label: `All repositories (${snapshot.facets.cwds.length})` },
                        ...snapshot.facets.cwds.map((c) => ({ value: c.path, label: `${c.name} (${c.count})` })),
                      ]}
                    />
                  </div>
                )}
              </div>

              {/* Task Cards */}
              <div className="task-list-scroll">
                {listError && <div className="callout err margin-sm">{listError}</div>}

                {listLoading && !snapshot ? (
                  <div className="panel-loading">
                    <span className="spinner-xs" /> Loading MarshAI tasks…
                  </div>
                ) : tasks.length === 0 ? (
                  isNarrow ? (
                    <div className="empty-state">
                      <LayersIcon size={20} />
                      <div>{hasActiveFilters ? "No tasks match current filters." : "No tasks yet."}</div>
                      {hasActiveFilters && (
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={resetTaskFilters}
                        >
                          Reset filters
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="sidebar-empty-note">
                      <div className="sidebar-empty-title">
                        {hasActiveFilters ? "No matching tasks" : "No tasks yet"}
                      </div>
                      <div className="muted xs">
                        {hasActiveFilters
                          ? "Adjust or reset filters to view task history."
                          : "Tasks dispatched via marshai_run appear here."}
                      </div>
                    </div>
                  )
                ) : groupedTasks ? (
                  <div className="task-groups">
                    {groupedTasks.map((g) => (
                      <div key={g.path} className="task-group">
                        <div className="task-group-header">
                          <FolderIcon size={12} />
                          <span className="group-name">{g.name}</span>
                          <span className="chip-count">{g.items.length}</span>
                        </div>
                        <div className="task-group-items">{g.items.map(renderTaskCard)}</div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="task-card-list">{tasks.map(renderTaskCard)}</div>
                )}
              </div>

              <footer className="list-footer">
                <span className="muted xs">
                  {tasks.length}
                  {snapshot && snapshot.total_matching > tasks.length
                    ? ` / ${snapshot.total_matching}`
                    : ""}{" "}
                  tasks · {hasRunning ? "live 2.5s" : "idle 15s"}
                </span>
                <span className="muted xs">
                  {client?.capabilities.mode === "http"
                    ? "local web"
                    : client?.capabilities.mode === "openai"
                      ? "openai widget"
                      : "mcp app"}
                </span>
              </footer>
            </aside>
          )}

          {showDetailColumn && (
            client && selectedTaskId ? (
              <TaskDetail
                client={client}
                taskId={selectedTaskId}
                taskSummary={selectedTask}
                nowMs={nowMs}
                isNarrow={isNarrow}
                onBack={returnToTaskList}
                onBackToLegion={fromLegion ? returnToLegion : undefined}
                returnToCommander={returnToCommander}
                onPrev={
                  selectedIndex > 0
                    ? () => selectTask(tasks[selectedIndex - 1]!.task_id)
                    : undefined
                }
                onNext={
                  selectedIndex >= 0 && selectedIndex < tasks.length - 1
                    ? () => selectTask(tasks[selectedIndex + 1]!.task_id)
                    : undefined
                }
                onSelectTask={(id) => selectTask(id, "direct")}
                onTaskChanged={() => void fetchTasks({ silent: true })}
                onToast={showToast}
              />
            ) : (
              <section className="detail-empty">
                <div className="empty-emblem">
                  <LayersIcon size={22} />
                </div>
                {listLoading && !snapshot ? (
                  <>
                    <div className="detail-empty-title">Loading tasks…</div>
                    <div className="muted sm">Fetching MarshAI execution history and live status.</div>
                  </>
                ) : tasks.length === 0 && hasActiveFilters ? (
                  <>
                    <div className="detail-empty-title">No matching tasks</div>
                    <div className="muted sm">
                      Adjust or clear the filters on the left to inspect task timelines, Markdown reports, and Git diffs.
                    </div>
                    <button type="button" className="btn sm ghost" onClick={resetTaskFilters}>
                      Reset filters
                    </button>
                  </>
                ) : tasks.length === 0 ? (
                  <>
                    <div className="detail-empty-title">No tasks recorded yet</div>
                    <div className="muted sm">
                      Dispatch a task with <code>marshai_run</code> to inspect live JSONL activity timelines, Markdown outputs, and Git diffs here.
                    </div>
                  </>
                ) : (
                  <>
                    <div className="detail-empty-title">Select a task to inspect</div>
                    <div className="muted sm">
                      Live JSONL activity timeline, structured results, Markdown reports, and Git diffs.
                    </div>
                  </>
                )}
              </section>
            )
          )}
          </main>
        </div>
      ) : null}

      {toast && (
        <div className={`toast toast-${toast.tone}`} role="status">
          {toast.message}
        </div>
      )}
    </div>
  );
};
