import React, { useCallback, useEffect, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type { DashboardCommanderSummary, DashboardLegionListItem, DashboardTaskItem } from "../types";
import { useDashboardPolling } from "../useDashboardPolling";
import { ChevronRightIcon, UsersIcon } from "./Icons";

interface CommanderData {
  groups: DashboardCommanderSummary[];
  legions: Map<string, DashboardLegionListItem>;
}

function order(group: DashboardCommanderSummary) {
  return group.id === null ? 2 : group.is_current ? 0 : 1;
}

export function useCommanders(client: DashboardClient | null) {
  const [data, setData] = useState<CommanderData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const pending = useRef<Promise<unknown> | null>(null);

  const refresh = useCallback(async (options?: { silent: true }) => {
    if (!client || pending.current) return;
    if (!options?.silent) setRefreshing(true);
    // Only the rollup covers the full history. Recent Legion details are optional.
    const request = Promise.all([client.listCommanders(), client.listLegions(100).catch(() => null)]);
    pending.current = request;
    try {
      const [summary, list] = await request;
      if (pending.current !== request) return;
      setData({
        groups: [...summary.commanders].sort((a, b) => order(a) - order(b)),
        legions: new Map(list?.legions.map(item => [item.legion_id, item])),
      });
      setError(null);
    } catch (err) {
      if (pending.current === request) setError(err instanceof Error ? err.message : String(err));
    } finally {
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
    return () => { pending.current = null; };
  }, [refresh]);
  useDashboardPolling(refresh, client ? 4000 : null);
  const active = data?.groups.reduce((sum, group) =>
    sum + group.active_missions + group.active_wargames + group.active_standalone_tasks, 0);
  return { data, error, active, refresh, refreshing };
}

interface WorkListProps {
  title: string;
  ids: string[];
  active: number;
  details: ReadonlyMap<string, DashboardLegionListItem | DashboardTaskItem>;
  onJump: (id: string) => void;
}

function WorkList({ title, ids, active, details, onJump }: WorkListProps) {
  const [expanded, setExpanded] = useState(false);
  const preview = 5;
  return (
    <section className="commander-work" aria-label={title}>
      <h3>
        <span>{title} <span className="mono muted">({ids.length})</span></span>{" "}
        <span className={active ? "chip xs ok" : "xs muted"}>{active} active</span>
      </h3>
      {(expanded ? ids : ids.slice(0, preview)).map(id => {
        const item = details.get(id);
        return (
          <button type="button" className="commander-jump" key={id} title={id} onClick={() => onJump(id)}>
            <span className={item ? "" : "mono xs"}>{item?.title || id}</span>
            {item && "progress_pct" in item && <span className="mono muted xs">{item.progress_pct}%</span>}
            <ChevronRightIcon size={12} />
          </button>
        );
      })}
      {ids.length > preview && (
        <button type="button" className="btn ghost xs" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show less" : `Show all ${ids.length}`}
        </button>
      )}
    </section>
  );
}

interface CommandersViewProps {
  data: CommanderData | null;
  error: string | null;
  tasks: DashboardTaskItem[];
  onLegion: (id: string) => void;
  onTask: (id: string) => void;
}

export const CommandersView = React.memo(function CommandersView({
  data, error, tasks, onLegion, onTask,
}: CommandersViewProps) {
  const standalone = new Map(tasks.filter(task => !task.legion_id).map(task => [task.task_id, task]));
  return (
    <main className="commanders-scroll" aria-label="Commanders">
      <div className="commanders-list">
        {error && <div role="alert" className="callout err">Could not refresh Commanders. {error}</div>}
        {!data && !error && <div role="status" className="muted">Loading Commanders…</div>}
        {data?.groups.length === 0 && <div role="status" className="muted">No Legions or standalone tasks yet.</div>}
        {data?.groups.map(group => {
          const current = group.id !== null && group.is_current;
          const label = group.id === null ? "Legacy / Unassigned" : group.label || group.client_name || group.host || group.id;
          return (
            <article key={group.id === null ? "legacy" : `session:${group.id}`}
              className={`commander-card${current ? " is-current" : ""}`}>
              <header>
                <div className="commander-identity">
                  <h2><UsersIcon size={15} />{label}</h2>
                  {current && <span className="chip xs accent-soft">Current session</span>}
                  {group.id && label !== group.id && <span className="mono muted xs">{group.id}</span>}
                </div>
                <div className="commander-alerts">
                  <span className={group.waiting_for_human_count ? "chip xs warn" : "xs muted"}>
                    {group.waiting_for_human_count} waiting for human
                  </span>
                  <span className={group.stalls_count ? "chip xs err" : "xs muted"}>
                    {group.stalls_count} {group.stalls_count === 1 ? "stall" : "stalls"}
                  </span>
                </div>
              </header>
              <div className="commander-columns">
                <WorkList title="Missions" ids={group.mission_ids} active={group.active_missions}
                  details={data.legions} onJump={onLegion} />
                <WorkList title="Wargames" ids={group.wargame_ids} active={group.active_wargames}
                  details={data.legions} onJump={onLegion} />
                <WorkList title="Standalone Tasks" ids={group.standalone_task_ids} active={group.active_standalone_tasks}
                  details={standalone} onJump={onTask} />
              </div>
            </article>
          );
        })}
      </div>
    </main>
  );
});
