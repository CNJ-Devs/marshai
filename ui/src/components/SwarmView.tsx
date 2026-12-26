import React, { useCallback, useEffect, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type {
  DashboardSwarmBoardResponse,
  DashboardSwarmListItem,
  SwarmOverview,
} from "../types";
import { formatRelativeAge } from "../utils";
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  CodeIcon,
  HexagonIcon,
  LayoutIcon,
  MessageIcon,
  NetworkIcon,
  PlusIcon,
  RefreshIcon,
  UsersIcon,
} from "./Icons";
import { SwarmBoardTab } from "./SwarmBoardTab";
import { SwarmGraphTab } from "./SwarmGraphTab";
import { SwarmMembersTab } from "./SwarmMembersTab";
import { SwarmOverviewTab } from "./SwarmOverviewTab";
import { SwarmRawTab } from "./SwarmRawTab";

type SwarmTab = "overview" | "board" | "members" | "graph" | "raw";

interface SwarmViewProps {
  client: DashboardClient;
  initialSwarmId?: string | null;
  isNarrow: boolean;
  nowMs: number;
  onJumpToTask: (taskId: string) => void;
  onSwarmsMeta?: (activeCount: number, workingCount: number) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export const SwarmView: React.FC<SwarmViewProps> = ({
  client,
  initialSwarmId,
  isNarrow,
  nowMs,
  onJumpToTask,
  onSwarmsMeta,
  onToast,
}) => {
  const [swarms, setSwarms] = useState<DashboardSwarmListItem[]>([]);
  const [canMutate, setCanMutate] = useState(client.capabilities.canMutateSwarms);
  const [selectedId, setSelectedId] = useState<string | null>(initialSwarmId ?? null);
  const [tab, setTab] = useState<SwarmTab>("overview");
  const [overview, setOverview] = useState<SwarmOverview | null>(null);
  const [board, setBoard] = useState<DashboardSwarmBoardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [boardChannel, setBoardChannel] = useState<string | undefined>(undefined);
  const [composerPrefill, setComposerPrefill] = useState<string | undefined>(undefined);
  const [highlightedMember, setHighlightedMember] = useState<string | null>(null);

  // Create swarm modal
  const [showCreate, setShowCreate] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [newCwd, setNewCwd] = useState("");
  const [creating, setCreating] = useState(false);

  const inFlightRef = useRef(false);

  const refreshAll = useCallback(
    async (opts?: { silent?: boolean; forceSwarmId?: string }) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      if (!opts?.silent) setRefreshing(true);
      try {
        const listRes = await client.listSwarms(50);
        setSwarms(listRes.swarms);
        setCanMutate(listRes.can_mutate_swarms);
        const activeCount = listRes.swarms.filter((s) => s.status === "active").length;
        const workingCount = listRes.swarms.reduce((acc, s) => acc + s.counts.working, 0);
        onSwarmsMeta?.(activeCount, workingCount);

        const targetId =
          opts?.forceSwarmId ??
          (selectedId && listRes.swarms.some((s) => s.swarm_id === selectedId)
            ? selectedId
            : listRes.swarms[0]?.swarm_id ?? null);

        if (targetId !== selectedId) {
          setSelectedId(targetId);
        }

        if (targetId) {
          const [ovRes, bdRes] = await Promise.all([
            client.getSwarmOverview(targetId),
            client.getSwarmBoard({ swarmId: targetId, limit: 300 }),
          ]);
          setOverview(ovRes);
          setBoard(bdRes);
        } else {
          setOverview(null);
          setBoard(null);
        }
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        inFlightRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [client, onSwarmsMeta, selectedId]
  );

  useEffect(() => {
    void refreshAll({ forceSwarmId: initialSwarmId ?? undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, initialSwarmId]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void Promise.all([
      client.getSwarmOverview(selectedId),
      client.getSwarmBoard({ swarmId: selectedId, limit: 300 }),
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

  // Adaptive polling: 2.5s when any worker working, 10s otherwise
  const hasWorking = swarms.some((s) => s.counts.working > 0);
  useEffect(() => {
    const ms = hasWorking ? 2500 : 10000;
    const t = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refreshAll({ silent: true });
    }, ms);
    return () => window.clearInterval(t);
  }, [hasWorking, refreshAll]);

  const handleCreateSwarm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newCwd.trim() || creating) return;
    setCreating(true);
    try {
      const res = (await client.runSwarmAction({
        action: "create",
        title: newTitle.trim(),
        goal: newGoal.trim() || undefined,
        cwd: newCwd.trim(),
      })) as { swarm?: { swarmId: string } };
      setShowCreate(false);
      setNewTitle("");
      setNewGoal("");
      setNewCwd("");
      onToast("Swarm created", "success");
      await refreshAll({ forceSwarmId: res.swarm?.swarmId });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCreating(false);
    }
  };

  const handleFinish = async () => {
    if (!selectedId) return;
    try {
      await client.runSwarmAction({
        action: "finish",
        swarm_id: selectedId,
        summary: "Marked finished from MarshAI dashboard",
      });
      onToast("Swarm marked finished", "success");
      await refreshAll({ silent: true });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  return (
    <main className={`workspace swarm-workspace ${isNarrow ? "narrow" : "split"}`}>
      {!isNarrow && (
        <aside className="list-pane swarm-sidebar">
          <div className="swarm-sidebar-head">
            <span className="strong sm">Swarms</span>
            <span className="chip xs subtle mono">{swarms.length}</span>
            <span className="meta-spacer" />
            {canMutate && (
              <button
                type="button"
                className="btn xs primary"
                onClick={() => setShowCreate(true)}
              >
                <PlusIcon size={12} /> New
              </button>
            )}
          </div>

          <div className="task-list-scroll">
            {loading && swarms.length === 0 ? (
              <div className="panel-loading">
                <span className="spinner-xs" /> Loading swarms…
              </div>
            ) : swarms.length === 0 ? (
              <div className="empty-state">
                <HexagonIcon size={24} />
                <div>No swarms yet.</div>
                {canMutate && (
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={() => setShowCreate(true)}
                  >
                    <PlusIcon size={12} /> Create Swarm
                  </button>
                )}
              </div>
            ) : (
              <div className="task-card-list">
                {swarms.map((s) => (
                  <button
                    key={s.swarm_id}
                    type="button"
                    className={`task-card swarm-card ${selectedId === s.swarm_id ? "selected" : ""}`}
                    onClick={() => setSelectedId(s.swarm_id)}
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
                                  : "var(--marsh-accent)",
                          }}
                        />
                        <span className="task-card-title">{s.title}</span>
                      </div>
                      <span className="mono xs muted">{s.progress_pct}%</span>
                    </div>
                    {s.goal && <div className="task-card-snippet">{s.goal}</div>}
                    <div className="task-card-badges">
                      <span className={`chip xs ${s.counts.working > 0 ? "running" : s.status === "finished" ? "ok" : "subtle"}`}>
                        {s.counts.working > 0 ? `${s.counts.working} working` : s.status}
                      </span>
                      <span className="chip xs subtle mono">{s.counts.total}w</span>
                      <span className="chip xs subtle mono">{s.counts.messages}m</span>
                      {s.stalls_count > 0 && (
                        <span className="chip xs warn">
                          <AlertIcon size={10} /> {s.stalls_count}
                        </span>
                      )}
                    </div>
                    <div className="task-card-foot">
                      <span className="muted xs truncate">{s.cwd_name}</span>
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

      <section className="detail-pane swarm-detail-pane">
        {error && <div className="callout err margin-sm">{error}</div>}

        {!overview ? (
          <div className="detail-empty">
            <HexagonIcon size={32} />
            <div className="detail-empty-title">
              {loading ? "Loading Super-Swarm…" : "No active swarm selected"}
            </div>
            <div className="muted sm">
              Launch a multi-agent swarm with <code>marshai_swarm</code> or click New Swarm.
            </div>
            {canMutate && (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => setShowCreate(true)}
              >
                <PlusIcon size={13} /> New Swarm
              </button>
            )}
          </div>
        ) : (
          <>
            <header className="detail-header swarm-header">
              <div className="detail-nav-row">
                <div className="detail-nav-left">
                  {isNarrow && swarms.length > 0 ? (
                    <select
                      className="select xs"
                      value={selectedId ?? ""}
                      onChange={(e) => setSelectedId(e.target.value)}
                      aria-label="Select swarm"
                    >
                      {swarms.map((s) => (
                        <option key={s.swarm_id} value={s.swarm_id}>
                          {s.title}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <h2 className="swarm-title">{overview.swarm.title}</h2>
                  )}
                  <span
                    className={`live-indicator ${overview.counts.working > 0 ? "active" : "idle"}`}
                  >
                    <span
                      className={`ind-dot ${overview.counts.working > 0 ? "pulse" : ""}`}
                    />
                    {overview.counts.working > 0
                      ? `${overview.counts.working} live`
                      : overview.swarm.status}
                  </span>
                </div>
                <div className="detail-nav-right">
                  {!isNarrow && canMutate && overview.swarm.status === "active" && (
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => void handleFinish()}
                    >
                      <CheckIcon size={12} /> Finish
                    </button>
                  )}
                  {isNarrow && canMutate && (
                    <button
                      type="button"
                      className="icon-btn primary xs"
                      onClick={() => setShowCreate(true)}
                      title="New Swarm"
                    >
                      <PlusIcon size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn ghost xs"
                    onClick={() => void refreshAll()}
                    title="Refresh swarm"
                  >
                    <RefreshIcon size={13} className={refreshing ? "spin" : ""} />
                  </button>
                </div>
              </div>

              <div className="detail-tabs swarm-tabs">
                {(
                  [
                    { id: "overview", label: "Overview", icon: <LayoutIcon size={12} /> },
                    {
                      id: "board",
                      label: "Board",
                      icon: <MessageIcon size={12} />,
                      count: board?.messages.length ?? overview.counts.messages,
                    },
                    {
                      id: "members",
                      label: "Members",
                      icon: <UsersIcon size={12} />,
                      count: overview.members.length,
                    },
                    { id: "graph", label: "Chess", icon: <NetworkIcon size={12} /> },
                    { id: "raw", label: "Raw", icon: <CodeIcon size={12} /> },
                  ] as Array<{ id: SwarmTab; label: string; icon: React.ReactNode; count?: number }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`tab-btn ${tab === item.id ? "active" : ""}`}
                    onClick={() => setTab(item.id)}
                  >
                    {item.icon}
                    <span>{item.label}</span>
                    {item.count !== undefined && <span className="chip-count">{item.count}</span>}
                  </button>
                ))}
              </div>
            </header>

            <div className="swarm-tab-content">
              {tab === "overview" && (
                <SwarmOverviewTab
                  overview={overview}
                  nowMs={nowMs}
                  canFinish={isNarrow && canMutate}
                  onFinish={() => void handleFinish()}
                  onJumpToBoard={(ch) => {
                    setBoardChannel(ch);
                    setTab("board");
                  }}
                  onJumpToMember={(name) => {
                    setHighlightedMember(name);
                    setTab("members");
                  }}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "board" && (
                <SwarmBoardTab
                  client={client}
                  swarmId={overview.swarm.swarmId}
                  channels={board?.channels ?? overview.swarm.channels}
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
                <SwarmMembersTab
                  client={client}
                  swarmId={overview.swarm.swarmId}
                  members={overview.members}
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
                <SwarmGraphTab
                  members={overview.members}
                  messages={board?.messages ?? overview.latestMessages}
                  onToast={onToast}
                />
              )}
              {tab === "raw" && (
                <SwarmRawTab
                  client={client}
                  swarmId={overview.swarm.swarmId}
                  onToast={onToast}
                />
              )}
            </div>
          </>
        )}
      </section>

      {showCreate && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Create Swarm">
          <form className="modal-card" onSubmit={(e) => void handleCreateSwarm(e)}>
            <div className="modal-head">
              <div className="strong">New Super-Swarm</div>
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
                  placeholder="Observable outcome for the swarm…"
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
                {creating ? "Creating…" : "Create Swarm"}
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
};
