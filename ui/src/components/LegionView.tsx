import React, { useCallback, useEffect, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type {
  DashboardLegionBoardResponse,
  DashboardLegionListItem,
  LegionOverview,
} from "../types";
import { useDashboardPolling } from "../useDashboardPolling";
import { formatRelativeAge } from "../utils";
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  CrownIcon,
  PlusIcon,
} from "./Icons";
import { LegionBoardTab } from "./LegionBoardTab";
import { LegionGraphTab } from "./LegionGraphTab";
import { LegionMembersTab } from "./LegionMembersTab";
import { LegionOverviewTab } from "./LegionOverviewTab";
import { LegionRawTab } from "./LegionRawTab";

type LegionTab = "overview" | "board" | "members" | "graph" | "raw";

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
  onToast,
}) => {
  const [legions, setLegions] = useState<DashboardLegionListItem[]>([]);
  const [canMutate, setCanMutate] = useState(client.capabilities.canMutateLegions);
  const [selectedId, setSelectedId] = useState<string | null>(focusRequest?.legionId ?? null);
  const [tab, setTab] = useState<LegionTab>("overview");
  const [overview, setOverview] = useState<LegionOverview | null>(null);
  const [board, setBoard] = useState<DashboardLegionBoardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [boardChannel, setBoardChannel] = useState<string | undefined>(undefined);
  const [composerPrefill, setComposerPrefill] = useState<string | undefined>(undefined);
  const [highlightedMember, setHighlightedMember] = useState<string | null>(null);

  // Create legion modal
  const [showCreate, setShowCreate] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [newCwd, setNewCwd] = useState("");
  const [creating, setCreating] = useState(false);

  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  // Parent clock ticks can replace callbacks faster than the polling interval.
  const callbacksRef = useRef({ onLegionsMeta, onRefreshingChange });
  callbacksRef.current = { onLegionsMeta, onRefreshingChange };
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;
  const pendingForceRef = useRef<{ silent?: boolean; forceLegionId?: string } | null>(null);
  const refreshAllRef = useRef<
    (opts?: { silent?: boolean; forceLegionId?: string }) => Promise<void>
  >(async () => undefined);

  const refreshAll = useCallback(
    async (opts?: { silent?: boolean; forceLegionId?: string }) => {
      if (!mountedRef.current) return;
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
        if (!mountedRef.current) return;
        setLegions(listRes.legions);
        setCanMutate(listRes.can_mutate_legions);
        const activeCount = listRes.legions.filter((s) => s.status === "active").length;
        const workingCount = listRes.legions.reduce((acc, s) => acc + s.counts.working, 0);
        callbacksRef.current.onLegionsMeta?.(activeCount, workingCount);

        const currentSelected = selectedIdRef.current;
        const targetId =
          opts?.forceLegionId ??
          (currentSelected && listRes.legions.some((s) => s.legion_id === currentSelected)
            ? currentSelected
            : listRes.legions[0]?.legion_id ?? null);

        if (targetId !== currentSelected) {
          selectedIdRef.current = targetId;
          setSelectedId(targetId);
        }

        if (targetId) {
          const [ovRes, bdRes] = await Promise.all([
            client.getLegionOverview(targetId),
            client.getLegionBoard({ legionId: targetId, limit: 300 }),
          ]);
          if (!mountedRef.current || selectedIdRef.current !== targetId) return;
          setOverview(ovRes);
          setBoard(bdRes);
        } else {
          setOverview(null);
          setBoard(null);
        }
        setError(null);
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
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
    [client]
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

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void Promise.all([
      client.getLegionOverview(selectedId),
      client.getLegionBoard({ legionId: selectedId, limit: 300 }),
    ])
      .then(([ovRes, bdRes]) => {
        if (cancelled) return;
        setOverview(ovRes);
        setBoard(bdRes);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [client, selectedId]);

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
    if (!selectedId) return;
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
    }
  };

  const jumpToMember = useCallback((name: string) => {
    setHighlightedMember(name);
    setTab("members");
  }, []);

  return (
    <main className={`workspace legion-workspace ${isNarrow ? "narrow" : "split"}`}>
      {!isNarrow && (
        <aside className="list-pane legion-sidebar">
          <div className="legion-sidebar-head">
            <span className="strong sm">Legions</span>
            <span className="mono muted xs">{legions.length}</span>
            <span className="meta-spacer" />
            {canMutate && legions.length > 0 && (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => setShowCreate(true)}
              >
                <PlusIcon size={11} /> New
              </button>
            )}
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
            ) : (
              <div className="task-card-list">
                {legions.map((s) => (
                  <button
                    key={s.legion_id}
                    type="button"
                    className={`task-card legion-card ${selectedId === s.legion_id ? "selected" : ""}`}
                    onClick={() => setSelectedId(s.legion_id)}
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
                      <span className="mono xs muted">{s.progress_pct}%</span>
                    </div>
                    {s.goal && <div className="task-card-snippet">{s.goal}</div>}
                    <div className="task-card-foot">
                      <span className="xs muted">
                        {s.counts.working > 0 ? `${s.counts.working} active` : s.status}
                        {" · "}
                        {s.counts.total} members
                      </span>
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
      )}

      <section className="detail-pane legion-detail-pane">
        {error && <div className="callout err margin-sm">{error}</div>}

        {!overview ? (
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
                  Launch a coordinated multi-agent legion with <code>marshai_legion</code>, or create one directly here.
                </>
              ) : (
                <>
                  Launch a coordinated multi-agent legion with <code>marshai_legion</code> in your host agent to watch live board handoffs and progress here.
                </>
              )}
            </div>
            {canMutate && (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => setShowCreate(true)}
              >
                <PlusIcon size={13} /> New Legion
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Compact Tactical header (~66px total including underline tabs) */}
            <header className="legion-compact-header">
              <div className="legion-compact-row">
                {isNarrow && legions.length > 1 ? (
                  <select
                    className="select xs legion-title-select"
                    value={selectedId ?? ""}
                    onChange={(e) => setSelectedId(e.target.value)}
                    aria-label="Select legion"
                  >
                    {legions.map((s) => (
                      <option key={s.legion_id} value={s.legion_id}>
                        {s.title}
                      </option>
                    ))}
                  </select>
                ) : (
                  <h2 className="legion-title">{overview.legion.title}</h2>
                )}

                <span className="meta-spacer" />

                <div className="legion-head-actions">
                  {canMutate && overview.legion.status === "active" && (
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => void handleFinish()}
                      title="Mark legion finished"
                    >
                      <CheckIcon size={11} /> Finish
                    </button>
                  )}
                  {isNarrow && canMutate && (
                    <button
                      type="button"
                      className="icon-btn ghost xs"
                      onClick={() => setShowCreate(true)}
                      title="New Legion"
                      aria-label="New Legion"
                    >
                      <PlusIcon size={13} />
                    </button>
                  )}
                </div>
              </div>

              <nav className="legion-underline-tabs" role="tablist" aria-label="Legion views">
                {(
                  [
                    { id: "overview", label: "Overview" },
                    {
                      id: "board",
                      label: "Board",
                      count: board?.messages.length ?? overview.counts.messages,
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
            </header>

            <div className="legion-tab-content">
              <div key={tab} className="tab-transition-panel">
                {tab === "overview" && (
                  <LegionOverviewTab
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
                    canMutate={canMutate}
                    nowMs={nowMs}
                    onRefresh={() => refreshAll({ silent: true })}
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
                    legionId={overview.legion.legionId}
                    onToast={onToast}
                  />
                )}
              </div>
            </div>
          </>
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
