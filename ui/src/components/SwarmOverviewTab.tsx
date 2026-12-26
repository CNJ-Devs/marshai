import React, { useMemo, useState } from "react";
import { ChessPieceTile } from "../chess-pieces";
import type { SwarmOverview, SwarmPlanStep, SwarmViewGroup } from "../types";
import { formatRelativeAge } from "../utils";
import {
  AlertIcon,
  CheckIcon,
  ChevronRightIcon,
  ImageIcon,
  MessageIcon,
  UsersIcon,
} from "./Icons";

interface SwarmOverviewTabProps {
  overview: SwarmOverview;
  nowMs: number;
  canFinish?: boolean;
  onFinish?: () => void;
  onJumpToBoard: (channel?: string) => void;
  onJumpToMember: (name: string) => void;
  onJumpToTask: (taskId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

function stepIndicator(status: SwarmPlanStep["status"]): React.ReactNode {
  if (status === "done") {
    return (
      <span className="step-dot is-done" aria-label="done">
        <CheckIcon size={9} />
      </span>
    );
  }
  if (status === "in_progress") {
    return <span className="step-dot is-running" aria-label="in progress" />;
  }
  if (status === "blocked") {
    return <span className="step-dot is-blocked" aria-label="blocked" />;
  }
  return <span className="step-dot is-pending" aria-label={status} />;
}

function groupToneClass(status: SwarmViewGroup["status"]): string {
  switch (status) {
    case "done":
      return "is-done";
    case "active":
      return "is-running";
    case "blocked":
      return "is-blocked";
    default:
      return "is-pending";
  }
}

function copyText(text: string, label: string, onToast: SwarmOverviewTabProps["onToast"]): void {
  void navigator.clipboard?.writeText(text).then(
    () => onToast(`Copied ${label}`, "success"),
    () => onToast(`Copy failed for ${label}`, "error")
  );
}

export const SwarmOverviewTab: React.FC<SwarmOverviewTabProps> = ({
  overview,
  nowMs,
  canFinish,
  onFinish,
  onJumpToBoard,
  onJumpToMember,
  onJumpToTask,
  onToast,
}) => {
  const { swarm, plan, view, members, counts, progressPct, recentScreenshots, stalls, latestMessages } =
    overview;
  const [stallsExpanded, setStallsExpanded] = useState(false);

  const isRunning = counts.working > 0 && swarm.status === "active";
  const ringSize = 62;
  const strokeW = 5.5;
  const r = (ringSize - strokeW) / 2;
  const circ = 2 * Math.PI * r;
  const clampedPct = Math.max(0, Math.min(100, progressPct));
  const dashOffset = circ - (clampedPct / 100) * circ;

  const coordinator = useMemo(
    () => members.find((m) => m.role === "coordinator" || m.name === "coordinator") ?? null,
    [members]
  );
  const crew = useMemo(
    () => members.filter((m) => m !== coordinator),
    [coordinator, members]
  );

  const latestCoordNote = useMemo(() => {
    if (!coordinator) return "";
    const msg = [...latestMessages].reverse().find((m) => m.author === coordinator.name);
    if (msg) return msg.text.split("\n")[0] ?? "";
    return `Coordinating ${crew.length} workers · ${counts.messages} board updates`;
  }, [coordinator, counts.messages, crew.length, latestMessages]);

  const derivedGroups = useMemo<SwarmViewGroup[]>(() => {
    if (view && view.groups.length > 0) return view.groups;
    const workers = members.filter((m) => m.role !== "coordinator");
    if (workers.length === 0) return [];
    const buckets = new Map<string, string[]>();
    for (const w of workers) {
      const prefix = w.name.replace(/-\d+$/, "");
      const list = buckets.get(prefix) ?? [];
      list.push(w.name);
      buckets.set(prefix, list);
    }
    const memberMap = new Map(members.map((m) => [m.name, m]));
    return [...buckets.entries()].map(([prefix, names]) => {
      const states = names.map((n) => memberMap.get(n)?.status);
      const status: SwarmViewGroup["status"] = states.some((s) => s === "working")
        ? "active"
        : states.every((s) => s === "waiting" || s === "killed")
          ? "done"
          : states.some((s) => s === "stopped")
            ? "blocked"
            : "pending";
      return { id: prefix, label: prefix, members: names, status };
    });
  }, [members, view]);

  const milestones = useMemo(
    () =>
      [...latestMessages]
        .reverse()
        .filter((m) => m.tags.length > 0 || m.screenshots.length > 0)
        .slice(0, 6),
    [latestMessages]
  );

  const memberByName = useMemo(() => new Map(members.map((m) => [m.name, m])), [members]);
  const doneSteps = plan
    ? plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length
    : 0;

  return (
    <div className="swarm-ov-scroll">
      {/* Goal Block — Calm, borderless tonal hero */}
      <section className={`swarm-hero ${isRunning ? "is-running" : ""}`}>
        {isRunning && <div className="shimmer-strip thin" aria-hidden="true" />}
        <div className="swarm-hero-main">
          <div className="swarm-ring-wrap compact" aria-label={`Progress ${clampedPct}%`}>
            <svg width={ringSize} height={ringSize} viewBox={`0 0 ${ringSize} ${ringSize}`}>
              <circle
                cx={ringSize / 2}
                cy={ringSize / 2}
                r={r}
                className="ring-track"
                strokeWidth={strokeW}
                fill="none"
              />
              <circle
                cx={ringSize / 2}
                cy={ringSize / 2}
                r={r}
                className={`ring-value ${clampedPct >= 100 ? "is-done" : isRunning ? "is-active" : ""}`}
                strokeWidth={strokeW}
                fill="none"
                strokeDasharray={circ}
                strokeDashoffset={dashOffset}
                strokeLinecap="round"
                transform={`rotate(-90 ${ringSize / 2} ${ringSize / 2})`}
              />
            </svg>
            <div className="swarm-ring-label">
              <span className="ring-pct compact mono">{clampedPct}%</span>
            </div>
          </div>

          <div className="swarm-hero-body">
            <div className="swarm-hero-top">
              <span className="ov-kicker">
                {swarm.status === "finished" ? "Finished" : isRunning ? "Active goal" : "Standby"}
              </span>
              <span className="meta-spacer" />
              {canFinish && swarm.status === "active" && onFinish && (
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={onFinish}
                >
                  <CheckIcon size={11} /> Finish
                </button>
              )}
            </div>

            <div className="swarm-hero-goal">
              {plan?.goal || view?.goal || swarm.goal || swarm.title}
            </div>
            {view?.summary && <div className="swarm-hero-summary muted sm">{view.summary}</div>}

            <div className="swarm-metrics-line">
              {counts.working > 0 && (
                <span className="metric-item is-working">
                  <span className="metric-dot pulse" /> {counts.working} working
                </span>
              )}
              <span className="metric-item">
                {counts.waiting} waiting
              </span>
              {counts.stopped > 0 && (
                <span className="metric-item is-stopped">
                  <span className="metric-dot" /> {counts.stopped} stopped
                </span>
              )}
              {counts.killed > 0 && (
                <span className="metric-item muted">{counts.killed} retired</span>
              )}
              <button
                type="button"
                className="metric-link"
                onClick={() => onJumpToBoard()}
              >
                <MessageIcon size={11} /> {counts.messages} posts
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Compact Collapsible Attention Bar — never floods the viewport */}
      {stalls.length > 0 && (
        <section className={`attention-bar ${stallsExpanded ? "open" : ""}`}>
          <button
            type="button"
            className="attention-bar-head"
            aria-expanded={stallsExpanded}
            onClick={() => setStallsExpanded((v) => !v)}
          >
            <span className="attention-dot" />
            <AlertIcon size={13} className="attention-icon" />
            <span className="attention-summary truncate">
              {stalls.length === 1
                ? stalls[0]!.message
                : `${stalls.length} attention notices · ${stalls[0]!.message}`}
            </span>
            <span className="xs muted mono">{stalls.length}</span>
            <ChevronRightIcon size={12} className={`attention-chev ${stallsExpanded ? "open" : ""}`} />
          </button>
          {stallsExpanded && (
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
                    {st.seq !== undefined && <span className="xs muted mono">#{st.seq}</span>}
                  </div>
                  <div className="xs">{st.message}</div>
                  <div className="xs muted">{st.recommendedAction}</div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Team Section — Prominent King Lead + Clean Crew Tiles */}
      <section className="swarm-section card tonal-card team-section">
        <div className="swarm-section-head">
          <span className="section-title">Team</span>
          <span className="mono muted xs">{members.length}</span>
        </div>

        {coordinator && (
          <button
            type="button"
            className="team-lead-card"
            onClick={() => onJumpToMember(coordinator.name)}
          >
            <ChessPieceTile member={coordinator} size="lg" />
            <div className="team-lead-body">
              <div className="team-lead-head">
                <span className="team-lead-name mono">@{coordinator.name}</span>
                <span className="lead-role-tag">Commander</span>
                <span className="meta-spacer" />
                <span className="mono muted xs">
                  {formatRelativeAge(coordinator.lastSeenAt ?? coordinator.updatedAt, nowMs)}
                </span>
              </div>
              <div className="team-lead-note sm muted truncate">{latestCoordNote}</div>
            </div>
          </button>
        )}

        {crew.length > 0 && (
          <div className="team-crew-strip">
            {crew.map((m) => (
              <button
                key={m.name}
                type="button"
                className={`crew-tile-btn status-${m.status}`}
                onClick={() => onJumpToMember(m.name)}
                title={`${m.name} · ${m.status}${m.brief ? ` — ${m.brief}` : ""}`}
              >
                <ChessPieceTile member={m} size="md" />
                <span className="crew-tile-name mono">{m.name}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Plan Checklist + Workstreams */}
      <div className="swarm-ov-grid">
        <section className="swarm-section card tonal-card">
          <div className="swarm-section-head">
            <span className="section-title">Outcome Plan</span>
            {plan && plan.steps.length > 0 && (
              <span className="mono muted xs">
                {doneSteps} of {plan.steps.length} done
              </span>
            )}
          </div>
          {!plan || plan.steps.length === 0 ? (
            <div className="muted xs">No plan steps recorded yet.</div>
          ) : (
            <div className="plan-steps">
              {plan.steps.map((step, i) => (
                <div key={`${step.title}-${i}`} className={`plan-step status-${step.status}`}>
                  {stepIndicator(step.status)}
                  <span className="plan-step-title">{step.title}</span>
                  {step.owner && (
                    <button
                      type="button"
                      className="owner-link mono xs"
                      onClick={() => onJumpToMember(step.owner!)}
                    >
                      @{step.owner}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="swarm-section card tonal-card">
          <div className="swarm-section-head">
            <span className="section-title">
              <UsersIcon size={13} /> Workstreams
            </span>
            <span className="mono muted xs">{derivedGroups.length}</span>
          </div>
          {derivedGroups.length === 0 ? (
            <div className="muted xs">Add workers to populate workstreams.</div>
          ) : (
            <div className="group-cards">
              {derivedGroups.map((g) => (
                <div key={g.id} className="group-card">
                  <div className="group-card-head">
                    <span className={`group-status-dot ${groupToneClass(g.status)}`} />
                    <span className="group-card-label">{g.label}</span>
                    <span className="meta-spacer" />
                    <span className={`xs group-status-text ${groupToneClass(g.status)}`}>
                      {g.status}
                    </span>
                  </div>
                  <div className="group-member-chips">
                    {g.members.map((name) => {
                      const m = memberByName.get(name);
                      return (
                        <button
                          key={name}
                          type="button"
                          className={`member-chip status-${m?.status ?? "waiting"}`}
                          onClick={() => onJumpToMember(name)}
                        >
                          <span className={`status-dot ${m?.status === "working" ? "pulse" : ""}`} />
                          <span className="mono">@{name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Progress Reel */}
      <section className="swarm-section card tonal-card">
        <div className="swarm-section-head">
          <span className="section-title">
            <ImageIcon size={13} /> Milestones
          </span>
          <button type="button" className="link-btn xs" onClick={() => onJumpToBoard()}>
            Open Board →
          </button>
        </div>

        {recentScreenshots.length > 0 && (
          <div className="screenshot-reel">
            {recentScreenshots.map((shot, idx) => (
              <div key={`${shot.path}-${idx}`} className="shot-card">
                <div className="shot-thumb">
                  <ImageIcon size={16} />
                  <span className="xs muted mono truncate">{shot.path.split(/[\\/]/).pop()}</span>
                </div>
                <div className="shot-caption">{shot.caption || shot.path}</div>
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => copyText(shot.path, "screenshot path", onToast)}
                >
                  Copy path
                </button>
              </div>
            ))}
          </div>
        )}

        {milestones.length === 0 ? (
          <div className="muted xs">
            Tagged updates (<code>[done]</code>, <code>[checkpoint]</code>) appear here.
          </div>
        ) : (
          <div className="milestone-list">
            {milestones.map((m) => (
              <div key={m.seq} className="milestone-item">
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
                <span className="milestone-text truncate sm">{m.text.split("\n")[0]}</span>
                {m.taskId && (
                  <button
                    type="button"
                    className="link-btn xs mono"
                    onClick={() => onJumpToTask(m.taskId!)}
                  >
                    log
                  </button>
                )}
                <span className="mono muted xs">{formatRelativeAge(m.timestamp, nowMs)}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
