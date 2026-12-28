import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createDashboardClient, type DashboardClient } from "./client";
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
} from "./components/Icons";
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

interface ToastState {
  id: number;
  message: string;
  tone: "info" | "success" | "error";
}

const NARROW_BREAKPOINT = 780;

export const App: React.FC = () => {
  const [client, setClient] = useState<DashboardClient | null>(null);
  const [view, setView] = useState<MainView>("legions");
  const [focusLegionRequest, setFocusLegionRequest] = useState<{
    legionId: string;
    nonce: number;
  } | null>(null);
  const [legionActiveCount, setLegionActiveCount] = useState(0);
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
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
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

  const listInFlightRef = useRef(false);
  const bootstrappedRef = useRef(false);
  const focusNonceRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const filtersRef = useRef({
    status: statusFilter,
    executor: executorFilter,
    cwd: cwdFilter,
    query: searchQuery,
  });
  filtersRef.current = {
    status: statusFilter,
    executor: executorFilter,
    cwd: cwdFilter,
    query: searchQuery,
  };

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
    void createDashboardClient().then((c) => {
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
        bootstrappedRef.current = true;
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
          setSelectedTaskId(payload.initial_task_id);
          setMobileShowDetail(true);
        } else if (window.innerWidth >= NARROW_BREAKPOINT && payload.snapshot.tasks[0]) {
          setSelectedTaskId((prev) => prev ?? payload.snapshot.tasks[0]!.task_id);
        }
        if (payload.initial_view === "stats") {
          setStatsRefreshTick((v) => v + 1);
        }
      });
      // In HTTP mode (no bootstrap push), land on Legions if active or workspace is fresh; otherwise Tasks.
      void c
        .listLegions(10)
        .then((sw) => {
          if (!active || bootstrappedRef.current) return;
          const act = sw.legions.filter((s) => s.status === "active").length;
          const wrk = sw.legions.reduce((acc, s) => acc + s.counts.working, 0);
          setLegionActiveCount(act);
          setLegionWorkingCount(wrk);
          if (act === 0 && sw.legions.length === 0) {
            setView((prev) => (prev === "legions" ? "tasks" : prev));
          }
        })
        .catch(() => {
          if (active && !bootstrappedRef.current) {
            setView((prev) => (prev === "legions" ? "tasks" : prev));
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
  }, []);

  const fetchTasks = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!client || listInFlightRef.current) return;
      listInFlightRef.current = true;
      if (!opts?.silent) setListRefreshing(true);
      try {
        const f = filtersRef.current;
        const data = await client.listTasks({
          status: f.status,
          executor: f.executor || undefined,
          cwd: f.cwd || undefined,
          query: f.query || undefined,
          limit: 80,
        });
        setSnapshot(data);
        setListError(null);
        setSelectedTaskId((prev) => {
          if (prev && data.tasks.some((t) => t.task_id === prev)) return prev;
          if (!isNarrow && data.tasks.length > 0) return data.tasks[0]!.task_id;
          return prev;
        });
      } catch (err) {
        setListError(err instanceof Error ? err.message : String(err));
      } finally {
        listInFlightRef.current = false;
        setListLoading(false);
        setListRefreshing(false);
      }
    },
    [client, isNarrow]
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
  }, [client, statusFilter, executorFilter, cwdFilter, searchQuery]);

  // Adaptive serialized polling: 2.5s when any task running, 15s when idle, paused when hidden
  const hasRunning = (snapshot?.status_counts.running ?? 0) > 0;
  useEffect(() => {
    if (!client || view !== "tasks") return;
    const intervalMs = hasRunning ? 2500 : 15000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void fetchTasks({ silent: true });
    }, intervalMs);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void fetchTasks({ silent: true });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [client, view, hasRunning, fetchTasks]);

  const tasks = snapshot?.tasks ?? [];
  const selectedIndex = tasks.findIndex((t) => t.task_id === selectedTaskId);
  const selectedTask = selectedIndex >= 0 ? tasks[selectedIndex]! : null;
  const hasActiveFilters = Boolean(
    statusFilter !== "all" || executorFilter || cwdFilter || searchQuery.trim()
  );

  // On wide viewports, keep the latest visible task selected so the right detail pane is never left blank.
  useEffect(() => {
    if (isNarrow || view !== "tasks" || tasks.length === 0) return;
    if (!selectedTaskId || !tasks.some((t) => t.task_id === selectedTaskId)) {
      setSelectedTaskId(tasks[0]!.task_id);
    }
  }, [isNarrow, view, tasks, selectedTaskId]);

  const resetTaskFilters = useCallback(() => {
    setStatusFilter("all");
    setExecutorFilter("");
    setCwdFilter("");
    setSearchQuery("");
  }, []);

  const selectTask = useCallback((taskId: string) => {
    setSelectedTaskId(taskId);
    setMobileShowDetail(true);
  }, []);

  const handleRefresh = useCallback(() => {
    if (view === "legions") {
      setLegionRefreshTick((n) => n + 1);
      void fetchTasks({ silent: true });
    } else if (view === "stats") {
      setStatsRefreshTick((n) => n + 1);
      void fetchTasks({ silent: true });
    } else {
      void fetchTasks();
    }
  }, [fetchTasks, view]);

  const handleToggleFullscreen = useCallback(async () => {
    if (!client || !canToggleFullscreen) return;
    const next = displayMode === "fullscreen" ? "inline" : "fullscreen";
    const resolved = await client.requestDisplayMode(next);
    if (!resolved || resolved !== next) {
      showToast("Host declined display mode change", "error");
    }
  }, [canToggleFullscreen, client, displayMode, showToast]);

  const isActiveViewRefreshing =
    view === "legions" ? legionRefreshing : view === "stats" ? statsRefreshing : listRefreshing;

  // Keyboard navigation (`j`/`k`/`r`/`Esc`)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "r" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleRefresh();
      } else if (e.key === "Escape" && isNarrow && mobileShowDetail) {
        e.preventDefault();
        setMobileShowDetail(false);
      } else if (e.key === "j" && tasks.length > 0 && view === "tasks") {
        e.preventDefault();
        const nextIdx = selectedIndex < tasks.length - 1 ? selectedIndex + 1 : 0;
        setSelectedTaskId(tasks[nextIdx]!.task_id);
      } else if (e.key === "k" && tasks.length > 0 && view === "tasks") {
        e.preventDefault();
        const prevIdx = selectedIndex > 0 ? selectedIndex - 1 : tasks.length - 1;
        setSelectedTaskId(tasks[prevIdx]!.task_id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleRefresh, isNarrow, mobileShowDetail, selectedIndex, tasks, view]);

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
    for (const t of tasks) {
      map[t.task_id] = {
        headline: t.live_headline || t.result_summary || t.error,
        liveness: t.liveness,
        startedAt: t.created_at,
      };
    }
    return map;
  }, [tasks]);

  const showListColumn = !isNarrow || !mobileShowDetail || view !== "tasks";
  const showDetailColumn = view === "tasks" && (!isNarrow || mobileShowDetail);

  return (
    <div className="app-shell">
      {/* Compact Top Global Bar (38px — fixed-position tabs, unified refresh) */}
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
                onClick={() => setView("legions")}
              >
                <CrownIcon size={11} />
                <span>Legions</span>
                {legionActiveCount > 0 && <span className="chip-count">{legionActiveCount}</span>}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "tasks"}
                className={view === "tasks" ? "active" : ""}
                onClick={() => setView("tasks")}
              >
                <LayersIcon size={11} />
                <span>Tasks</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "stats"}
                className={view === "stats" ? "active" : ""}
                onClick={() => setView("stats")}
              >
                <BarChartIcon size={11} />
                <span>Stats</span>
              </button>
            </div>
          </nav>
        </div>

        <div className="topbar-actions">
          <span
            className={`live-ping-pill ${hasRunning || legionWorkingCount > 0 ? "is-live" : "is-idle"}`}
            title={
              legionWorkingCount > 0
                ? `${legionWorkingCount} active workers`
                : hasRunning
                  ? `${counts.running} running tasks`
                  : "Idle — watching automatically"
            }
          >
            <span className="ping-dot" aria-hidden="true" />
            <span className="ping-text">
              {legionWorkingCount > 0
                ? `${legionWorkingCount} live`
                : hasRunning
                  ? `${counts.running} live`
                  : "Idle"}
            </span>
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
      {view === "legions" && client ? (
        <div key="view-legions" className="view-stage">
          <LegionView
            client={client}
            focusRequest={focusLegionRequest}
            isNarrow={isNarrow}
            nowMs={nowMs}
            liveByTaskId={liveByTaskId}
            refreshTick={legionRefreshTick}
            onRefreshingChange={setLegionRefreshing}
            onLegionsMeta={(act, wrk) => {
              setLegionActiveCount(act);
              setLegionWorkingCount(wrk);
            }}
            onJumpToTask={(taskId) => {
              setView("tasks");
              setSelectedTaskId(taskId);
              setMobileShowDetail(true);
              void fetchTasks({ silent: true });
            }}
            onToast={showToast}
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
      ) : (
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
                        onClick={() => setStatusFilter(st)}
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
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                  </div>
                  <select
                    className="select xs"
                    value={executorFilter}
                    onChange={(e) => setExecutorFilter(e.target.value)}
                    aria-label="Filter by executor"
                  >
                    <option value="">All exec</option>
                    {(snapshot?.facets.executors ?? []).map((ex) => (
                      <option key={ex} value={ex}>
                        {ex}
                      </option>
                    ))}
                  </select>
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
                    <select
                      className="select xs full"
                      value={cwdFilter}
                      onChange={(e) => setCwdFilter(e.target.value)}
                      aria-label="Filter by repository path"
                    >
                      <option value="">All repositories ({snapshot.facets.cwds.length})</option>
                      {snapshot.facets.cwds.map((c) => (
                        <option key={c.path} value={c.path}>
                          {c.name} ({c.count})
                        </option>
                      ))}
                    </select>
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
            client && selectedTask ? (
              <TaskDetail
                client={client}
                taskSummary={selectedTask}
                nowMs={nowMs}
                isNarrow={isNarrow}
                onBack={() => setMobileShowDetail(false)}
                onPrev={
                  selectedIndex > 0
                    ? () => setSelectedTaskId(tasks[selectedIndex - 1]!.task_id)
                    : undefined
                }
                onNext={
                  selectedIndex >= 0 && selectedIndex < tasks.length - 1
                    ? () => setSelectedTaskId(tasks[selectedIndex + 1]!.task_id)
                    : undefined
                }
                onSelectTask={selectTask}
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
      )}

      {toast && (
        <div className={`toast toast-${toast.tone}`} role="status">
          {toast.message}
        </div>
      )}
    </div>
  );
};
