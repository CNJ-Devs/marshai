import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChessPieceIcon, ChessPieceTile } from "../chess-pieces";
import { RefTile, useRefControls } from "../context-refs";
import type { LegionHumanIntervention, LegionMember, LegionOverview, LegionPlanStep, LegionStallFinding, LegionViewGroup } from "../types";
import type { LegionActionProps } from "../useLegionAction";
import {
  canMarkWorkerWorkstreamDone,
  copyText,
  formatRelativeAge,
  legionOutcomeChipClass,
  legionOutcomeLabel,
  truthfulProgressPercent,
} from "../utils";
import {
  AlertIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ImageIcon,
  MessageIcon,
  TerminalIcon,
} from "./Icons";
import { TIER_LABELS } from "./HumanDecisionModal";
import type { LiveTaskSummaryMap } from "./LegionView";
import { WargameMatrixSection } from "./WargameMatrixSection";

const STALL_TITLES: Record<LegionStallFinding["kind"], string> = {
  silent_working: "No recent worker activity",
  unanswered_mention: "Mention awaiting a reply",
  no_coordinator_activity: "Coordinator follow-up needed",
  stuck_wait: "Team waiting for assignments",
};

function isPromptNotice(message: LegionOverview["latestMessages"][number]) {
  if (message.kind === "takeover") return true;
  if (message.kind !== "completion") return false;
  if (message.dagEventKey?.startsWith("completion:") && message.mentions.includes("coordinator")) return true;
  // Older completion notices may lack a DAG event key.
  return /waiting[ _-]for[ _-]human|reply here with the requested answer|confirm workspace trust|sign in to the executor/i
    .test(message.text);
}

interface LegionOverviewTabProps extends LegionActionProps {
  overview: LegionOverview;
  isNarrow: boolean;
  onOpenDecision?: (taskId: string) => void;
  nowMs: number;
  liveByTaskId: LiveTaskSummaryMap;
  onJumpToBoard: (channel?: string) => void;
  onJumpToMember: (name: string) => void;
  onJumpToTask: (taskId: string) => void;
}

function DecisionRail({ items, isNarrow, onOpenDecision }: {
  items: LegionHumanIntervention[];
  isNarrow: boolean;
  onOpenDecision?: (taskId: string) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(0);
  const index = Math.min(page, items.length - 1);
  const [edges, setEdges] = useState({ left: false, right: false });

  useLayoutEffect(() => {
    if (page !== index) setPage(index);
    const node = track.current;
    if (isNarrow || !node) return;
    function measure() {
      const { scrollLeft, scrollWidth, clientWidth } = node!;
      setEdges({ left: scrollLeft > 1, right: scrollWidth - clientWidth - scrollLeft > 1 });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.addEventListener("scroll", measure);
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", measure);
    };
  }, [index, isNarrow, items.length, page]);

  function move(direction: number) {
    if (isNarrow) {
      setPage(index + direction);
      return;
    }
    const node = track.current!;
    const stride = node.children.length > 1
      ? node.children[1].getBoundingClientRect().left - node.children[0].getBoundingClientRect().left
      : node.clientWidth;
    node.scrollBy({ left: stride * direction });
  }

  const left = isNarrow ? index > 0 : edges.left;
  const right = isNarrow ? index < items.length - 1 : edges.right;
  return (
    <section className="decision-rail" aria-label="Needs decision">
      <div className="decision-rail-head xs">
        <AlertIcon size={13} />
        <strong>Needs decision</strong>
        {!isNarrow && <span className="chip warn">{items.length}</span>}
        <span className="meta-spacer" />
        {isNarrow && <span className="decision-page" aria-live="polite">{index + 1} / {items.length}</span>}
        <button type="button" className="icon-btn xs ghost" disabled={!left}
          aria-label="Previous decision card" onClick={() => move(-1)}>
          <ChevronLeftIcon size={12} />
        </button>
        <button type="button" className="icon-btn xs ghost" disabled={!right}
          aria-label="Next decision card" onClick={() => move(1)}>
          <ChevronRightIcon size={12} />
        </button>
      </div>
      <div
        ref={track}
        className={isNarrow ? "decision-rail-single" :
          `decision-rail-track${left ? " fade-left" : ""}${right ? " fade-right" : ""}`}
      >
        {(isNarrow ? [items[index]] : items).map((item) => (
          <button
            key={item.taskId} type="button" className="decision-rail-card" aria-haspopup="dialog"
            onClick={() => onOpenDecision?.(item.taskId)}
          >
            <span className="decision-rail-title">
              <span className="chip warn">{TIER_LABELS[item.tier]}</span>
              <strong className="mono truncate">@{item.member}</strong>
            </span>
            <span className="decision-rail-summary">{item.reason || item.remediation.message}</span>
            <span className="decision-cue">Review <ChevronRightIcon size={12} /></span>
          </button>
        ))}
      </div>
    </section>
  );
}

function stepIndicator(status: LegionPlanStep["status"] | "running"): React.ReactNode {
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

function memberProgress(members: LegionMember[]) {
  return {
    total: members.length,
    done: members.filter((m) => m.status === "waiting" && m.taskIds.length > 0).length,
    active: members.filter((m) => m.status === "working").length,
    human: members.filter((m) => m.status === "waiting_for_human").length,
    stopped: members.filter((m) => m.status === "stopped").length,
  };
}

function stepComplete(step: LegionPlanStep) {
  return step.status === "done" || step.status === "skipped";
}

function planProgress(steps: LegionPlanStep[]) {
  if (!steps.length) return null;
  return {
    total: steps.length,
    done: steps.filter(stepComplete).length,
    active: steps.filter((s) => s.status === "in_progress").length,
    stopped: steps.filter((s) => s.status === "blocked").length,
  };
}

export const LegionOverviewTab: React.FC<LegionOverviewTabProps> = ({
  client,
  canMutate,
  onRefresh,
  overview,
  isNarrow,
  onOpenDecision,
  nowMs,
  liveByTaskId,
  onJumpToBoard,
  onJumpToMember,
  onJumpToTask,
  onToast,
}) => {
  const { legion, plan, view, counts, recentScreenshots, stalls, latestMessages } = overview;
  const finished = legion.status === "finished";
  const members = useMemo(() => {
    if (!finished) return overview.members;
    const held = new Set(overview.humanInterventions?.filter(item =>
      item.tier === "deep_takeover" && item.activeTakeover
    ).map(item => item.member));
    return overview.members.map((member): LegionMember => {
      if (member.status === "killed") return member;
      if (held.has(member.name)) return { ...member, status: "waiting_for_human" };
      return member.status === "waiting_for_human" ? { ...member, status: "waiting" } : member;
    });
  }, [finished, overview.members, overview.humanInterventions]);
  const refControls = useRefControls();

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
    const rank: Record<LegionMember["status"], number> = {
      waiting_for_human: -1,
      working: 0,
      stopped: 1,
      waiting: 2,
      killed: 3,
    };
    return members
      .filter((m) => m !== coordinator && m.status !== "killed")
      .sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
  }, [coordinator, members]);

  const selectedMember = crew.find((m) => m.name === filterWho);
  const activeFilter = selectedMember?.name;
  const decisions = overview.humanInterventions?.filter((item) => !activeFilter || item.member === activeFilter);
  const progress = memberProgress(selectedMember ? [selectedMember] : crew);
  const activeCount = members.length ? progress.active : counts.working;
  const stoppedCount = members.length ? progress.stopped : counts.stopped;
  const humanCount = finished || activeFilter ? progress.human : counts.waitingForHuman ?? progress.human;

  const lastPostByAuthor = useMemo(() => {
    const map = new Map<string, string>();
    for (const msg of latestMessages) {
      if (finished && isPromptNotice(msg)) continue;
      const firstLine = (msg.text.split("\n")[0] ?? "")
        .replace(/^(@#?[a-z0-9_-]+[\s,:–—-]*)+/i, "")
        .replace(/^\[(done|checkpoint|stall|quota)\]\s*/i, "")
        .replace(/`([^`]+)`/g, "$1")
        .trim();
      if (firstLine) map.set(msg.author, firstLine);
    }
    return map;
  }, [finished, latestMessages]);

  const liveActivityOf = (m: LegionMember | undefined): string => {
    if (!m) return "";
    const taskId = m.currentTaskId ?? m.lastTaskId;
    const fromTask = taskId ? liveByTaskId[taskId]?.headline : undefined;
    const activity = m.status === "working" && fromTask
      ? fromTask
      : lastPostByAuthor.get(m.name) || fromTask || m.brief;
    return [m.statusNote, activity].filter(Boolean).join(" · ");
  };

  const latestCoordNote = useMemo(() => {
    if (!coordinator) return "";
    return (
      lastPostByAuthor.get(coordinator.name) ||
      `Commanding ${crew.length} workers · ${counts.messages} board updates`
    );
  }, [coordinator, counts.messages, crew.length, lastPostByAuthor]);

  const runningItems = useMemo(() => {
    const rows: Array<{
      key: string;
      title: string;
      owner?: LegionMember;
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
          blocked: step.status === "blocked" || owner?.status === "stopped" || owner?.status === "waiting_for_human",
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

  const planSteps = useMemo(() => {
    const raw = plan?.steps ?? [];
    return activeFilter ? raw.filter((s) => s.owner === activeFilter) : raw;
  }, [activeFilter, plan]);

  const allPlanProgress = useMemo(() => planProgress(plan?.steps ?? []), [plan]);
  const filteredPlanProgress = useMemo(() => planProgress(planSteps), [planSteps]);
  const hasPlan = allPlanProgress !== null;
  const activePlanMetrics = filteredPlanProgress ?? (finished ? allPlanProgress : null);
  const visiblePlanSteps = useMemo(
    () => (finished && filteredPlanProgress === null && hasPlan ? (plan?.steps ?? []) : planSteps),
    [filteredPlanProgress, finished, hasPlan, plan, planSteps]
  );
  const checklist = useMemo(
    () => (finished ? visiblePlanSteps : planSteps.filter(stepComplete)),
    [finished, planSteps, visiblePlanSteps]
  );
  const queuedSteps = useMemo(() => finished ? [] : planSteps.filter((s) => s.status === "pending"), [finished, planSteps]);
  const { total: totalSteps, done: doneCount, active, stopped } = activePlanMetrics ?? {
    ...progress, stopped: progress.stopped + progress.human,
  };
  const allowFullPlanless =
    finished && legion.outcome !== "partial" && legion.outcome !== "cancelled";
  const pctDone = activePlanMetrics
    ? truthfulProgressPercent(doneCount, totalSteps)
    : !activeFilter && typeof overview.progressPct === "number"
      ? overview.progressPct
      : truthfulProgressPercent(doneCount, totalSteps, !finished || allowFullPlanless);
  const pctRun = finished ? 0 : Math.min(100 - pctDone, truthfulProgressPercent(active, totalSteps));
  const pctBlk = finished ? 0 : Math.min(100 - pctDone - pctRun, truthfulProgressPercent(stopped, totalSteps));
  const allowWorkerDone = canMarkWorkerWorkstreamDone(legion, plan);

  // Distinct runtime engines participating in this legion (compact 1-row summary)
  const executorSummary = useMemo(() => {
    const set = new Set<string>();
    for (const m of crew) {
      const raw = m.adapter || m.executor;
      if (raw) set.add(raw.replace(/-readonly$/, ""));
    }
    return [...set].slice(0, 5);
  }, [crew]);

  const threads = useMemo<
    Array<LegionViewGroup & { doneN: number; runN: number; blkN: number; totN: number; canBeDone: boolean; nowLine: string }>
  >(() => {
    const base: LegionViewGroup[] =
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
              const status: LegionViewGroup["status"] = states.some((s) => s === "working")
                ? "active"
                : states.every((s) => s === "waiting" || s === "killed")
                  ? "done"
                  : states.some((s) => s === "stopped" || s === "waiting_for_human")
                    ? "blocked"
                    : "pending";
              return { id: prefix, label: prefix, members: names, status };
            });
          })();

    return base
      .filter((g) => !activeFilter || g.members.includes(activeFilter))
      .map((g) => {
        const names = activeFilter ? [activeFilter] : g.members;
        const gMembers = names
          .map((n) => memberByName.get(n))
          .filter((x): x is LegionMember => Boolean(x));
        const gSteps = planSteps.filter((s) => s.owner && names.includes(s.owner));
        const workerStats = memberProgress(gMembers);
        const group = planProgress(gSteps) ?? { ...workerStats, stopped: workerStats.stopped + workerStats.human };
        const canBeDone = gSteps.length > 0 || allowWorkerDone;
        let status = g.status;
        if (finished) {
          status = canBeDone && group.total > 0 && group.done >= group.total ? "done" : "pending";
        } else if (activeFilter) {
          if (group.active) status = "active";
          else if (group.stopped) status = "blocked";
          else status = group.done === group.total ? "done" : "pending";
        }
        const activeMem = gMembers.find((m) => m.status === "working") ?? gMembers[0];
        const nowLine = liveActivityOf(activeMem);
        return {
          ...g, members: names, status, canBeDone, nowLine,
          doneN: group.done, runN: group.active, blkN: group.stopped, totN: Math.max(1, group.total),
        };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilter, allPlanProgress, allowWorkerDone, crew, finished, lastPostByAuthor, legion.outcome, liveByTaskId, memberByName, planSteps, view]);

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
    <div className="legion-ov-scroll">
      <div className="legion-col">
        {legion.kind === "wargame" && overview.wargame && (
          <WargameMatrixSection
            client={client}
            legionId={legion.legionId}
            wargame={overview.wargame}
            canMutate={canMutate && legion.status === "active"}
            onRefresh={onRefresh}
            onJumpToTask={onJumpToTask}
            onToast={onToast}
          />
        )}
        {/* 1. MarshAI Signature Command Deck (Mission + Horizon Meter + Commander Bar) */}
        <section className="ov-command-deck">
          <div className="deck-head">
            <span className="deck-kicker">{legion.kind === "wargame" ? "Wargame" : "Mission"}</span>
            {executorSummary.length > 0 && (
              <div className="deck-execs" aria-label="Active CLI executors">
                {executorSummary.map((ex) => (
                  <span key={ex} className="deck-exec-pill mono">
                    {ex}
                  </span>
                ))}
              </div>
            )}
            <span className="meta-spacer" />
            <button
              type="button"
              className="metric-link xs"
              onClick={() => onJumpToBoard()}
            >
              <MessageIcon size={11} /> {counts.messages}
            </button>
          </div>

          <div className="deck-goal-title">
            {plan?.goal || view?.goal || legion.goal || legion.title}
          </div>
          {view?.summary && <div className="deck-goal-sub xs">{view.summary}</div>}

          {/* Inline Expandable Horizon Progress Bar */}
          <button
            type="button"
            className={`deck-horizon-btn ${doneOpen ? "open" : ""}`}
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen((v) => !v)}
          >
            <div className="deck-horizon-top">
              <span className="deck-horizon-stat mono">
                <strong>{pctDone}%</strong>
                {(hasPlan || !finished) && (
                  <span className="deck-horizon-frac">
                    {doneCount}/{totalSteps} done
                  </span>
                )}
              </span>
              {finished && (
                <span className={legionOutcomeChipClass(legion.status, legion.outcome)}>
                  {legionOutcomeLabel(legion.status, legion.outcome)}
                </span>
              )}
              <span className="meta-spacer" />
              {!finished && activeCount > 0 && (
                <span className="deck-mini-tag is-live">{activeCount} active</span>
              )}
              {humanCount > 0 && (
                <span className="deck-mini-tag is-warn">{humanCount} waiting for human</span>
              )}
              {!finished && stoppedCount > 0 && (
                <span className="deck-mini-tag is-warn">{stoppedCount} paused</span>
              )}
              <ChevronRightIcon size={12} className={`ov-chev ${doneOpen ? "open" : ""}`} />
            </div>
            <div className="deck-horizon-track" aria-hidden="true">
              {pctDone > 0 && <i className="is-done" style={{ width: `${pctDone}%` }} />}
              {pctRun > 0 && <i className="is-running" style={{ width: `${pctRun}%` }} />}
              {pctBlk > 0 && <i className="is-blocked" style={{ width: `${pctBlk}%` }} />}
            </div>
          </button>

          <div className={`collapse-wrap ${doneOpen ? "open" : ""}`} inert={!doneOpen}>
            <div className="collapse-inner">
              <div className="deck-checklist">
                {doneOpen && !!decisions?.length && (
                  <DecisionRail key={activeFilter} items={decisions} isNarrow={isNarrow} onOpenDecision={onOpenDecision} />
                )}
                {checklist.length === 0 ? (
                  <div className="muted xs">{finished ? "No recorded steps." : "No completed milestones yet."}</div>
                ) : (
                  <ul className="ov-step-list">
                    {checklist.map((step, i) => (
                      <li key={`step-${step.title}-${i}`} className={`ov-step-row${stepComplete(step) ? " is-done" : ""}`}>
                        {finished ? <span className="mono muted xs">{step.status.replaceAll("_", " ")}</span>
                          : stepIndicator(step.status)}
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
                    <div className="ov-kicker">Queued · {queuedSteps.length}</div>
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

          {coordinator && (
            <RefTile
              member={coordinator}
              type="button"
              className="lead-strip deck-lead"
              onClick={() => onJumpToMember(coordinator.name)}
            >
              <ChessPieceTile
                member={{
                  ...coordinator,
                  status: !finished && activeCount > 0 ? "working" : coordinator.status,
                }}
                size="md"
                showStatusDot={false}
              />
              <div className="lead-strip-body">
                <div className="lead-strip-top">
                  <span className="team-lead-name mono truncate">@{coordinator.name}</span>
                  <span className="lead-role-tag">Commander</span>
                  <span className="meta-spacer" />
                  <span className="mono muted xs">
                    {formatRelativeAge(coordinator.lastSeenAt ?? coordinator.updatedAt, nowMs)}
                  </span>
                </div>
                <div className="lead-strip-note xs truncate">{latestCoordNote}</div>
              </div>
            </RefTile>
          )}
        </section>

        {/* 2. Tactical Crew Formation Rail (Clickable Chess Filter) */}
        {crew.length > 0 && (
          <section className="ov-formation">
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
                <span className="crew-mini-name">All ({crew.length})</span>
              </button>

              {crew.map((m) => {
                const isSelected = activeFilter === m.name;
                return (
                  <RefTile
                    key={m.name}
                    member={m}
                    type="button"
                    className={`crew-mini-btn status-${m.status} ${isSelected ? "on" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => setFilterWho((prev) => (prev === m.name ? null : m.name))}
                    title={`Filter by @${m.name} (${m.executor ?? m.adapter ?? "worker"} · ${m.status})`}
                  >
                    <ChessPieceTile member={m} size="md" />
                    <span className="crew-mini-name mono">{m.name}</span>
                  </RefTile>
                );
              })}
            </div>

            {activeFilter && (
              <div className="filter-banner xs">
                <span>
                  Focus: <strong className="mono">@{activeFilter}</strong>
                  {memberByName.get(activeFilter)?.executor && (
                    <span className="muted mono">
                      {" "}
                      ({memberByName.get(activeFilter)!.executor})
                    </span>
                  )}
                </span>
                <span className="meta-spacer" />
                <button
                  type="button"
                  className="link-btn xs"
                  onClick={() => onJumpToMember(activeFilter)}
                >
                  Inspect →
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
        )}

        {/* 3. Compact Collapsible Attention Bar */}
        {!finished && stalls.length > 0 && (
          <section className={`attention-bar ${stallsOpen ? "open" : ""}`}>
            <button
              type="button"
              className="attention-bar-head"
              aria-expanded={stallsOpen}
              title={stalls[0]!.recommendedAction}
              onClick={() => setStallsOpen((v) => !v)}
            >
              <span className="attention-dot" />
              <AlertIcon size={12} className="attention-icon" />
              <span className="attention-summary truncate">
                {stalls.length === 1
                  ? stalls[0]!.message
                  : `${stalls.length} alerts · ${stalls[0]!.message}`}
              </span>
              <ChevronRightIcon size={12} className={`attention-chev ${stallsOpen ? "open" : ""}`} />
            </button>
            <div className={`collapse-wrap ${stallsOpen ? "open" : ""}`} inert={!stallsOpen}>
              <div className="collapse-inner">
                <div className="attention-list">
                  {stalls.map((st, idx) => {
                    const pin = refControls(st);
                    const member = st.member ? memberByName.get(st.member) : undefined;
                    const taskId = st.kind === "silent_working" ? member?.currentTaskId : undefined;
                    const channel = latestMessages.find((m) => m.seq === st.seq)?.channel;
                    return (
                      <div key={`${st.kind}-${st.member ?? idx}-${st.seq ?? 0}`} className="attention-row" {...pin.events}>
                        <div className="attention-row-top">
                          <strong className="xs">{STALL_TITLES[st.kind]}</strong>
                          {st.member && (
                            <button
                              type="button"
                              className="link-btn xs mono truncate"
                              title={`Inspect @${st.member}`}
                              onClick={() => onJumpToMember(st.member!)}
                            >
                              @{st.member}
                            </button>
                          )}
                          <span className="meta-spacer" />
                          {pin.button}
                        </div>
                        <div className="xs">{st.message}</div>
                        {member?.statusNote && (
                          <div className="xs muted truncate" title={member.statusNote}>
                            Expected phase · {member.statusNote}
                          </div>
                        )}
                        <div className="xs muted">
                          {st.recommendedAction}{" "}
                          <button
                            type="button"
                            className="link-btn xs strong"
                            onClick={() => taskId ? onJumpToTask(taskId) : onJumpToBoard(channel)}
                          >
                            {taskId ? "Open log" : "Open board"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* 4. Live Dispatch (Active Workers + Multi-CLI Badges) */}
        {runningItems.length > 0 && legion.status === "active" && (
          <section className="ov-run">
            <div className="ov-run-head">
              <span className="run-ping-dot" aria-hidden="true" />
              <span className="strong sm">Live Dispatch</span>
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
                          title={
                            item.taskId
                              ? `Open live log for @${item.owner.name}`
                              : `Inspect @${item.owner.name}`
                          }
                        >
                          <ChessPieceTile
                            member={item.owner}
                            size="xs"
                            showStatusDot={false}
                            animate={false}
                          />
                          <span className="mono">@{item.owner.name}</span>
                          {item.owner.executor && (
                            <span className="worker-exec-tag mono">{item.owner.executor}</span>
                          )}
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

        {/* 5. Expandable Workstreams */}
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
                    : finished
                      ? "Incomplete"
                      : th.status === "blocked"
                        ? "Attention"
                        : th.status === "active"
                          ? "Moving"
                          : "Queued";
                const donePct =
                  finished && !th.canBeDone ? 0 : truthfulProgressPercent(th.doneN, th.totN);
                const runPct = finished ? 0 : Math.min(100 - donePct, truthfulProgressPercent(th.runN, th.totN));
                const blkPct = finished ? 0 : Math.min(100 - donePct - runPct, truthfulProgressPercent(th.blkN, th.totN));
                const thMembers = th.members
                  .map((n) => memberByName.get(n))
                  .filter((x): x is LegionMember => Boolean(x));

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
                      <span className="mono muted xs">{th.doneN}/{th.totN}</span>
                      <ChevronRightIcon size={12} className={`ov-chev ${isOpen ? "open" : ""}`} />
                    </button>

                    {th.nowLine && !isOpen && (
                      <div className="ov-thread-now xs muted truncate">{th.nowLine}</div>
                    )}

                    <div className={`collapse-wrap ${isOpen ? "open" : ""}`} inert={!isOpen}>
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
                                    {m.executor && (
                                      <span className="deck-exec-pill mono">{m.executor}</span>
                                    )}
                                    <span className={`member-status-label status-${m.status}`}>
                                      {m.status.replaceAll("_", " ")}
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

        {/* 6. Recent Milestones / Screenshots */}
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
                      onClick={async () => {
                        const ok = await copyText(shot.path);
                        onToast(
                          ok ? "Copied screenshot path" : "Copy failed for screenshot path",
                          ok ? "success" : "error"
                        );
                      }}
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
