import React, { useMemo, useState } from "react";
import { ChessPieceIcon, ChessPieceTile } from "../chess-pieces";
import type { SwarmMember, SwarmOverview, SwarmPlanStep, SwarmViewGroup } from "../types";
import { formatRelativeAge } from "../utils";
import {
  AlertIcon,
  CheckIcon,
  ChevronRightIcon,
  ImageIcon,
  MessageIcon,
  TerminalIcon,
} from "./Icons";
import type { LiveTaskSummaryMap } from "./SwarmView";

interface SwarmOverviewTabProps {
  overview: SwarmOverview;
  nowMs: number;
  liveByTaskId: LiveTaskSummaryMap;
  onJumpToBoard: (channel?: string) => void;
  onJumpToMember: (name: string) => void;
  onJumpToTask: (taskId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

function stepIndicator(status: SwarmPlanStep["status"] | "running"): React.ReactNode {
  if (status === "done") {
    return (
      <span className="step-dot is-done" aria-label="done">
        <CheckIcon size={9} />
      </span>
    );
  }
  if (status === "in_progress" || status === "running") {
    return <span className="step-dot is-running" aria-label="running" />;
  }
  if (status === "blocked") {
    return <span className="step-dot is-blocked" aria-label="blocked" />;
  }
  return <span className="step-dot is-pending" aria-label={status} />;
}

function copyText(text: string, label: string, onToast: SwarmOverviewTabProps["onToast"]): void {
  void navigator.clipboard?.writeText(text).then(
    () => onToast(`Copied ${label}`, "success"),
    () => onToast(`Copy failed for ${label}`, "error")
  );
}

/** Tiny 18px multi-segment progress ring modeled on native Swarm's o2-ring. */
const MiniProgressRing: React.FC<{ done: number; running: number; blocked: number; total: number }> = ({
  done,
  running,
  blocked,
  total,
}) => {
  if (total > 0 && done >= total) {
    return (
      <span className="mini-ring-full" aria-hidden="true">
        <CheckIcon size={10} />
      </span>
    );
  }
  const r = 7;
  const c = 2 * Math.PI * r;
  const safeTotal = Math.max(1, total);
  const doneLen = (done / safeTotal) * c;
  const runLen = (running / safeTotal) * c;
  const blkLen = (blocked / safeTotal) * c;
  return (
    <svg className="mini-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r={r} fill="none" strokeWidth="2.2" className="mini-ring-trk" />
      {doneLen > 0 && (
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          strokeWidth="2.2"
          strokeDasharray={`${doneLen} ${c}`}
          strokeDashoffset={0}
          strokeLinecap="round"
          className="mini-ring-seg is-done"
        />
      )}
      {runLen > 0 && (
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          strokeWidth="2.2"
          strokeDasharray={`${runLen} ${c}`}
          strokeDashoffset={-doneLen}
          strokeLinecap="round"
          className="mini-ring-seg is-running"
        />
      )}
      {blkLen > 0 && (
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          strokeWidth="2.2"
          strokeDasharray={`${blkLen} ${c}`}
          strokeDashoffset={-(doneLen + runLen)}
          strokeLinecap="round"
          className="mini-ring-seg is-blocked"
        />
      )}
    </svg>
  );
};

export const SwarmOverviewTab: React.FC<SwarmOverviewTabProps> = ({
  overview,
  nowMs,
  liveByTaskId,
  onJumpToBoard,
  onJumpToMember,
  onJumpToTask,
  onToast,
}) => {
  const { swarm, plan, view, members, counts, recentScreenshots, stalls, latestMessages } = overview;

  const [filterWho, setFilterWho] = useState<string | null>(null);
  const [doneOpen, setDoneOpen] = useState(false);
  const [stallsOpen, setStallsOpen] = useState(false);
  const [openThreads, setOpenThreads] = useState<Record<string, boolean>>({});

  const memberByName = useMemo(() => new Map(members.map((m) => [m.name, m])), [members]);

  const coordinator = useMemo(
    () => members.find((m) => m.role === "coordinator" || m.name === "coordinator") ?? null,
    [members]
  );

  const crew = useMemo(() => {
    const rank: Record<SwarmMember["status"], number> = {
      working: 0,
      stopped: 1,
      waiting: 2,
      killed: 3,
    };
    return members
      .filter((m) => m !== coordinator && m.status !== "killed")
      .sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
  }, [coordinator, members]);

  const activeFilter = filterWho && memberByName.has(filterWho) ? filterWho : null;

  const lastPostByAuthor = useMemo(() => {
    const map = new Map<string, string>();
    for (const msg of latestMessages) {
      const firstLine = (msg.text.split("\n")[0] ?? "")
        .replace(/^(@#?[a-z0-9_-]+[\s,:–—-]*)+/i, "")
        .replace(/^\[(done|checkpoint|stall|quota)\]\s*/i, "")
        .replace(/`([^`]+)`/g, "$1")
        .trim();
      if (firstLine) map.set(msg.author, firstLine);
    }
    return map;
  }, [latestMessages]);

  const liveActivityOf = (m: SwarmMember | undefined): string => {
    if (!m) return "";
    const taskId = m.currentTaskId ?? m.lastTaskId;
    const fromTask = taskId ? liveByTaskId[taskId]?.headline : undefined;
    if (m.status === "working" && fromTask) return fromTask;
    return lastPostByAuthor.get(m.name) || fromTask || m.brief || "";
  };

  const latestCoordNote = useMemo(() => {
    if (!coordinator) return "";
    return (
      lastPostByAuthor.get(coordinator.name) ||
      `Coordinating ${crew.length} workers · ${counts.messages} board updates`
    );
  }, [coordinator, counts.messages, crew.length, lastPostByAuthor]);

  // Build Running Right Now rows (live active tasks / working workers)
  const runningItems = useMemo(() => {
    const rows: Array<{
      key: string;
      title: string;
      owner?: SwarmMember;
      activity: string;
      taskId?: string;
      blocked?: boolean;
    }> = [];
    const coveredOwners = new Set<string>();

    if (plan) {
      for (const step of plan.steps) {
        if (step.status !== "in_progress" && step.status !== "blocked") continue;
        if (activeFilter && step.owner !== activeFilter) continue;
        const owner = step.owner ? memberByName.get(step.owner) : undefined;
        if (owner) coveredOwners.add(owner.name);
        rows.push({
          key: `step-${step.title}`,
          title: step.title,
          owner,
          activity: liveActivityOf(owner),
          taskId: owner?.currentTaskId ?? owner?.lastTaskId,
          blocked: step.status === "blocked" || owner?.status === "stopped",
        });
      }
    }

    for (const m of members) {
      if (m === coordinator || coveredOwners.has(m.name)) continue;
      if (m.status !== "working") continue;
      if (activeFilter && m.name !== activeFilter) continue;
      rows.push({
        key: `member-${m.name}`,
        title: m.slice || m.brief || `Active work by @${m.name}`,
        owner: m,
        activity: liveActivityOf(m),
        taskId: m.currentTaskId ?? m.lastTaskId,
      });
    }
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilter, coordinator, lastPostByAuthor, liveByTaskId, memberByName, members, plan]);

  // Plan progress totals (filtered if a crew piece is selected)
  const planSteps = useMemo(() => {
    const raw = plan?.steps ?? [];
    return activeFilter ? raw.filter((s) => s.owner === activeFilter) : raw;
  }, [activeFilter, plan]);

  const doneSteps = useMemo(
    () => planSteps.filter((s) => s.status === "done" || s.status === "skipped"),
    [planSteps]
  );
  const queuedSteps = useMemo(() => planSteps.filter((s) => s.status === "pending"), [planSteps]);
  const inProgressCount = planSteps.filter((s) => s.status === "in_progress").length;
  const blockedCount = planSteps.filter((s) => s.status === "blocked").length;
  const totalSteps = planSteps.length || Math.max(1, crew.length);
  const doneCount = planSteps.length > 0 ? doneSteps.length : counts.doneCount;
  const filteredStoppedCount = activeFilter
    ? memberByName.get(activeFilter)?.status === "stopped"
      ? 1
      : 0
    : counts.stopped;

  // Workstream threads
  const threads = useMemo<
    Array<SwarmViewGroup & { doneN: number; runN: number; blkN: number; totN: number; nowLine: string }>
  >(() => {
    const base: SwarmViewGroup[] =
      view && view.groups.length > 0
        ? view.groups
        : (() => {
            const buckets = new Map<string, string[]>();
            for (const w of crew) {
              const prefix = w.name.replace(/-\d+$/, "");
              const list = buckets.get(prefix) ?? [];
              list.push(w.name);
              buckets.set(prefix, list);
            }
            return [...buckets.entries()].map(([prefix, names]) => {
              const states = names.map((n) => memberByName.get(n)?.status);
              const status: SwarmViewGroup["status"] = states.some((s) => s === "working")
                ? "active"
                : states.every((s) => s === "waiting" || s === "killed")
                  ? "done"
                  : states.some((s) => s === "stopped")
                    ? "blocked"
                    : "pending";
              return { id: prefix, label: prefix, members: names, status };
            });
          })();

    return base
      .filter((g) => !activeFilter || g.members.includes(activeFilter))
      .map((g) => {
        const gMembers = g.members
          .map((n) => memberByName.get(n))
          .filter((x): x is SwarmMember => Boolean(x));
        const gSteps = (plan?.steps ?? []).filter((s) => s.owner && g.members.includes(s.owner));
        const totN = gSteps.length > 0 ? gSteps.length : Math.max(1, gMembers.length);
        const doneN =
          gSteps.length > 0
            ? gSteps.filter((s) => s.status === "done" || s.status === "skipped").length
            : gMembers.filter((m) => m.status === "waiting" && m.taskIds.length > 0).length;
        const runN =
          gSteps.length > 0
            ? gSteps.filter((s) => s.status === "in_progress").length
            : gMembers.filter((m) => m.status === "working").length;
        const blkN =
          gSteps.length > 0
            ? gSteps.filter((s) => s.status === "blocked").length
            : gMembers.filter((m) => m.status === "stopped").length;
        const activeMem = gMembers.find((m) => m.status === "working") ?? gMembers[0];
        const nowLine = liveActivityOf(activeMem);
        return { ...g, doneN, runN, blkN, totN, nowLine };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilter, crew, lastPostByAuthor, liveByTaskId, memberByName, plan, view]);

  const milestones = useMemo(
    () =>
      [...latestMessages]
        .reverse()
        .filter((m) => m.tags.length > 0 || m.screenshots.length > 0)
        .filter((m) => !activeFilter || m.author === activeFilter)
        .slice(0, 4),
    [activeFilter, latestMessages]
  );

  const toggleThread = (id: string) => {
    setOpenThreads((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="swarm-ov-scroll">
      <div className="swarm-col">
        {/* 1. Compact Goal Card (Swarm .o2-goal density) */}
        <section className="ov-goal">
          <div className="ov-goal-head">
            <span className="ov-kicker">Goal</span>
            <span className="meta-spacer" />
            <button
              type="button"
              className="metric-link xs"
              onClick={() => onJumpToBoard()}
            >
              <MessageIcon size={11} /> {counts.messages} posts
            </button>
          </div>
          <div className="ov-goal-title">
            {plan?.goal || view?.goal || swarm.goal || swarm.title}
          </div>
          {view?.summary && <div className="ov-goal-sub muted xs">{view.summary}</div>}
        </section>

        {/* 2. Living Command & Crew Strip (兵将棋阵 up top — clickable filter!) */}
        <section className="ov-formation">
          {coordinator && (
            <button
              type="button"
              className="lead-strip"
              onClick={() => onJumpToMember(coordinator.name)}
            >
              <ChessPieceTile
                member={{
                  ...coordinator,
                  status: counts.working > 0 ? "working" : coordinator.status,
                }}
                size="md"
                showStatusDot={false}
              />
              <div className="lead-strip-body">
                <div className="lead-strip-top">
                  <span className="team-lead-name mono">@{coordinator.name}</span>
                  <span className="lead-role-tag">Commander</span>
                  <span className="meta-spacer" />
                  <span className="mono muted xs">
                    {formatRelativeAge(coordinator.lastSeenAt ?? coordinator.updatedAt, nowMs)}
                  </span>
                </div>
                <div className="lead-strip-note xs muted truncate">{latestCoordNote}</div>
              </div>
            </button>
          )}

          {crew.length > 0 && (
            <div className="crew-filter-row" role="group" aria-label="Filter overview by worker">
              <button
                type="button"
                className={`crew-mini-btn ${!activeFilter ? "on" : ""}`}
                aria-pressed={!activeFilter}
                onClick={() => setFilterWho(null)}
                title="Show all workers"
              >
                <span className="piece-tile size-md all-tile" aria-hidden="true">
                  <span className="all-trio">
                    <ChessPieceIcon kind="queen" size={11} />
                    <ChessPieceIcon kind="rook" size={11} />
                    <ChessPieceIcon kind="knight" size={11} />
                  </span>
                </span>
                <span className="crew-mini-name">All</span>
              </button>

              {crew.map((m) => {
                const isSelected = activeFilter === m.name;
                return (
                  <button
                    key={m.name}
                    type="button"
                    className={`crew-mini-btn status-${m.status} ${isSelected ? "on" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => setFilterWho((prev) => (prev === m.name ? null : m.name))}
                    title={`Filter by @${m.name} (${m.status})`}
                  >
                    <ChessPieceTile member={m} size="md" />
                    <span className="crew-mini-name mono">{m.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {activeFilter && (
            <div className="filter-banner xs">
              <span className="muted">
                Filtered to <strong className="mono">@{activeFilter}</strong>
              </span>
              <span className="meta-spacer" />
              <button
                type="button"
                className="link-btn xs"
                onClick={() => onJumpToMember(activeFilter)}
              >
                Open member →
              </button>
              <button
                type="button"
                className="link-btn xs muted"
                onClick={() => setFilterWho(null)}
              >
                Clear
              </button>
            </div>
          )}
        </section>

        {/* 3. Compact Collapsible Attention Bar */}
        {stalls.length > 0 && (
          <section className={`attention-bar ${stallsOpen ? "open" : ""}`}>
            <button
              type="button"
              className="attention-bar-head"
              aria-expanded={stallsOpen}
              onClick={() => setStallsOpen((v) => !v)}
            >
              <span className="attention-dot" />
              <AlertIcon size={12} className="attention-icon" />
              <span className="attention-summary truncate">
                {stalls.length === 1
                  ? stalls[0]!.message
                  : `${stalls.length} attention items · ${stalls[0]!.message}`}
              </span>
              <ChevronRightIcon size={12} className={`attention-chev ${stallsOpen ? "open" : ""}`} />
            </button>
            <div className={`collapse-wrap ${stallsOpen ? "open" : ""}`}>
              <div className="collapse-inner">
                <div className="attention-list">
                  {stalls.map((st, idx) => (
                    <div key={`${st.kind}-${st.member ?? idx}-${st.seq ?? 0}`} className="attention-row">
                      <div className="attention-row-top">
                        {st.member && (
                          <button
                            type="button"
                            className="link-btn xs mono strong"
                            onClick={() => onJumpToMember(st.member!)}
                          >
                            @{st.member}
                          </button>
                        )}
                        <span className="xs muted mono">{st.kind.replace(/_/g, " ")}</span>
                      </div>
                      <div className="xs">{st.message}</div>
                      <div className="xs muted">{st.recommendedAction}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* 4. Running Right Now (Swarm .o2-run with live spinning rings + shimmer text!) */}
        {runningItems.length > 0 && swarm.status === "active" && (
          <section className="ov-run">
            <div className="ov-run-head">
              <span className="run-ping-dot" aria-hidden="true" />
              <span className="strong sm">Running</span>
              <span className="mono muted xs">{runningItems.length}</span>
              <span className="meta-spacer" />
              <span className="ov-phase-pill mono">
                {doneCount}/{totalSteps} done
              </span>
            </div>

            <ul className="ov-run-list">
              {runningItems.map((item) => (
                <li key={item.key} className="ov-run-row">
                  <span className="ov-run-icon">
                    {stepIndicator(item.blocked ? "blocked" : "running")}
                  </span>
                  <div className="ov-run-main">
                    <div className="ov-run-top">
                      <span className="ov-run-title">{item.title}</span>
                      {item.owner && (
                        <button
                          type="button"
                          className="worker-mini-chip"
                          onClick={() =>
                            item.taskId
                              ? onJumpToTask(item.taskId)
                              : onJumpToMember(item.owner!.name)
                          }
                          title={item.taskId ? `Open live log for @${item.owner.name}` : `Inspect @${item.owner.name}`}
                        >
                          <ChessPieceTile
                            member={item.owner}
                            size="xs"
                            showStatusDot={false}
                            animate={false}
                          />
                          <span className="mono">@{item.owner.name}</span>
                        </button>
                      )}
                    </div>
                    {item.activity && (
                      <div
                        className={`ov-run-note xs truncate ${item.blocked ? "warn" : "live-shimmer-text"}`}
                        title={item.activity}
                      >
                        {item.activity}
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 5. Compact 1-Row Expandable Progress Bar (Swarm .o2-prog!) */}
        <section className={`ov-prog ${doneOpen ? "open" : ""}`}>
          <button
            type="button"
            className="ov-prog-head"
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen((v) => !v)}
          >
            <MiniProgressRing
              done={doneCount}
              running={inProgressCount || counts.working}
              blocked={blockedCount || counts.stopped}
              total={totalSteps}
            />
            <span className="ov-prog-text">
              <strong>
                {doneCount} of {totalSteps}
              </strong>{" "}
              tasks done
            </span>
            <span className="meta-spacer" />
            <span className="ov-prog-chips">
              {filteredStoppedCount > 0 && (
                <span className="ov-pchip warn">
                  <i />
                  {filteredStoppedCount} stopped
                </span>
              )}
              {threads.filter((t) => t.status !== "done").length > 0 && (
                <span className="ov-pchip">
                  {threads.filter((t) => t.status !== "done").length} open
                </span>
              )}
              <ChevronRightIcon size={12} className={`ov-chev ${doneOpen ? "open" : ""}`} />
            </span>
          </button>

          <div className={`collapse-wrap ${doneOpen ? "open" : ""}`}>
            <div className="collapse-inner">
              <div className="ov-prog-body">
                {doneSteps.length === 0 ? (
                  <div className="muted xs">No completed tasks yet.</div>
                ) : (
                  <ul className="ov-step-list">
                    {doneSteps.map((step, i) => (
                      <li key={`done-${step.title}-${i}`} className="ov-step-row is-done">
                        {stepIndicator(step.status)}
                        <span className="ov-step-title">{step.title}</span>
                        {step.owner && (
                          <button
                            type="button"
                            className="owner-link mono xs"
                            onClick={() => onJumpToMember(step.owner!)}
                          >
                            @{step.owner}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {queuedSteps.length > 0 && (
                  <div className="ov-queued-sub">
                    <div className="ov-kicker">Up next · {queuedSteps.length}</div>
                    <ul className="ov-step-list">
                      {queuedSteps.map((step, i) => (
                        <li key={`q-${step.title}-${i}`} className="ov-step-row">
                          {stepIndicator(step.status)}
                          <span className="ov-step-title">{step.title}</span>
                          {step.owner && (
                            <button
                              type="button"
                              className="owner-link mono xs"
                              onClick={() => onJumpToMember(step.owner!)}
                            >
                              @{step.owner}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* 6. Compact Expandable Workstream Threads (Swarm .o2-threads!) */}
        {threads.length > 0 && (
          <section className="ov-threads">
            <div className="ov-section-h">
              <span>Workstreams</span>
              <span className="mono muted xs">{threads.length}</span>
            </div>

            <div className="ov-thread-list">
              {threads.map((th) => {
                const isOpen = !!openThreads[th.id];
                const stateLabel =
                  th.status === "done"
                    ? "Done"
                    : th.status === "blocked"
                      ? "Attention"
                      : th.status === "active"
                        ? "Moving"
                        : "Queued";
                const donePct = (th.doneN / th.totN) * 100;
                const runPct = (th.runN / th.totN) * 100;
                const blkPct = (th.blkN / th.totN) * 100;
                const thMembers = th.members
                  .map((n) => memberByName.get(n))
                  .filter((x): x is SwarmMember => Boolean(x));

                return (
                  <div
                    key={th.id}
                    className={`ov-thread status-${th.status} ${isOpen ? "open" : ""}`}
                  >
                    <button
                      type="button"
                      className="ov-thread-head"
                      aria-expanded={isOpen}
                      onClick={() => toggleThread(th.id)}
                    >
                      <span className={`ov-thd status-${th.status}`} />
                      <span className="ov-thread-title truncate">{th.label}</span>
                      <span className={`ov-thread-state status-${th.status}`}>{stateLabel}</span>
                      <span className="meta-spacer" />
                      <span className="ov-mbar" aria-hidden="true">
                        {donePct > 0 && <i className="is-done" style={{ width: `${donePct}%` }} />}
                        {runPct > 0 && <i className="is-running" style={{ width: `${runPct}%` }} />}
                        {blkPct > 0 && <i className="is-blocked" style={{ width: `${blkPct}%` }} />}
                      </span>
                      <span className="mono muted xs">
                        {th.doneN}/{th.totN}
                      </span>
                      <ChevronRightIcon size={12} className={`ov-chev ${isOpen ? "open" : ""}`} />
                    </button>

                    {th.nowLine && !isOpen && (
                      <div className="ov-thread-now xs muted truncate">{th.nowLine}</div>
                    )}

                    <div className={`collapse-wrap ${isOpen ? "open" : ""}`}>
                      <div className="collapse-inner">
                        <div className="ov-thread-body">
                          {thMembers.map((m) => {
                            const act = liveActivityOf(m);
                            const tid = m.currentTaskId ?? m.lastTaskId;
                            return (
                              <div key={m.name} className="ov-thread-member">
                                <ChessPieceTile member={m} size="sm" showStatusDot={true} />
                                <div className="ov-tm-main">
                                  <div className="ov-tm-top">
                                    <button
                                      type="button"
                                      className="link-btn mono xs strong"
                                      onClick={() => onJumpToMember(m.name)}
                                    >
                                      @{m.name}
                                    </button>
                                    <span className={`member-status-label status-${m.status}`}>
                                      {m.status}
                                    </span>
                                    <span className="meta-spacer" />
                                    {tid && (
                                      <button
                                        type="button"
                                        className="link-btn xs muted inline-flex-gap"
                                        onClick={() => onJumpToTask(tid)}
                                      >
                                        <TerminalIcon size={10} /> log
                                      </button>
                                    )}
                                  </div>
                                  {act && (
                                    <div
                                      className={`xs truncate ${m.status === "working" ? "live-shimmer-text" : "muted"}`}
                                    >
                                      {act}
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 7. Compact Milestones / Screenshots (only if present) */}
        {(recentScreenshots.length > 0 || milestones.length > 0) && (
          <section className="ov-milestones">
            <div className="ov-section-h">
              <span>Recent milestones</span>
              <span className="meta-spacer" />
              <button type="button" className="link-btn xs" onClick={() => onJumpToBoard()}>
                Board →
              </button>
            </div>

            {recentScreenshots.length > 0 && (
              <div className="screenshot-reel compact">
                {recentScreenshots.map((shot, idx) => (
                  <div key={`${shot.path}-${idx}`} className="shot-row">
                    <ImageIcon size={13} className="muted" />
                    <span className="xs truncate">{shot.caption || shot.path.split(/[\\/]/).pop()}</span>
                    <span className="meta-spacer" />
                    <button
                      type="button"
                      className="link-btn xs"
                      onClick={() => copyText(shot.path, "screenshot path", onToast)}
                    >
                      Copy
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="milestone-list compact">
              {milestones.map((m) => (
                <div key={m.seq} className="milestone-item compact">
                  <span className="mono muted xs">#{m.seq}</span>
                  <span className="mono xs strong">@{m.author}</span>
                  {m.tags.map((t) => (
                    <span
                      key={t}
                      className={`milestone-tag xs ${t === "done" ? "ok" : t === "stall" || t === "quota" ? "err" : "warn"}`}
                    >
                      {t}
                    </span>
                  ))}
                  <span className="milestone-text truncate xs muted">{m.text.split("\n")[0]}</span>
                  <span className="mono muted xs">{formatRelativeAge(m.timestamp, nowMs)}</span>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
