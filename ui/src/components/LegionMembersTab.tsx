import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChessPieceTile } from "../chess-pieces";
import { useRefControls } from "../context-refs";
import type {
  DashboardExecutorEntry,
  EffortLevel,
  LegionBoardMessage,
  LegionHumanIntervention,
  LegionMember,
  LegionMemberRole,
  LegionOverview,
  LegionWorkspaceMode,
} from "../types";
import { useLegionAction, type LegionActionProps } from "../useLegionAction";
import { formatRelativeAge } from "../utils";
import { DropdownSelect } from "./DropdownSelect";
import {
  ChevronRightIcon,
  GitBranchIcon,
  MessageIcon,
  PlusIcon,
  SearchIcon,
  StopIcon,
  TerminalIcon,
} from "./Icons";
import type { LiveTaskSummaryMap } from "./LegionView";

interface LegionMembersTabProps extends LegionActionProps {
  interventions?: LegionHumanIntervention[];
  onShowIntervention?: (taskId: string) => void;
  legionId: string;
  members: LegionMember[];
  messages: LegionBoardMessage[];
  liveByTaskId: LiveTaskSummaryMap;
  highlightedMember?: string | null;
  nowMs: number;
  onPingMember: (name: string) => void;
  onJumpToTask: (taskId: string) => void;
}

const EFFORTS: Array<"" | EffortLevel> = [
  "",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];
const EFFORT_OPTIONS = EFFORTS.map((value) => ({ value, label: value || "default" }));

function shortPath(p: string): string {
  const segs = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return segs.length > 2 ? `…/${segs.slice(-2).join("/")}` : p;
}

function sessionEffect(member: LegionMember, target?: DashboardExecutorEntry) {
  if (!target || (!member.executor && !member.adapter)) return null;
  const changed =
    (member.executor && member.executor !== target.name) ||
    (member.adapter && member.adapter !== target.adapter);
  return changed ? "handoff" : "preserve";
}

type WorkerRole = Exclude<LegionMemberRole, "candidate" | "coordinator">;

function MemberControls(props: LegionActionProps & {
  legionId: string;
  member: LegionMember;
  showIntervention?: () => void;
}) {
  const { member, legionId, showIntervention } = props;
  const { run, busy } = useLegionAction(props);
  const [steering, setSteering] = useState(false);
  const [instruction, setInstruction] = useState("");
  const target = { legion_id: legionId, name: member.name };
  const isCurrent = (overview: LegionOverview) => {
    const latest = overview.members.find((entry) => entry.name === member.name);
    const held = overview.humanInterventions?.some((entry) => entry.member === member.name && entry.activeTakeover);
    return !held && latest?.status === member.status &&
      (latest.currentTaskId ?? latest.lastTaskId) === (member.currentTaskId ?? member.lastTaskId);
  };
  if (member.status === "waiting_for_human" || showIntervention) {
    return (
      <button
        type="button" className="mrow-act-btn" disabled={busy || !showIntervention}
        title={!showIntervention ? "Waiting for an active takeover record" : undefined}
        onClick={showIntervention}
      >
        Resume
      </button>
    );
  }
  const working = member.status === "working";
  if (!(member.currentTaskId || (!working && member.lastTaskId))) return null;

  async function steer(event: React.FormEvent) {
    event.preventDefault();
    if (!working || !instruction.trim()) return;
    const ok = await run({ action: "steer", ...target, instruction: instruction.trim() }, `Steered @${member.name}`, isCurrent);
    if (ok) {
      setSteering(false);
      setInstruction("");
    }
  }

  return (
    <>
      <button
        type="button" className="mrow-act-btn" disabled={busy}
        title="Pause this worker for human edits"
        onClick={() => void run({ action: "take_over", ...target }, `Took over @${member.name}`, isCurrent)}
      >
        Take Over
      </button>
      {working && (
        <button
          type="button" className="mrow-act-btn" aria-expanded={steering} disabled={busy}
          onClick={() => setSteering((open) => !open)}
        >
          Steer
        </button>
      )}
      {working && steering && (
        <form className="inline-action-row steer-drawer" onSubmit={steer}>
          <input
            className="input xs" type="text" value={instruction} disabled={busy}
            aria-label={`Instruction for @${member.name}`} placeholder="New instruction"
            onChange={(event) => setInstruction(event.target.value)}
          />
          <button type="submit" className="btn xs primary" disabled={busy || !instruction.trim()}>Send instruction</button>
          <button type="button" className="btn xs ghost" onClick={() => setSteering(false)}>Cancel</button>
        </form>
      )}
    </>
  );
}

export const LegionMembersTab: React.FC<LegionMembersTabProps> = ({
  client,
  legionId,
  members,
  messages,
  liveByTaskId,
  highlightedMember,
  interventions,
  onShowIntervention,
  canMutate,
  nowMs,
  onRefresh,
  onPingMember,
  onJumpToTask,
  onToast,
}) => {
  const refControls = useRefControls();
  const [executors, setExecutors] = useState<DashboardExecutorEntry[]>([]);
  const [search, setSearch] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [showRetired, setShowRetired] = useState(false);

  const [name, setName] = useState("");
  const [role, setRole] = useState<WorkerRole>("worker");
  const [executor, setExecutor] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<"" | EffortLevel>("");
  const [workspace, setWorkspace] = useState<LegionWorkspaceMode>("inherit");
  const [fork, setFork] = useState("");
  const [shardMode, setShardMode] = useState<"single" | "clones" | "tasks">("single");
  const [cloneCount, setCloneCount] = useState(2);
  const [tasksText, setTasksText] = useState("");
  const [brief, setBrief] = useState("");
  const [adding, setAdding] = useState(false);

  const [switchingName, setSwitchingName] = useState<string | null>(null);
  const [swExecutor, setSwExecutor] = useState("");
  const [swModelInput, setSwModel] = useState<string>();
  const [swEffortInput, setSwEffort] = useState<"" | EffortLevel>();
  const [swWake, setSwWake] = useState(false);
  const swMember = members.find((m) => m.name === switchingName);
  const swTarget = executors.find((ex) => ex.name === swExecutor);
  const effect = swMember && sessionEffect(swMember, swTarget);
  const defaults = effect === "preserve" ? swMember : undefined;
  const swModel = swModelInput ?? defaults?.model ?? "";
  const swEffort = swEffortInput ?? defaults?.effort ?? "";

  const [confirmKillName, setConfirmKillName] = useState<string | null>(null);
  const [forceKill, setForceKill] = useState(false);
  const [switchingBusy, setSwitchingBusy] = useState(false);
  const switchingBusyRef = useRef(false);
  const [killingBusy, setKillingBusy] = useState(false);
  const killingBusyRef = useRef(false);

  const rowRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    void client
      .getExecutors(false)
      .then((res) => {
        setExecutors(res.executors.filter((e) => e.enabled));
        setExecutor((prev) => prev || res.default_executor);
      })
      .catch(() => undefined);
  }, [client]);

  useEffect(() => {
    if (!highlightedMember) return;
    const el = rowRefs.current[highlightedMember];
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [highlightedMember]);

  const lastPostByAuthor = useMemo(() => {
    const map = new Map<string, { seq: number; text: string }>();
    for (const msg of messages) {
      const firstLine = (msg.text.split("\n")[0] ?? "")
        .replace(/^(@#?[a-z0-9_-]+[\s,:–—-]*)+/i, "")
        .replace(/^\[(done|checkpoint|stall|quota)\]\s*/i, "")
        .replace(/`([^`]+)`/g, "$1")
        .trim();
      map.set(msg.author, { seq: msg.seq, text: firstLine });
    }
    return map;
  }, [messages]);

  const q = search.trim().toLowerCase();
  const matchesQuery = (m: LegionMember) => {
    if (!q) return true;
    const hay = `${m.name} ${m.role} ${m.executor ?? ""} ${m.model ?? ""} ${m.brief ?? ""} ${m.status}`.toLowerCase();
    return hay.includes(q);
  };

  const coordinator = useMemo(
    () => members.find((m) => m.role === "coordinator" || m.name === "coordinator") ?? null,
    [members]
  );
  const activeWorkers = useMemo(
    () =>
      members.filter(
        (m) =>
          m !== coordinator &&
          (m.status === "working" || m.status === "waiting_for_human" || m.status === "stopped") &&
          matchesQuery(m)
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [coordinator, members, q]
  );
  const standbyWorkers = useMemo(
    () =>
      members.filter(
        (m) => m !== coordinator && m.status === "waiting" && matchesQuery(m)
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [coordinator, members, q]
  );
  const retiredWorkers = useMemo(
    () =>
      members.filter(
        (m) => m !== coordinator && m.status === "killed" && matchesQuery(m)
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [coordinator, members, q]
  );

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
      await client.runLegionAction({
        action: "add_worker",
        legion_id: legionId,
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

  const selectSwitchExecutor = (name: string) => {
    setSwExecutor(name);
    setSwModel(undefined);
    setSwEffort(undefined);
  };

  const openSwitchModel = (m: LegionMember) => {
    setSwitchingName(m.name);
    selectSwitchExecutor(m.executor ?? "");
    setSwWake(false);
  };

  const submitSwitchModel = async (m: LegionMember) => {
    if (
      switchingBusyRef.current ||
      !swTarget ||
      m.status === "working" ||
      m.status === "waiting_for_human" ||
      m.status === "killed"
    ) {
      return;
    }
    switchingBusyRef.current = true;
    setSwitchingBusy(true);
    try {
      await client.runLegionAction({
        action: "switch_model",
        legion_id: legionId,
        name: m.name,
        executor: swTarget.name,
        wake: swWake,
        ...(swModel.trim() ? { model: swModel.trim() } : {}),
        ...(swEffort ? { effort: swEffort } : {}),
      });
      setSwitchingName(null);
      const outcome = effect === "handoff" ? " (handoff context prepared)"
        : effect === "preserve" ? " (session preserved)" : "";
      onToast(`Updated @${m.name} config${outcome}`, "success");
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      switchingBusyRef.current = false;
      setSwitchingBusy(false);
    }
  };

  const submitKill = async (memberName: string) => {
    if (killingBusyRef.current) return;
    killingBusyRef.current = true;
    setKillingBusy(true);
    try {
      await client.runLegionAction({
        action: "kill_member",
        legion_id: legionId,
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
    } finally {
      killingBusyRef.current = false;
      setKillingBusy(false);
    }
  };

  const renderRow = (m: LegionMember, isCoord: boolean) => {
    const pin = refControls(m);
    const isHighlighted = highlightedMember === m.name;
    const controllable = canMutate && !isCoord && m.role !== "candidate" && m.status !== "killed";
    const intervention = interventions?.find((entry) => entry.member === m.name && entry.activeTakeover);
    const held = m.status === "waiting_for_human" || !!intervention;
    const switching = switchingName === m.name && controllable && !held;
    const activeTask = m.currentTaskId ?? m.lastTaskId;
    const liveTask = activeTask ? liveByTaskId[activeTask] : undefined;
    const lastPost = lastPostByAuthor.get(m.name);
    const liveLine =
      m.status === "working" && liveTask?.headline
        ? liveTask.headline
        : lastPost?.text || m.brief || "";

    const metaParts = [
      m.model || m.executor,
      m.effort,
      lastPost ? `#${lastPost.seq}` : undefined,
      formatRelativeAge(m.lastSeenAt ?? m.updatedAt, nowMs),
    ].filter(Boolean);

    return (
      <article
        key={m.name}
        {...pin.events}
        ref={(el) => {
          rowRefs.current[m.name] = el;
        }}
        className={`mrow ${isCoord ? "is-coord" : ""} status-${m.status} ${isHighlighted ? "target-flash" : ""}`}
      >
        <ChessPieceTile
          member={{
            ...m,
            status: isCoord && activeWorkers.some((w) => w.status === "working") ? "working" : m.status,
          }}
          size="md"
          showStatusDot={!isCoord}
        />

        <div className="mrow-col">
          <div className="mrow-head">
            <span className={`mrow-name mono truncate ${isCoord ? "is-king-name" : ""}`} title={`@${m.name}`}>
              @{m.name}
            </span>
            {isCoord ? (
              <span className="lead-role-tag">Commander</span>
            ) : (
              <span className={`member-status-label status-${m.status}`}>{m.status.replaceAll("_", " ")}</span>
            )}
            <span className="meta-spacer" />
            <span className="mono muted xs truncate mrow-meta">{metaParts.join(" · ")}</span>
            {pin.button}
          </div>

          {(m.executor || m.worktreePath || m.forkedFrom) && !isCoord && (
            <div className="mrow-tags">
              {m.executor && <span className="mrow-tag">{m.executor}</span>}
              {m.workspaceMode !== "inherit" && (
                <span className="mrow-tag inline-flex-gap" title={m.worktreePath ?? m.workspaceMode}>
                  <GitBranchIcon size={9} />
                  {m.worktreePath ? `${m.workspaceMode} · ${shortPath(m.worktreePath)}` : m.workspaceMode}
                </span>
              )}
              {m.forkedFrom && <span className="mrow-tag mono">fork:@{m.forkedFrom}</span>}
            </div>
          )}

          {liveLine && (
            <div
              className={`mrow-now ${m.status === "working" ? "live-shimmer-text" : "muted"}`}
              title={liveLine}
            >
              {liveLine}
            </div>
          )}

          <div className="mrow-actions">
            {activeTask && (
              <button
                type="button"
                className="mrow-act-btn"
                onClick={() => onJumpToTask(activeTask)}
              >
                <TerminalIcon size={10} /> Log
              </button>
            )}
            {canMutate && m.role !== "candidate" && m.status !== "killed" && (
              <button
                type="button"
                className="mrow-act-btn"
                onClick={() => onPingMember(m.name)}
              >
                <MessageIcon size={10} /> Ping
              </button>
            )}
            {controllable && (
              <MemberControls
                key={activeTask}
                client={client}
                legionId={legionId}
                member={m}
                canMutate={canMutate}
                onRefresh={onRefresh}
                onToast={onToast}
                showIntervention={intervention && onShowIntervention ? () => onShowIntervention(intervention.taskId) : undefined}
              />
            )}
            {controllable && !held && (
              <>
                <button
                  type="button"
                  className="mrow-act-btn"
                  disabled={m.status === "working"}
                  title={m.status === "working" ? "Wait for this member to finish working before switching models." : undefined}
                  onClick={() =>
                    switchingName === m.name ? setSwitchingName(null) : openSwitchModel(m)
                  }
                >
                  Model
                </button>
                <button
                  type="button"
                  className="mrow-act-btn danger"
                  onClick={() => setConfirmKillName(m.name)}
                >
                  <StopIcon size={9} /> Kill
                </button>
              </>
            )}
          </div>

          <div className={`collapse-wrap ${switching ? "open" : ""}`}>
            <div className="collapse-inner">
              {switching && (
                <div className="inline-popover">
                  <div className="form-grid compact">
                    <DropdownSelect
                      className="xs full"
                      ariaLabel="Switch executor"
                      value={swExecutor}
                      onChange={selectSwitchExecutor}
                      options={[
                        ...(swTarget ? [] : [{
                          value: swExecutor,
                          label: swExecutor ? `${swExecutor} (unavailable)` : "Choose an executor",
                          disabled: true,
                        }]),
                        ...executors.map((ex) => ({ value: ex.name, label: ex.name })),
                      ]}
                    />
                    <input
                      type="text"
                      className="input xs"
                      placeholder="Model override"
                      value={swModel}
                      onChange={(e) => setSwModel(e.target.value)}
                    />
                    <DropdownSelect
                      className="xs full"
                      ariaLabel="Switch effort"
                      value={swEffort}
                      onChange={(next) => setSwEffort(next as "" | EffortLevel)}
                      options={EFFORT_OPTIONS}
                    />
                  </div>
                  <label className="inline-toggle xs">
                    <input type="checkbox" checked={swWake} onChange={(e) => setSwWake(e.target.checked)} />
                    <span>Wake member after switching</span>
                  </label>
                  <div className="form-actions">
                    <button type="button" className="btn xs ghost" onClick={() => setSwitchingName(null)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      disabled={switchingBusy || !swTarget || m.status === "working"}
                      onClick={() => void submitSwitchModel(m)}
                    >
                      {switchingBusy
                        ? "Applying…"
                        : effect === "handoff"
                          ? "Apply (handoff context)"
                          : effect === "preserve"
                            ? "Apply (keeps session)"
                            : "Apply"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className={`collapse-wrap ${confirmKillName === m.name ? "open" : ""}`}>
            <div className="collapse-inner">
              {controllable && !held && confirmKillName === m.name && (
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
                      disabled={killingBusy}
                      onClick={() => void submitKill(m.name)}
                    >
                      {killingBusy ? "Killing…" : "Confirm Kill"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className="legion-members-pane">
      <div className="legion-col">
        <div className="members-toolbar">
          <div className="search-wrap">
            <SearchIcon size={13} className="search-icon" />
            <input
              type="search"
              className="search-input"
              placeholder="Search members…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {canMutate && (
            <button
              type="button"
              className="btn xs primary"
              onClick={() => setShowAdd((s) => !s)}
            >
              <PlusIcon size={12} /> {showAdd ? "Close Form" : "Add Worker"}
            </button>
          )}
        </div>

        <div className={`collapse-wrap ${showAdd && canMutate ? "open" : ""}`}>
          <div className="collapse-inner">
            {showAdd && canMutate && (
              <form className="add-worker-form card" onSubmit={(e) => void handleAddWorker(e)}>
                <div className="form-grid">
                  <label className="form-field">
                    <span className="xs muted">Worker Name (what it owns)</span>
                    <input
                      type="text"
                      className="input sm"
                      placeholder="e.g. parser, verifier, ui"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      required
                    />
                  </label>
                  <label className="form-field">
                    <span className="xs muted">Role</span>
                    <DropdownSelect
                      className="sm full"
                      ariaLabel="Role"
                      value={role}
                      onChange={(next) => setRole(next as WorkerRole)}
                      options={["worker", "monitor", "narrator"].map((value) => ({ value, label: value }))}
                    />
                  </label>
                  <label className="form-field">
                    <span className="xs muted">Executor Profile</span>
                    <DropdownSelect
                      className="sm full"
                      ariaLabel="Executor Profile"
                      value={executor}
                      onChange={setExecutor}
                      options={executors.map((ex) => ({ value: ex.name, label: `${ex.name} (${ex.adapter})` }))}
                    />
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
                    <DropdownSelect
                      className="sm full"
                      ariaLabel="Effort"
                      value={effort}
                      onChange={(next) => setEffort(next as "" | EffortLevel)}
                      options={EFFORT_OPTIONS}
                    />
                  </label>
                  <label className="form-field">
                    <span className="xs muted">Workspace</span>
                    <DropdownSelect
                      className="sm full"
                      ariaLabel="Workspace"
                      value={workspace}
                      onChange={(next) => setWorkspace(next as LegionWorkspaceMode)}
                      options={[
                        { value: "inherit", label: "inherit (shared cwd)" },
                        { value: "share", label: "share (isolated worktree)" },
                        { value: "branch", label: "branch (isolated worktree)" },
                      ]}
                    />
                  </label>
                  <label className="form-field">
                    <span className="xs muted">Fork Context From</span>
                    <DropdownSelect
                      className="sm full"
                      ariaLabel="Fork Context From"
                      value={fork}
                      onChange={setFork}
                      options={[
                        { value: "", label: "None (fresh)" },
                        ...members.map((m) => ({ value: m.name, label: `@${m.name}` })),
                      ]}
                    />
                  </label>
                  <label className="form-field">
                    <span className="xs muted">Shard Mode</span>
                    <DropdownSelect
                      className="sm full"
                      ariaLabel="Shard Mode"
                      value={shardMode}
                      onChange={(next) => setShardMode(next as typeof shardMode)}
                      options={[
                        { value: "single", label: "Single worker" },
                        { value: "clones", label: "Homogeneous clones (n)" },
                        { value: "tasks", label: "Task slices (lines)" },
                      ]}
                    />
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
                      onChange={(e) =>
                        setCloneCount(Math.max(2, Math.min(16, Number(e.target.value) || 2)))
                      }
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
                    placeholder="Deterministic brief posted publicly to the legion board…"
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
          </div>
        </div>

        {/* Separated high-density roster groups */}
        {coordinator && matchesQuery(coordinator) && (
          <section className="mgroup mgroup-coord">{renderRow(coordinator, true)}</section>
        )}

        {activeWorkers.length === 0 &&
          standbyWorkers.length === 0 &&
          retiredWorkers.length === 0 &&
          (!coordinator || !matchesQuery(coordinator)) && (
            <div className="empty-state">
              <div>
                {search.trim()
                  ? `No members match "${search.trim()}".`
                  : "No members in this legion yet."}
              </div>
              {search.trim() && (
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => setSearch("")}
                >
                  Clear search
                </button>
              )}
            </div>
          )}

        {!search.trim() &&
          coordinator &&
          activeWorkers.length === 0 &&
          standbyWorkers.length === 0 &&
          retiredWorkers.length === 0 && (
            <div className="empty-state compact">
              <div className="muted xs">
                No specialists deployed yet — add a worker above or via <code>marshai_mission</code>.
              </div>
            </div>
          )}

        {activeWorkers.length > 0 && (
          <section className="mgroup">
            <h3 className="mgroup-h">
              Active <em>{activeWorkers.length}</em>
            </h3>
            <div className="mlist">{activeWorkers.map((w) => renderRow(w, false))}</div>
          </section>
        )}

        {standbyWorkers.length > 0 && (
          <section className="mgroup">
            <h3 className="mgroup-h">
              Standing by <em>{standbyWorkers.length}</em>
            </h3>
            <div className="mlist">{standbyWorkers.map((w) => renderRow(w, false))}</div>
          </section>
        )}

        {retiredWorkers.length > 0 && (
          <section className="mgroup mgroup-retired">
            <button
              type="button"
              className="mgroup-toggle"
              aria-expanded={showRetired}
              onClick={() => setShowRetired((v) => !v)}
            >
              <span>Retired</span>
              <em>{retiredWorkers.length}</em>
              <ChevronRightIcon size={12} className={`ov-chev ${showRetired ? "open" : ""}`} />
            </button>
            <div className={`collapse-wrap ${showRetired ? "open" : ""}`} inert={!showRetired}>
              <div className="collapse-inner">
                <div className="mlist">{retiredWorkers.map((w) => renderRow(w, false))}</div>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
