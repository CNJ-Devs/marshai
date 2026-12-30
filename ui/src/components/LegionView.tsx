import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import { describeRef, LegionRefContext, type LegionRef } from "../context-refs";
import type {
  DashboardLegionBoardResponse,
  DashboardLegionListItem,
  LegionOverview,
} from "../types";
import { useDashboardPolling } from "../useDashboardPolling";
import { copyText, formatRelativeAge } from "../utils";
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  CrownIcon,
  PanelLeftOpenIcon,
  PlusIcon,
} from "./Icons";
import { HumanInterventionBanner } from "./HumanInterventionBanner";
import { LegionBoardTab } from "./LegionBoardTab";
import { LegionGraphTab } from "./LegionGraphTab";
import { LegionMembersTab } from "./LegionMembersTab";
import { LegionOverviewTab } from "./LegionOverviewTab";
import { LegionRawTab } from "./LegionRawTab";

type LegionTab = "overview" | "board" | "members" | "graph" | "raw";

const LEGION_FILTERS = ["All", "Mission", "Wargame"] as const;

function kindLabel(legion: DashboardLegionListItem) {
  return legion.kind === "wargame" ? "Wargame" : "Mission";
}

export type LiveTaskSummaryMap = Record<
  string,
  { headline?: string; liveness?: string; startedAt?: string }
>;

export interface FocusLegionRequest {
  legionId: string;
  nonce: number;
}

interface LegionViewProps {
  client: DashboardClient;
  focusRequest?: FocusLegionRequest | null;
  isNarrow: boolean;
  nowMs: number;
  liveByTaskId: LiveTaskSummaryMap;
  refreshTick?: number;
  onRefreshingChange?: (refreshing: boolean) => void;
  onJumpToTask: (taskId: string) => void;
  onLegionsMeta?: (activeCount: number, workingCount: number) => void;
  onLoadError?: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export const LegionView: React.FC<LegionViewProps> = ({
  client,
  focusRequest,
  isNarrow,
  nowMs,
  liveByTaskId,
  refreshTick = 0,
  onRefreshingChange,
  onJumpToTask,
  onLegionsMeta,
  onLoadError,
  onToast,
}) => {
  const [legions, setLegions] = useState<DashboardLegionListItem[]>([]);
  const [kindFilter, setKindFilter] = useState<(typeof LEGION_FILTERS)[number]>("All");
  const [canMutate, setCanMutate] = useState(client.capabilities.canMutateLegions);
  const [selectedId, setSelectedId] = useState<string | null>(focusRequest?.legionId ?? null);
  const [tab, setTab] = useState<LegionTab>("overview");
  const [overview, setOverview] = useState<LegionOverview | null>(null);
  const [board, setBoard] = useState<DashboardLegionBoardResponse | null>(null);
  const pendingAttach = useRef(Promise.resolve());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [boardChannel, setBoardChannel] = useState<string | undefined>(undefined);
  const [composerPrefill, setComposerPrefill] = useState<string | undefined>(undefined);
  const [highlightedMember, setHighlightedMember] = useState<string | null>(null);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [finishingId, setFinishingId] = useState<string | null>(null);
  const finishing = finishingId !== null && finishingId === selectedId;

  const sidebarId = useId();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!drawerOpen) return;
    if (!isNarrow) {
      setDrawerOpen(false);
      return;
    }
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      triggerRef.current?.focus();
    };
  }, [drawerOpen, isNarrow]);

  // Create legion modal
  const [showCreate, setShowCreate] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [newCwd, setNewCwd] = useState("");
  const [creating, setCreating] = useState(false);

  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  // Parent clock ticks can replace callbacks faster than the polling interval.
  const callbacksRef = useRef({ onLegionsMeta, onRefreshingChange, onLoadError });
  callbacksRef.current = { onLegionsMeta, onRefreshingChange, onLoadError };
  const selectedIdRef = useRef<string | null>(selectedId);
  const explicitFocusRef = useRef(false);
  const pendingForceRef = useRef<{ silent?: boolean; forceLegionId?: string } | null>(null);
  const refreshAllRef = useRef<
    (opts?: { silent?: boolean; forceLegionId?: string }) => Promise<void>
  >(async () => undefined);

  const selectLegion = useCallback((id: string | null) => {
    if (selectedIdRef.current === id) return;
    selectedIdRef.current = id;
    setSelectedId(id);
    setOverview(null);
    setBoard(null);
    setBoardChannel(undefined);
    setComposerPrefill(undefined);
    setHighlightedMember(null);
    setExpandedTaskId(null);
    setConfirmFinish(false);
    setError(null);
    setLoading(true);
  }, []);

  const refreshAll = useCallback(
    async (opts?: { silent?: boolean; forceLegionId?: string }) => {
      if (!mountedRef.current) return;
      if (opts?.forceLegionId) {
        explicitFocusRef.current = true;
        selectLegion(opts.forceLegionId);
      }
      if (inFlightRef.current) {
        if (opts?.forceLegionId || !opts?.silent) {
          pendingForceRef.current = {
            silent: opts?.silent,
            forceLegionId: opts?.forceLegionId ?? pendingForceRef.current?.forceLegionId,
          };
        }
        return;
      }
      inFlightRef.current = true;
      if (!opts?.silent) callbacksRef.current.onRefreshingChange?.(true);
      try {
        const listRes = await client.listLegions(50);
        if (!mountedRef.current || pendingForceRef.current?.forceLegionId) return;
        setLegions(listRes.legions);
        setCanMutate(listRes.can_mutate_legions);
        const activeCount = listRes.legions.filter((s) => s.status === "active").length;
        const workingCount = listRes.legions.reduce((acc, s) => acc + s.counts.working, 0);
        callbacksRef.current.onLegionsMeta?.(activeCount, workingCount);

        const currentSelected = selectedIdRef.current;
        // A bounded list can omit a Legion that the overview and board still resolve.
        const keepSelection = explicitFocusRef.current ||
          listRes.legions.some((s) => s.legion_id === currentSelected);
        const targetId = currentSelected && keepSelection ? currentSelected : listRes.legions[0]?.legion_id ?? null;

        selectLegion(targetId);
        if (targetId) {
          const [ovRes, bdRes] = await Promise.all([
            client.getLegionOverview(targetId),
            client.getLegionBoard({ legionId: targetId, limit: 300 }),
          ]);
          if (!mountedRef.current || selectedIdRef.current !== targetId) return;
          setOverview(ovRes);
          setExpandedTaskId((id) => ovRes.humanInterventions?.some((item) => item.taskId === id) ? id : null);
          setBoard(bdRes);
        }
        setError(null);
      } catch (err) {
        if (!mountedRef.current || pendingForceRef.current?.forceLegionId) return;
        callbacksRef.current.onLoadError?.();
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith("Legion not found:")) explicitFocusRef.current = false;
        setError(message);
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          if (!pendingForceRef.current?.forceLegionId) setLoading(false);
          callbacksRef.current.onRefreshingChange?.(false);
          const queued = pendingForceRef.current;
          if (queued) {
            pendingForceRef.current = null;
            void refreshAllRef.current(queued);
          }
        } else {
          pendingForceRef.current = null;
        }
      }
    },
    [client, selectLegion]
  );
  refreshAllRef.current = refreshAll;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingForceRef.current = null;
      callbacksRef.current.onRefreshingChange?.(false);
    };
  }, []);

  // Initial load on mount / client change.
  const lastFocusNonceRef = useRef<number | null>(focusRequest?.nonce ?? null);
  useEffect(() => {
    lastFocusNonceRef.current = focusRequest?.nonce ?? null;
    void refreshAll({ forceLegionId: focusRequest?.legionId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  // Explicit focus requests from repeat marshai_dashboard({ legion_id }) calls.
  useEffect(() => {
    if (!focusRequest) {
      lastFocusNonceRef.current = null;
      return;
    }
    if (focusRequest.nonce === lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = focusRequest.nonce;
    void refreshAll({ forceLegionId: focusRequest.legionId });
  }, [focusRequest, refreshAll]);

  // Manual topbar refresh / legion_id-less bootstrap refresh preserves user's selected legion.
  const lastRefreshTickRef = useRef(refreshTick);
  useEffect(() => {
    if (refreshTick !== lastRefreshTickRef.current) {
      lastRefreshTickRef.current = refreshTick;
      void refreshAll();
    }
  }, [refreshTick, refreshAll]);

  const hasWorking = legions.some((s) => s.counts.working > 0);
  useDashboardPolling(refreshAll, hasWorking ? 2500 : 4000);

  const handleCreateLegion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newCwd.trim() || creating) return;
    setCreating(true);
    try {
      const res = (await client.runLegionAction({
        action: "create",
        title: newTitle.trim(),
        goal: newGoal.trim() || undefined,
        cwd: newCwd.trim(),
      })) as { legion?: { legionId: string } };
      setShowCreate(false);
      setNewTitle("");
      setNewGoal("");
      setNewCwd("");
      onToast("Legion created", "success");
      await refreshAll({ forceLegionId: res.legion?.legionId });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCreating(false);
    }
  };

  const handleFinish = async () => {
    if (!selectedId || finishing || !confirmFinish) return;
    setFinishingId(selectedId);
    setConfirmFinish(false);
    try {
      await client.runLegionAction({
        action: "finish",
        legion_id: selectedId,
        summary: "Marked finished from MarshAI dashboard",
      });
      onToast("Legion marked finished", "success");
      await refreshAll({ silent: true });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setFinishingId((id) => id === selectedId ? null : id);
    }
  };

  const jumpToMember = useCallback((name: string) => {
    setHighlightedMember(name);
    setTab("members");
  }, []);

  const attach = (ref: LegionRef, mode: "attach" | "copy") => {
    if (!overview) return;
    const { label, text } = describeRef(ref, overview);
    const copy = async (failure: string) => {
      const ok = await copyText(text);
      onToast(ok ? `Copied ${label} ref` : failure, ok ? "success" : "error");
    };
    if (mode === "copy" || !client.capabilities.canUpdateModelContext) {
      void copy("Copy failed");
      return;
    }

    pendingAttach.current = pendingAttach.current.then(async () => {
      const ok = await client.syncAttachedContext([text]).catch(() => false);
      if (ok) onToast(`Attached ${label} to chat`, "success");
      else await copy("Attach failed");
    });
  };

  const canManageMission = canMutate && overview?.legion.kind !== "wargame";
  const visibleLegions = kindFilter === "All"
    ? legions
    : legions.filter((legion) => kindLabel(legion) === kindFilter);

  return (
    <main className={`workspace legion-workspace ${isNarrow ? "narrow" : "split"}`}>
      {isNarrow && (
        <div
          className={`legion-drawer-backdrop ${drawerOpen ? "open" : ""}`}
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
      )}
      <aside
        id={sidebarId}
        aria-label="Legions"
        className="list-pane legion-sidebar"
        inert={isNarrow && !drawerOpen}
      >
        <div className="legion-sidebar-head">
          <span className="strong sm">Legions</span>
          <span className="mono muted xs">
            {kindFilter === "All" ? legions.length : `${visibleLegions.length} / ${legions.length}`}
          </span>
          <span className="meta-spacer" />
          {canMutate && (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                setDrawerOpen(false);
                setShowCreate(true);
              }}
            >
              <PlusIcon size={11} /> New
            </button>
          )}
          {isNarrow && (
            <button
              ref={closeRef}
              type="button"
              className="icon-btn ghost xs"
              aria-label="Close Legion list"
              onClick={() => setDrawerOpen(false)}
            >
              <CloseIcon size={14} />
            </button>
          )}
        </div>

        <div className="segmented legion-kind-filter" role="group" aria-label="Filter legions by type">
          {LEGION_FILTERS.map((filter) => (
            <button
              key={filter}
              type="button"
              aria-pressed={kindFilter === filter}
              className={kindFilter === filter ? "active" : ""}
              onClick={() => setKindFilter(filter)}
            >
              {filter}
            </button>
          ))}
        </div>

        <div className="task-list-scroll">
          {loading && legions.length === 0 ? (
            <div className="panel-loading">
              <span className="spinner-xs" /> Loading legions…
            </div>
          ) : legions.length === 0 ? (
            <div className="sidebar-empty-note">
              <div className="sidebar-empty-title">No legions yet</div>
              <div className="muted xs">
                Active and completed multi-agent legions appear here.
              </div>
            </div>
          ) : visibleLegions.length === 0 ? (
            <div className="sidebar-empty-note" role="status">
              <div className="sidebar-empty-title">
                {kindFilter === "Wargame" ? "No wargames" : "No missions"}
              </div>
              <div className="muted xs">Select All to see every legion.</div>
            </div>
          ) : (
            <div className="task-card-list">
              {visibleLegions.map((s) => (
                <button
                  key={s.legion_id}
                  type="button"
                  className={`task-card legion-card ${selectedId === s.legion_id ? "selected" : ""}`}
                  aria-current={selectedId === s.legion_id}
                  onClick={() => {
                    setDrawerOpen(false);
                    void refreshAll({ forceLegionId: s.legion_id });
                  }}
                >
                  <div className="task-card-top">
                    <div className="task-card-title-wrap">
                      <span
                        className={`status-dot ${s.counts.working > 0 ? "pulse" : ""}`}
                        style={{
                          color:
                            s.counts.working > 0
                              ? "var(--marsh-info)"
                              : s.status === "finished"
                                ? "var(--marsh-ok)"
                                : "var(--marsh-text-muted)",
                        }}
                      />
                      <span className="task-card-title">{s.title}</span>
                    </div>
                    <span className="chip subtle">{kindLabel(s)}</span>
                    <span className="mono xs muted">{s.progress_pct}%</span>
                  </div>
                  {s.goal && <div className="task-card-snippet">{s.goal}</div>}
                  <div className="task-card-foot">
                    <span className="xs muted">
                      {s.counts.working > 0 ? `${s.counts.working} active` : s.status}
                      {" · "}
                      {s.counts.total} members
                    </span>
                    {(s.waiting_for_human_count ?? s.counts.waitingForHuman ?? 0) > 0 && (
                      <span className="chip warn">{s.waiting_for_human_count ?? s.counts.waitingForHuman} waiting for human</span>
                    )}
                    {s.stalls_count > 0 && (
                      <span className="xs warn inline-flex-gap">
                        <AlertIcon size={10} /> {s.stalls_count}
                      </span>
                    )}
                    <span className="meta-spacer" />
                    <span className="mono muted xs">{formatRelativeAge(s.updated_at, nowMs)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </aside>

      <section className="detail-pane legion-detail-pane" inert={isNarrow && drawerOpen}>
        {(overview || isNarrow) && (
          <header className="legion-compact-header">
            <div className="legion-compact-row">
              <span className="legion-menu-slot" inert={!isNarrow}>
                <button
                  ref={triggerRef}
                  type="button"
                  className="icon-btn ghost legion-menu-trigger"
                  aria-label="Toggle Legion list"
                  title="Legions"
                  aria-controls={sidebarId}
                  aria-expanded={isNarrow && drawerOpen}
                  disabled={!isNarrow}
                  onClick={() => setDrawerOpen((open) => !open)}
                >
                  <PanelLeftOpenIcon size={14} />
                </button>
              </span>
              <h2 className="legion-title truncate">{overview?.legion.title ?? "Legions"}</h2>
              <span className="meta-spacer" />

              <div className="legion-head-actions">
                {canManageMission && overview?.legion.status === "active" && !confirmFinish && (
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={finishing}
                    onClick={() => setConfirmFinish(true)}
                    title="Mark legion finished"
                  >
                    <CheckIcon size={11} /> {finishing ? "Finishing…" : "Finish"}
                  </button>
                )}
              </div>
            </div>

            {canManageMission && overview?.legion.status === "active" && confirmFinish && (
              <div className="inline-popover danger">
                <div className="xs" role="alert">
                  Finish <strong>{overview.legion.title}</strong>? This can't be undone.
                  {overview.counts.working > 0 && (
                    <strong>
                      {" "}{overview.counts.working} {overview.counts.working === 1 ? "member is" : "members are"} still working.
                    </strong>
                  )}
                </div>
                <div className="form-actions">
                  <button type="button" className="btn xs ghost" onClick={() => setConfirmFinish(false)}>
                    Cancel
                  </button>
                  <button type="button" className="btn xs danger" onClick={() => void handleFinish()}>
                    Confirm Finish
                  </button>
                </div>
              </div>
            )}

            {overview && (
              <nav className="legion-underline-tabs" role="tablist" aria-label="Legion views">
                {(
                  [
                    { id: "overview", label: "Overview" },
                    {
                      id: "board",
                      label: "Board",
                      count: overview.counts.messages,
                    },
                    {
                      id: "members",
                      label: "Members",
                      count: overview.members.length,
                    },
                    { id: "graph", label: "Flow" },
                    { id: "raw", label: "Raw" },
                  ] as Array<{ id: LegionTab; label: string; count?: number }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={tab === item.id}
                    className={`sw-utab ${tab === item.id ? "active" : ""}`}
                    onClick={() => setTab(item.id)}
                  >
                    <span>{item.label}</span>
                    {item.count !== undefined && <span className="sw-utab-count">{item.count}</span>}
                  </button>
                ))}
              </nav>
            )}
          </header>
        )}
        {error && <div className="callout err margin-sm">{error}</div>}

        {!overview && !error && (
          <div className="detail-empty">
            <div className="empty-emblem is-king">
              <CrownIcon size={26} />
            </div>
            <div className="detail-empty-title">
              {loading ? "Loading legion…" : "No active legion"}
            </div>
            <div className="muted sm detail-empty-sub">
              {canMutate ? (
                <>
                  Launch a coordinated multi-agent legion with <code>marshai_mission</code>, or create one directly here.
                </>
              ) : (
                <>
                  Launch a coordinated multi-agent legion with <code>marshai_mission</code> in your host agent to watch live board handoffs and progress here.
                </>
              )}
            </div>
            {canMutate && !isNarrow && (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => setShowCreate(true)}
              >
                <PlusIcon size={13} /> New Legion
              </button>
            )}
          </div>
        )}
        {overview && (
          <LegionRefContext value={{ attach }}>
            <HumanInterventionBanner
              client={client}
              legionId={overview.legion.kind === "wargame" ? undefined : overview.legion.legionId}
              finished={overview.legion.status === "finished"}
              interventions={overview.humanInterventions}
              expandedTaskId={expandedTaskId}
              onExpand={setExpandedTaskId}
              canMutate={canManageMission}
              onRefresh={() => refreshAll()}
              onToast={onToast}
            />
            <div key={`${selectedId ?? "none"}-${tab}`} className="legion-tab-content tab-transition-panel">
              {tab === "overview" && (
                <LegionOverviewTab
                  client={client}
                  canMutate={canMutate}
                  onRefresh={() => refreshAll()}
                  overview={overview}
                  nowMs={nowMs}
                  liveByTaskId={liveByTaskId}
                  onJumpToBoard={(ch) => {
                    setBoardChannel(ch);
                    setTab("board");
                  }}
                  onJumpToMember={jumpToMember}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "board" && (
                <LegionBoardTab
                  client={client}
                  legionId={overview.legion.legionId}
                  channels={board?.channels ?? overview.legion.channels}
                  members={overview.members}
                  messages={board?.messages ?? overview.latestMessages}
                  initialChannel={boardChannel}
                  composerPrefill={composerPrefill}
                  onComposerPrefillConsumed={() => setComposerPrefill(undefined)}
                  canMutate={canMutate}
                  nowMs={nowMs}
                  onRefresh={() => refreshAll({ silent: true })}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "members" && (
                <LegionMembersTab
                  client={client}
                  legionId={overview.legion.legionId}
                  members={overview.members}
                  messages={board?.messages ?? overview.latestMessages}
                  liveByTaskId={liveByTaskId}
                  highlightedMember={highlightedMember}
                  canMutate={canManageMission && overview.legion.status === "active"}
                  interventions={overview.humanInterventions}
                  onShowIntervention={setExpandedTaskId}
                  nowMs={nowMs}
                  onRefresh={() => refreshAll()}
                  onPingMember={(name) => {
                    setComposerPrefill(`@${name} `);
                    setTab("board");
                  }}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "graph" && (
                <LegionGraphTab
                  overview={overview}
                  members={overview.members}
                  messages={board?.messages ?? overview.latestMessages}
                  liveByTaskId={liveByTaskId}
                  onJumpToMember={jumpToMember}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "raw" && (
                <LegionRawTab
                  client={client}
                  kind={overview.legion.kind}
                  legionId={overview.legion.legionId}
                  refreshTick={refreshTick}
                  onToast={onToast}
                />
              )}
            </div>
          </LegionRefContext>
        )}
      </section>

      {showCreate && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Create Legion">
          <form className="modal-card" onSubmit={(e) => void handleCreateLegion(e)}>
            <div className="modal-head">
              <div className="strong">New Legion</div>
              <button
                type="button"
                className="icon-btn ghost xs"
                onClick={() => setShowCreate(false)}
                aria-label="Close"
              >
                <CloseIcon size={14} />
              </button>
            </div>
            <div className="modal-body form-stack">
              <label className="form-field">
                <span className="xs muted">Title</span>
                <input
                  type="text"
                  className="input sm"
                  placeholder="e.g. Release Readiness Audit"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  required
                />
              </label>
              <label className="form-field">
                <span className="xs muted">Goal (optional)</span>
                <textarea
                  className="composer-textarea"
                  rows={2}
                  placeholder="Observable outcome for the legion…"
                  value={newGoal}
                  onChange={(e) => setNewGoal(e.target.value)}
                />
              </label>
              <label className="form-field">
                <span className="xs muted">Repository cwd (absolute path)</span>
                <input
                  type="text"
                  className="input sm mono"
                  placeholder="/path/to/repo"
                  value={newCwd}
                  onChange={(e) => setNewCwd(e.target.value)}
                  required
                />
              </label>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn xs ghost" onClick={() => setShowCreate(false)}>
                Cancel
              </button>
              <button type="submit" className="btn xs primary" disabled={creating}>
                {creating ? "Creating…" : "Create Legion"}
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
};
