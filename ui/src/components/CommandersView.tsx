import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type { DashboardCommanderSummary, DashboardLegionListItem, DashboardTaskItem } from "../types";
import { useDashboardPolling } from "../useDashboardPolling";
import {
  formatDurationMs,
  getTaskElapsedMs,
  legionOutcomeChipClass,
  legionOutcomeLabel,
  statusLabel,
} from "../utils";
import type { CommanderOrigin } from "./CommanderReturnCapsule";
import { ChevronLeftIcon, ChevronRightIcon, CrownIcon, ShieldIcon, TerminalIcon } from "./Icons";

interface CommanderData {
  groups: DashboardCommanderSummary[];
  legions: Map<string, DashboardLegionListItem>;
  tasks: Map<string, DashboardTaskItem>;
}

function activeTotal(group: DashboardCommanderSummary) {
  return group.active_missions + group.active_wargames + group.active_standalone_tasks;
}

function order(group: DashboardCommanderSummary) {
  return group.id === null ? 3 : group.is_current ? 0 : activeTotal(group) ? 1 : 2;
}

export function useCommanders(client: DashboardClient | null, includeDetails = false) {
  const [data, setData] = useState<CommanderData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const pending = useRef<Promise<unknown> | null>(null);
  const tasksPending = useRef<Promise<unknown> | null>(null);
  const includeDetailsRef = useRef(includeDetails);
  includeDetailsRef.current = includeDetails;

  const refresh = useCallback(async (options?: { silent: true }) => {
    if (!client || pending.current) return;
    if (!options?.silent) setRefreshing(true);
    const loadTasks = includeDetailsRef.current;
    // Only the rollup covers the full history. Recent Legion and standalone task details are optional.
    const tasksRequest = loadTasks ? client.listTasks({ status: "all", limit: 200 }).catch(() => null) : null;
    if (tasksRequest) tasksPending.current = tasksRequest;
    const request = Promise.all([
      client.listCommanders(),
      client.listLegions(100).catch(() => null),
      tasksRequest ?? Promise.resolve(null),
    ]);
    pending.current = request;
    try {
      const [summary, list, taskList] = await request;
      if (pending.current !== request) return;
      setData(prev => ({
        groups: [...summary.commanders].sort((a, b) => order(a) - order(b)),
        legions: list ? new Map(list.legions.map(item => [item.legion_id, item])) : (prev?.legions ?? new Map()),
        tasks: taskList
          ? new Map(taskList.tasks.filter(task => !task.legion_id).map(task => [task.task_id, task]))
          : (prev?.tasks ?? new Map()),
      }));
      setError(null);
    } catch (err) {
      if (pending.current === request) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (tasksRequest && tasksPending.current === tasksRequest) tasksPending.current = null;
      if (pending.current === request) {
        pending.current = null;
        setRefreshing(false);
      }
    }
  }, [client]);

  useEffect(() => {
    setData(null);
    setError(null);
    void refresh();
    return () => {
      pending.current = null;
      tasksPending.current = null;
    };
  }, [refresh]);

  useEffect(() => {
    if (!client || !includeDetails || tasksPending.current) return;
    const request = client.listTasks({ status: "all", limit: 200 }).catch(() => null);
    tasksPending.current = request;
    void request.then((taskList) => {
      if (tasksPending.current !== request) return;
      tasksPending.current = null;
      if (!taskList) return;
      const tasks = new Map(taskList.tasks.filter(task => !task.legion_id).map(task => [task.task_id, task]));
      setData(prev => (prev ? { ...prev, tasks } : prev));
    });
  }, [client, includeDetails]);

  useDashboardPolling(refresh, client ? 4000 : null);
  const active = data?.groups.reduce((sum, group) => sum + activeTotal(group), 0);
  return { data, error, active, refresh, refreshing };
}

export function commanderKey(group: DashboardCommanderSummary) {
  return group.id === null ? "legacy" : `session:${group.id}`;
}

export function commanderIdentity(group: DashboardCommanderSummary): CommanderOrigin {
  const key = commanderKey(group);
  if (group.id === null) return { key, label: "Legacy / Unassigned", host: "Legacy", isCurrent: false };
  const host = group.host?.trim() || group.client_name?.trim();
  const shortId = group.id.slice(0, 8);
  let label = group.label?.trim() || shortId;
  if (!group.is_current && host) {
    const normalize = (value: string) => value.trim().toLowerCase().replace(/[- ](client|desktop)$/, "");
    const names = [normalize(host), normalize(group.client_name || host)];
    const parts = label.split(/\s*·\s*/);
    while (parts.length && names.includes(normalize(parts[0]))) parts.shift();
    label = parts.join(" · ") || shortId;
  }
  return { key, label, host, isCurrent: group.is_current };
}

function Identity({ group, lobby }: { group: DashboardCommanderSummary; lobby?: boolean }) {
  const { label, host, isCurrent } = commanderIdentity(group);
  const metadata = [group.id && group.id.slice(0, 12), lobby && group.pid && `PID ${group.pid}`].filter(Boolean);
  return (
    <div className="commander-identity">
      <span className="commander-emblem" aria-hidden="true">
        <span className="commander-piece">♞</span>
        {activeTotal(group) > 0 && <span className="ind-dot pulse" />}
      </span>
      <div className="commander-name">
        <div className="commander-name-row">
          <h2 title={label}>{lobby ? <button type="button">{label}</button> : label}</h2>
          {isCurrent ? <span className="chip accent-soft">Current session</span>
            : host && <span className="chip truncate" title={host}>{host}</span>}
        </div>
        {metadata.length > 0 && <span className="mono muted xs" title={group.id ?? undefined}>{metadata.join(" · ")}</span>}
      </div>
      {lobby && <ChevronRightIcon size={16} className="muted" />}
    </div>
  );
}

function LiveStatus({ group }: { group: DashboardCommanderSummary }) {
  const active = activeTotal(group);
  return (
    <div className="commander-status">
      {active ? <span className="chip ok"><span className="ind-dot pulse" />{active} active</span>
        : <span className="chip subtle">Idle</span>}
      {group.waiting_for_human_count > 0 && <span className="chip warn">{group.waiting_for_human_count} waiting for human</span>}
      {group.stalls_count > 0 && <span className="chip err">{group.stalls_count} {group.stalls_count === 1 ? "stall" : "stalls"}</span>}
    </div>
  );
}

function useScrollEdges(contentKey: string | number) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const track = ref.current;
    if (!track) return;
    const left = track.scrollLeft > 1;
    const right = track.scrollWidth - track.clientWidth - track.scrollLeft > 1;
    setEdges(prev => prev.left === left && prev.right === right ? prev : { left, right });
  }, []);
  useLayoutEffect(() => {
    const track = ref.current;
    if (!track) return;
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    return () => observer.disconnect();
  }, [measure, contentKey]);
  const scroll = (direction: number) => (event: React.MouseEvent) => {
    event.stopPropagation();
    const track = ref.current;
    if (track) track.scrollBy({ left: direction * Math.max(60, track.clientWidth - 28) });
  };
  return {
    ...edges, scroll, trackProps: { ref, onScroll: measure },
    className: `commander-rail${edges.left ? " has-left" : ""}${edges.right ? " has-right" : ""}`,
  };
}

const lanes = [
  { title: "Missions", icon: CrownIcon, ids: "mission_ids", count: "missions" },
  { title: "Wargames", icon: ShieldIcon, ids: "wargame_ids", count: "wargames" },
  { title: "Standalone Tasks", icon: TerminalIcon, ids: "standalone_task_ids", count: "standalone_tasks" },
] as const;

function Metrics({ group }: { group: DashboardCommanderSummary }) {
  const rail = useScrollEdges(lanes.map(lane => group[lane.count]).join("/"));
  return (
    <div className={`${rail.className} commander-metrics`}>
      <div className="commander-track" {...rail.trackProps}>
        {lanes.map(({ icon: Icon, count, title }) => {
          const name = count === "standalone_tasks" ? "Tasks" : title;
          return (
            <span className="chip" key={count} title={`${name}: ${group[count]}`} aria-label={`${name}: ${group[count]}`}>
              <Icon size={12} /><span className="commander-metric-name">{name}</span>{group[count]}
            </span>
          );
        })}
      </div>
      {rail.left && <button type="button" className="scroll-left" aria-label="Previous counts" onClick={rail.scroll(-1)}><ChevronLeftIcon size={11} /></button>}
      {rail.right && <button type="button" className="scroll-right" aria-label="Next counts" onClick={rail.scroll(1)}><ChevronRightIcon size={11} /></button>}
    </div>
  );
}

function LegionSummary({ item }: { item: DashboardLegionListItem }) {
  const waiting = item.waiting_for_human_count ?? item.counts.waitingForHuman ?? 0;
  return (
    <>
      <span className="commander-progress mono xs">
        <span><span style={{ width: `${item.progress_pct}%` }} /></span>{item.progress_pct}%
      </span>
      <span className="commander-summary">
        {item.status === "active" && waiting > 0 ? <span className="chip warn">{waiting} waiting for human</span>
          : <span className={legionOutcomeChipClass(item.status, item.outcome)}>{legionOutcomeLabel(item.status, item.outcome)}</span>}
        {item.kind === "wargame" && <span>{item.counts.total} {item.counts.total === 1 ? "candidate" : "candidates"}</span>}
      </span>
    </>
  );
}

interface LaneProps {
  lane: typeof lanes[number];
  ids: string[];
  details: ReadonlyMap<string, DashboardLegionListItem | DashboardTaskItem>;
  nowMs: number;
  onJump: (id: string) => void;
}

function Lane({ lane: { title, icon: Icon }, ids, details, nowMs, onJump }: LaneProps) {
  const rail = useScrollEdges(ids.length);
  return (
    <section className="commander-lane" aria-label={title}>
      <header>
        <h3><Icon size={15} />{title}<span className="chip-count">{ids.length}</span></h3>
        <div className="commander-pager">
          <button type="button" className="icon-btn ghost xs" aria-label={`Previous ${title}`} disabled={!rail.left}
            onClick={rail.scroll(-1)}><ChevronLeftIcon size={14} /></button>
          <button type="button" className="icon-btn ghost xs" aria-label={`Next ${title}`} disabled={!rail.right}
            onClick={rail.scroll(1)}><ChevronRightIcon size={14} /></button>
        </div>
      </header>
      <div className={rail.className}>
        <div className="commander-track" {...rail.trackProps}>
          {!ids.length && <span className="muted xs">No {title.toLowerCase()}</span>}
          {ids.map(id => {
            const item = details.get(id);
            return (
              <button type="button" className="commander-jump" key={id} title={id} onClick={() => onJump(id)}>
                <span className="commander-jump-title"><Icon size={16} /><span>{item?.title || id}</span></span>
                {item && ("progress_pct" in item ? <LegionSummary item={item} /> : (
                  <span className="commander-summary">
                    <span className="truncate">{item.executor}</span>
                    <span className="mono">{formatDurationMs(getTaskElapsedMs(item, nowMs))}</span>
                    <span className={`chip status-${item.status}`}>{statusLabel(item.status)}</span>
                  </span>
                ))}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

interface CommandersViewProps {
  data: CommanderData | null;
  error: string | null;
  nowMs: number;
  selectedKey: string | null;
  lobbyScrollTop: React.RefObject<number>;
  onSelect: (key: string | null) => void;
  onLegion: (id: string, commanderKey: string) => void;
  onTask: (id: string, commanderKey: string) => void;
}

export const CommandersView = React.memo(function CommandersView({
  data, error, nowMs, selectedKey, lobbyScrollTop, onSelect, onLegion, onTask,
}: CommandersViewProps) {
  const scrollRef = useRef<HTMLElement>(null);
  const selected = data?.groups.find(group => commanderKey(group) === selectedKey);
  const inDetail = !!selected;
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = inDetail ? 0 : lobbyScrollTop.current;
  }, [inDetail, lobbyScrollTop]);

  return (
    <main ref={scrollRef} className="commanders-scroll" aria-label="Commanders">
      <div className="commanders-list">
        {error && <div role="alert" className="callout err">Could not refresh Commanders. {error}</div>}
        {!data && !error && <div role="status" className="muted">Loading Commanders…</div>}
        {data?.groups.length === 0 && <div role="status" className="muted">No Legions or standalone tasks yet.</div>}
        {selected && selectedKey && data ? (
          <div className="commander-detail" key={selectedKey}>
            <header className="commander-hero">
              <div className="commander-back-row">
                <button type="button" className="btn xs ghost" onClick={() => onSelect(null)}>← Commanders</button>
                <span className="mono xs muted">{selected.pid ? `PID ${selected.pid}` : "Historical"}</span>
              </div>
              <div className="commander-hero-row">
                <Identity group={selected} />
                <LiveStatus group={selected} />
              </div>
            </header>
            {lanes.map(lane => {
              const taskLane = lane.ids === "standalone_task_ids";
              return <Lane key={lane.ids} lane={lane} ids={selected[lane.ids]} nowMs={nowMs}
                details={taskLane ? data.tasks : data.legions}
                onJump={id => (taskLane ? onTask : onLegion)(id, selectedKey)} />;
            })}
          </div>
        ) : (
          <div className="commander-lobby">
            {data?.groups.map(group => (
              <article key={commanderKey(group)} className={`commander-card${group.id && group.is_current ? " is-current" : ""}`}
                onClick={() => {
                  lobbyScrollTop.current = scrollRef.current?.scrollTop ?? 0;
                  onSelect(commanderKey(group));
                }}>
                <Identity group={group} lobby />
                <div className="commander-bottom">
                  <Metrics group={group} />
                  <LiveStatus group={group} />
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </main>
  );
});
