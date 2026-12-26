import React, { useMemo } from "react";
import { ChessPieceIcon, resolveMemberPiece } from "../chess-pieces";
import type { SwarmOverview, SwarmPlanStep, SwarmViewGroup } from "../types";
import { formatRelativeAge } from "../utils";
import {
  AlertIcon,
  CheckIcon,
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

function stepBadgeClass(status: SwarmPlanStep["status"]): string {
  switch (status) {
    case "done":
      return "ok";
    case "in_progress":
      return "running";
    case "blocked":
      return "err";
    case "skipped":
      return "subtle";
    default:
      return "subtle";
  }
}

function groupBadgeClass(status: SwarmViewGroup["status"]): string {
  switch (status) {
    case "done":
      return "ok";
    case "active":
      return "running";
    case "blocked":
      return "err";
    default:
      return "subtle";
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

  const isRunning = counts.working > 0 && swarm.status === "active";
  const ringSize = 84;
  const strokeW = 7;
  const r = (ringSize - strokeW) / 2;
  const circ = 2 * Math.PI * r;
  const clampedPct = Math.max(0, Math.min(100, progressPct));
  const dashOffset = circ - (clampedPct / 100) * circ;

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
        .slice(0, 8),
    [latestMessages]
  );

  const memberByName = useMemo(() => new Map(members.map((m) => [m.name, m])), [members]);

  return (
    <div className="swarm-ov-scroll">
      {/* Goal Hero Card */}
      <div className={`swarm-hero ${isRunning ? "is-running" : ""}`}>
        {isRunning && <div className="shimmer-strip" aria-hidden="true" />}
        <div className="swarm-hero-main">
          <div className="swarm-ring-wrap" aria-label={`Progress ${clampedPct}%`}>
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
              <span className="ring-pct mono">{clampedPct}%</span>
              <span className="ring-sub">{swarm.status === "finished" ? "done" : isRunning ? "live" : "ready"}</span>
            </div>
          </div>

          <div className="swarm-hero-body">
            <div className="swarm-hero-kicker">
              <span className={`chip xs ${swarm.status === "finished" ? "ok" : isRunning ? "running" : "accent"}`}>
                {swarm.status === "finished" ? "Finished" : isRunning ? "Active Swarm" : "Standby"}
              </span>
              <span className="mono muted xs">{swarm.swarmId}</span>
              {canFinish && swarm.status === "active" && onFinish && (
                <button
                  type="button"
                  className="btn xs ghost finish-inline-btn"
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

            <div className="swarm-stat-pills">
              <span className={`pill-stat ${counts.working > 0 ? "is-working" : ""}`}>
                <span className="dot" /> {counts.working} working
              </span>
              <span className="pill-stat is-waiting">
                <span className="dot" /> {counts.waiting} waiting
              </span>
              {counts.stopped > 0 && (
                <span className="pill-stat is-stopped">
                  <span className="dot" /> {counts.stopped} stopped
                </span>
              )}
              {counts.killed > 0 && (
                <span className="pill-stat is-killed">
                  <span className="dot" /> {counts.killed} killed
                </span>
              )}
              <button
                type="button"
                className="pill-stat link"
                onClick={() => onJumpToBoard()}
              >
                <MessageIcon size={11} /> {counts.messages} msgs
              </button>
              <span className="pill-stat is-done">
                <CheckIcon size={11} /> {counts.doneCount} done
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Active Formation — Chess Piece Strip */}
      <div className="swarm-section card tonal-card">
        <div className="swarm-section-head">
          <span className="section-title">
            <ChessPieceIcon kind="king" size={13} style={{ color: "var(--marsh-accent)" }} /> Active Formation
          </span>
          <span className="mono muted xs">{members.length} pieces</span>
        </div>
        <div className="formation-strip">
          {members.map((m) => {
            const piece = resolveMemberPiece(m);
            return (
              <button
                key={m.name}
                type="button"
                className={`piece-pill status-${m.status}`}
                onClick={() => onJumpToMember(m.name)}
                title={`${m.name} · ${piece.label} (${piece.zhChar}) · ${m.status}`}
              >
                <ChessPieceIcon kind={piece.kind} size={13} style={{ color: piece.accent }} />
                <span className="mono strong">{m.name}</span>
                <span className="piece-zh xs">{piece.zhChar}</span>
                <span className={`status-dot ${m.status === "working" ? "pulse" : ""}`} />
              </button>
            );
          })}
        </div>
      </div>

      {/* Stall Alerts */}
      {stalls.length > 0 && (
        <div className="swarm-section">
          <div className="swarm-section-head">
            <span className="section-title warn">
              <AlertIcon size={13} /> Stall Monitor ({stalls.length})
            </span>
          </div>
          <div className="stall-list">
            {stalls.map((st, idx) => (
              <div key={`${st.kind}-${st.member ?? idx}-${st.seq ?? 0}`} className="stall-card">
                <div className="stall-top">
                  <span className="chip xs warn mono">{st.kind}</span>
                  {st.member && (
                    <button
                      type="button"
                      className="link-btn xs mono"
                      onClick={() => onJumpToMember(st.member!)}
                    >
                      @{st.member}
                    </button>
                  )}
                  {st.seq !== undefined && <span className="chip xs subtle mono">#{st.seq}</span>}
                </div>
                <div className="sm">{st.message}</div>
                <div className="xs muted">{st.recommendedAction}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Plan Checklist + Work Groups */}
      <div className="swarm-ov-grid">
        <div className="swarm-section card">
          <div className="swarm-section-head">
            <span className="section-title">
              <CheckIcon size={13} /> Outcome Plan
            </span>
            {plan && plan.steps.length > 0 && (
              <span className="mono muted xs">
                {plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length}/
                {plan.steps.length}
              </span>
            )}
          </div>
          {!plan || plan.steps.length === 0 ? (
            <div className="muted xs">No plan steps recorded yet.</div>
          ) : (
            <div className="plan-steps">
              {plan.steps.map((step, i) => (
                <div key={`${step.title}-${i}`} className={`plan-step status-${step.status}`}>
                  <span className={`chip xs ${stepBadgeClass(step.status)}`}>
                    {step.status.replace("_", " ")}
                  </span>
                  <span className="plan-step-title">{step.title}</span>
                  {step.owner && (
                    <button
                      type="button"
                      className="chip xs subtle mono clickable"
                      onClick={() => onJumpToMember(step.owner!)}
                    >
                      @{step.owner}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="swarm-section card">
          <div className="swarm-section-head">
            <span className="section-title">
              <UsersIcon size={13} /> Outcome Threads & Groups
            </span>
            <span className="mono muted xs">{derivedGroups.length}</span>
          </div>
          {derivedGroups.length === 0 ? (
            <div className="muted xs">Add workers to populate workstream groups.</div>
          ) : (
            <div className="group-cards">
              {derivedGroups.map((g) => (
                <div key={g.id} className="group-card">
                  <div className="group-card-head">
                    <span className="group-card-label">{g.label}</span>
                    <span className={`chip xs ${groupBadgeClass(g.status)}`}>{g.status}</span>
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
        </div>
      </div>

      {/* Progress Reel: Screenshots + Milestones */}
      <div className="swarm-section card">
        <div className="swarm-section-head">
          <span className="section-title">
            <ImageIcon size={13} /> Progress Reel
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
                  <ImageIcon size={18} />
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
            Tagged milestones (<code>[done]</code>, <code>[checkpoint]</code>, <code>[stall]</code>)
            and <code>Screenshot:</code> refs will appear here.
          </div>
        ) : (
          <div className="milestone-list">
            {milestones.map((m) => (
              <div key={m.seq} className="milestone-item">
                <span className="chip xs subtle mono">#{m.seq}</span>
                <span className="mono xs strong">@{m.author}</span>
                <div className="milestone-tags">
                  {m.tags.map((t) => (
                    <span
                      key={t}
                      className={`chip xs ${t === "done" ? "ok" : t === "stall" || t === "quota" ? "err" : "warn"}`}
                    >
                      [{t}]
                    </span>
                  ))}
                </div>
                <span className="milestone-text truncate sm">{m.text.split("\n")[0]}</span>
                {m.taskId && (
                  <button
                    type="button"
                    className="link-btn xs mono"
                    onClick={() => onJumpToTask(m.taskId!)}
                  >
                    task
                  </button>
                )}
                <span className="mono muted xs">{formatRelativeAge(m.timestamp, nowMs)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
