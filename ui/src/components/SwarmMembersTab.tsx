import React, { useEffect, useState } from "react";
import { ChessPieceIcon, resolveMemberPiece } from "../chess-pieces";
import type { DashboardClient } from "../client";
import type {
  DashboardExecutorEntry,
  EffortLevel,
  SwarmMember,
  SwarmMemberRole,
  SwarmWorkspaceMode,
} from "../types";
import { formatRelativeAge } from "../utils";
import {
  GitBranchIcon,
  MessageIcon,
  PlusIcon,
  StopIcon,
  TerminalIcon,
} from "./Icons";

interface SwarmMembersTabProps {
  client: DashboardClient;
  swarmId: string;
  members: SwarmMember[];
  highlightedMember?: string | null;
  canMutate: boolean;
  nowMs: number;
  onRefresh: () => Promise<void> | void;
  onPingMember: (name: string) => void;
  onJumpToTask: (taskId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const EFFORTS: Array<"" | EffortLevel> = ["", "low", "medium", "high", "xhigh", "max"];

export const SwarmMembersTab: React.FC<SwarmMembersTabProps> = ({
  client,
  swarmId,
  members,
  highlightedMember,
  canMutate,
  nowMs,
  onRefresh,
  onPingMember,
  onJumpToTask,
  onToast,
}) => {
  const [executors, setExecutors] = useState<DashboardExecutorEntry[]>([]);
  const [showAdd, setShowAdd] = useState(false);

  // Add worker form state
  const [name, setName] = useState("");
  const [role, setRole] = useState<SwarmMemberRole>("worker");
  const [executor, setExecutor] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<"" | EffortLevel>("");
  const [workspace, setWorkspace] = useState<SwarmWorkspaceMode>("inherit");
  const [fork, setFork] = useState("");
  const [shardMode, setShardMode] = useState<"single" | "clones" | "tasks">("single");
  const [cloneCount, setCloneCount] = useState(2);
  const [tasksText, setTasksText] = useState("");
  const [brief, setBrief] = useState("");
  const [adding, setAdding] = useState(false);

  // Switch model popover state
  const [switchingName, setSwitchingName] = useState<string | null>(null);
  const [swExecutor, setSwExecutor] = useState("");
  const [swModel, setSwModel] = useState("");
  const [swEffort, setSwEffort] = useState<"" | EffortLevel>("");

  // Kill confirmation state
  const [confirmKillName, setConfirmKillName] = useState<string | null>(null);
  const [forceKill, setForceKill] = useState(false);

  useEffect(() => {
    void client
      .getExecutors(false)
      .then((res) => {
        setExecutors(res.executors.filter((e) => e.enabled));
        setExecutor((prev) => prev || res.default_executor);
      })
      .catch(() => undefined);
  }, [client]);

  const handleAddWorker = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !brief.trim() || adding) return;
    setAdding(true);
    try {
      const taskSlices =
        shardMode === "tasks"
          ? tasksText
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
          : undefined;
      await client.runSwarmAction({
        action: "add_worker",
        swarm_id: swarmId,
        name: name.trim(),
        role,
        brief: brief.trim(),
        ...(executor ? { executor } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(effort ? { effort } : {}),
        workspace,
        ...(fork ? { fork } : {}),
        ...(shardMode === "clones" && cloneCount > 1 ? { n: cloneCount } : {}),
        ...(taskSlices && taskSlices.length > 0 ? { tasks: taskSlices } : {}),
      });
      setName("");
      setBrief("");
      setTasksText("");
      setShowAdd(false);
      onToast("Worker dispatched", "success");
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setAdding(false);
    }
  };

  const openSwitchModel = (m: SwarmMember) => {
    setSwitchingName(m.name);
    setSwExecutor(m.executor ?? "");
    setSwModel(m.model ?? "");
    setSwEffort(m.effort ?? "");
  };

  const submitSwitchModel = async (memberName: string) => {
    try {
      await client.runSwarmAction({
        action: "switch_model",
        swarm_id: swarmId,
        name: memberName,
        ...(swExecutor ? { executor: swExecutor } : {}),
        ...(swModel.trim() ? { model: swModel.trim() } : {}),
        ...(swEffort ? { effort: swEffort } : {}),
      });
      setSwitchingName(null);
      onToast(`Updated @${memberName} config (session preserved)`, "success");
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const submitKill = async (memberName: string) => {
    try {
      await client.runSwarmAction({
        action: "kill_member",
        swarm_id: swarmId,
        name: memberName,
        confirm: true,
        force: forceKill,
      });
      setConfirmKillName(null);
      setForceKill(false);
      onToast(`Killed @${memberName}`, "success");
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  return (
    <div className="swarm-members-pane">
      <div className="members-toolbar">
        <span className="sm muted">
          {members.length} members ({members.filter((m) => m.status === "working").length} working)
        </span>
        <span className="meta-spacer" />
        {canMutate && (
          <button
            type="button"
            className="btn xs primary"
            onClick={() => setShowAdd((s) => !s)}
          >
            <PlusIcon size={12} /> {showAdd ? "Close Form" : "Add Worker / Shard"}
          </button>
        )}
      </div>

      {showAdd && canMutate && (
        <form className="add-worker-form card" onSubmit={(e) => void handleAddWorker(e)}>
          <div className="form-grid">
            <label className="form-field">
              <span className="xs muted">Worker Name</span>
              <input
                type="text"
                className="input sm"
                placeholder="e.g. coder"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </label>
            <label className="form-field">
              <span className="xs muted">Role</span>
              <select
                className="select sm full"
                value={role}
                onChange={(e) => setRole(e.target.value as SwarmMemberRole)}
              >
                <option value="worker">worker</option>
                <option value="monitor">monitor</option>
                <option value="narrator">narrator</option>
              </select>
            </label>
            <label className="form-field">
              <span className="xs muted">Executor Profile</span>
              <select
                className="select sm full"
                value={executor}
                onChange={(e) => setExecutor(e.target.value)}
              >
                {executors.map((ex) => (
                  <option key={ex.name} value={ex.name}>
                    {ex.name} ({ex.adapter})
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field">
              <span className="xs muted">Model (optional)</span>
              <input
                type="text"
                className="input sm"
                placeholder="CLI default"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </label>
            <label className="form-field">
              <span className="xs muted">Effort</span>
              <select
                className="select sm full"
                value={effort}
                onChange={(e) => setEffort(e.target.value as "" | EffortLevel)}
              >
                {EFFORTS.map((ef) => (
                  <option key={ef || "default"} value={ef}>
                    {ef || "default"}
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field">
              <span className="xs muted">Workspace</span>
              <select
                className="select sm full"
                value={workspace}
                onChange={(e) => setWorkspace(e.target.value as SwarmWorkspaceMode)}
              >
                <option value="inherit">inherit (shared cwd)</option>
                <option value="share">share (isolated worktree)</option>
                <option value="branch">branch (isolated worktree)</option>
              </select>
            </label>
            <label className="form-field">
              <span className="xs muted">Fork Context From</span>
              <select
                className="select sm full"
                value={fork}
                onChange={(e) => setFork(e.target.value)}
              >
                <option value="">None (fresh)</option>
                {members.map((m) => (
                  <option key={m.name} value={m.name}>
                    @{m.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field">
              <span className="xs muted">Shard Mode</span>
              <select
                className="select sm full"
                value={shardMode}
                onChange={(e) => setShardMode(e.target.value as "single" | "clones" | "tasks")}
              >
                <option value="single">Single worker</option>
                <option value="clones">Homogeneous clones (n)</option>
                <option value="tasks">Task slices (lines)</option>
              </select>
            </label>
          </div>

          {shardMode === "clones" && (
            <label className="form-field">
              <span className="xs muted">Clone count (1–16)</span>
              <input
                type="number"
                className="input sm"
                min={2}
                max={16}
                value={cloneCount}
                onChange={(e) => setCloneCount(Math.max(2, Math.min(16, Number(e.target.value) || 2)))}
              />
            </label>
          )}

          {shardMode === "tasks" && (
            <label className="form-field">
              <span className="xs muted">Per-worker slices (one per line)</span>
              <textarea
                className="composer-textarea"
                rows={3}
                placeholder={"Slice A: API layer\nSlice B: UI components"}
                value={tasksText}
                onChange={(e) => setTasksText(e.target.value)}
              />
            </label>
          )}

          <label className="form-field">
            <span className="xs muted">Assignment Brief</span>
            <textarea
              className="composer-textarea"
              rows={2}
              placeholder="Deterministic brief posted publicly to the swarm board…"
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              required
            />
          </label>

          <div className="form-actions">
            <button type="button" className="btn xs ghost" onClick={() => setShowAdd(false)}>
              Cancel
            </button>
            <button type="submit" className="btn xs primary" disabled={adding}>
              {adding ? "Dispatching…" : "Dispatch Worker"}
            </button>
          </div>
        </form>
      )}

      <div className="members-grid">
        {members.map((m) => {
          const isHighlighted = highlightedMember === m.name;
          const activeTask = m.currentTaskId ?? m.lastTaskId;
          const piece = resolveMemberPiece(m);
          return (
            <div
              key={m.name}
              className={`member-card status-${m.status} ${isHighlighted ? "highlighted" : ""}`}
            >
              {m.status === "working" && <div className="shimmer-strip thin" aria-hidden="true" />}

              <div className="member-card-top">
                <span className="piece-badge-circle" style={{ color: piece.accent }} title={`${piece.label} (${piece.zhChar})`}>
                  <ChessPieceIcon kind={piece.kind} size={13} />
                </span>
                <span className="member-name mono">@{m.name}</span>
                <span className="chip xs piece-rank-chip" style={{ color: piece.accent }}>
                  {piece.label} · {piece.zhChar}
                </span>
                <span className={`chip xs ${m.status === "working" ? "running" : m.status === "waiting" ? "ok" : m.status === "stopped" ? "warn" : "subtle"}`}>
                  <span className={`status-dot ${m.status === "working" ? "pulse" : ""}`} /> {m.status}
                </span>
                <span className="meta-spacer" />
                <span className="mono muted xs">{formatRelativeAge(m.lastSeenAt ?? m.updatedAt, nowMs)}</span>
              </div>

              <div className="member-chips">
                {m.executor && <span className="chip xs strong">{m.executor}</span>}
                {m.adapter && <span className="chip xs subtle">{m.adapter}</span>}
                {m.model && <span className="chip xs subtle mono">{m.model}</span>}
                {m.effort && <span className="chip xs subtle">{m.effort}</span>}
                <span className="chip xs subtle">
                  <GitBranchIcon size={10} /> {m.workspaceMode}
                </span>
                {m.forkedFrom && (
                  <span className="chip xs accent-soft mono">fork:@{m.forkedFrom}</span>
                )}
                {m.taskIds.length > 0 && (
                  <span className="chip xs subtle mono">{m.taskIds.length} runs</span>
                )}
              </div>

              {m.brief && <div className="member-brief sm muted">{m.brief}</div>}

              {m.worktreePath && (
                <div className="member-wt xs mono muted truncate" title={m.worktreePath}>
                  wt: {m.worktreePath}
                </div>
              )}

              <div className="member-actions">
                {activeTask && (
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => onJumpToTask(activeTask)}
                  >
                    <TerminalIcon size={11} /> View Log
                  </button>
                )}
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => onPingMember(m.name)}
                >
                  <MessageIcon size={11} /> Ping
                </button>
                {canMutate && m.status !== "killed" && m.role !== "coordinator" && (
                  <>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() =>
                        switchingName === m.name ? setSwitchingName(null) : openSwitchModel(m)
                      }
                    >
                      Switch Model
                    </button>
                    <button
                      type="button"
                      className="btn xs danger-outline"
                      onClick={() => setConfirmKillName(m.name)}
                    >
                      <StopIcon size={10} /> Kill
                    </button>
                  </>
                )}
              </div>

              {switchingName === m.name && (
                <div className="inline-popover">
                  <div className="form-grid compact">
                    <select
                      className="select xs full"
                      value={swExecutor}
                      onChange={(e) => setSwExecutor(e.target.value)}
                    >
                      {executors.map((ex) => (
                        <option key={ex.name} value={ex.name}>
                          {ex.name}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="input xs"
                      placeholder="Model override"
                      value={swModel}
                      onChange={(e) => setSwModel(e.target.value)}
                    />
                    <select
                      className="select xs full"
                      value={swEffort}
                      onChange={(e) => setSwEffort(e.target.value as "" | EffortLevel)}
                    >
                      {EFFORTS.map((ef) => (
                        <option key={ef || "default"} value={ef}>
                          {ef || "default"}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-actions">
                    <button type="button" className="btn xs ghost" onClick={() => setSwitchingName(null)}>
                      Cancel
                    </button>
                    <button type="button" className="btn xs primary" onClick={() => void submitSwitchModel(m.name)}>
                      Apply (keeps session)
                    </button>
                  </div>
                </div>
              )}

              {confirmKillName === m.name && (
                <div className="inline-popover danger">
                  <div className="xs">
                    Kill <strong>@{m.name}</strong>? Active task (if any) will be cancelled.
                  </div>
                  <label className="inline-toggle xs">
                    <input
                      type="checkbox"
                      checked={forceKill}
                      onChange={(e) => setForceKill(e.target.checked)}
                    />
                    <span>Force even if worktree has uncommitted changes</span>
                  </label>
                  <div className="form-actions">
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => {
                        setConfirmKillName(null);
                        setForceKill(false);
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn xs danger"
                      onClick={() => void submitKill(m.name)}
                    >
                      Confirm Kill
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
