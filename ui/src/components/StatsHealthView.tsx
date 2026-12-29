import React, { useEffect, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type { DashboardExecutorsResponse, TaskStatsReport } from "../types";
import { formatDurationMs, formatRate, formatTokens } from "../utils";
import { AlertIcon, CheckIcon, RefreshIcon, ShieldIcon } from "./Icons";

interface StatsHealthViewProps {
  client: DashboardClient;
  cwds: Array<{ path: string; name: string; count: number }>;
  refreshTick?: number;
  onRefreshingChange?: (refreshing: boolean) => void;
  onToast: (message: string, tone?: "info" | "success" | "error") => void;
}

export const StatsHealthView: React.FC<StatsHealthViewProps> = ({
  client,
  cwds,
  refreshTick = 0,
  onRefreshingChange,
  onToast,
}) => {
  const [since, setSince] = useState<string>("7d");
  const [cwdFilter, setCwdFilter] = useState<string>("");
  const [stats, setStats] = useState<TaskStatsReport | null>(null);
  const [executors, setExecutors] = useState<DashboardExecutorsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const loadData = async (checkHealth = false) => {
    const seq = ++requestSeq.current;
    setCheckingHealth(checkHealth);
    setLoading(true);
    onRefreshingChange?.(true);
    setError(null);
    try {
      const [s, e] = await Promise.all([
        client.getStats({ since: since === "all" ? undefined : since, cwd: cwdFilter || undefined }),
        client.getExecutors(checkHealth ? { checkHealth: true, force: true } : false),
      ]);
      if (seq !== requestSeq.current) return;
      setStats(s);
      setExecutors(e);
      if (checkHealth) {
        onToast("Executor health checks refreshed", "success");
      }
    } catch (err) {
      if (seq === requestSeq.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeq.current) {
        setLoading(false);
        setCheckingHealth(false);
        onRefreshingChange?.(false);
      }
    }
  };

  useEffect(() => {
    return () => {
      onRefreshingChange?.(false);
    };
  }, [onRefreshingChange]);

  useEffect(() => {
    void loadData(false);
    return () => { requestSeq.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, since, cwdFilter, refreshTick]);

  return (
    <div className="stats-scroll">
      <div className="stats-container">
        <div className="stats-toolbar">
          <div className="segmented sm">
            {[
              { id: "24h", label: "24h" },
              { id: "7d", label: "7d" },
              { id: "30d", label: "30d" },
              { id: "all", label: "All time" },
            ].map((w) => (
              <button
                key={w.id}
                type="button"
                className={since === w.id ? "active" : ""}
                onClick={() => setSince(w.id)}
              >
                {w.label}
              </button>
            ))}
          </div>

          <select
            className="select sm"
            value={cwdFilter}
            onChange={(e) => setCwdFilter(e.target.value)}
            aria-label="Filter stats by repository"
          >
            <option value="">All repositories</option>
            {cwds.map((c) => (
              <option key={c.path} value={c.path}>
                {c.name} ({c.count})
              </option>
            ))}
          </select>

          <span className="action-spacer" />

          <button
            type="button"
            className="btn sm primary"
            disabled={checkingHealth}
            onClick={() => void loadData(true)}
          >
            <ShieldIcon size={13} />
            {checkingHealth ? "Checking CLIs…" : "Check Health"}
          </button>
        </div>

        {error && <div className="callout err">{error}</div>}

        {loading && !stats && (
          <div className="panel-loading">
            <span className="spinner-xs" /> Loading observability stats…
          </div>
        )}

        {stats && (
          <>
            <div className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">Total Tasks</div>
                <div className="kpi-value mono">{stats.summary.total_tasks}</div>
                <div className="kpi-sub">
                  {stats.summary.by_status.running} running · {stats.summary.terminal_tasks} finished
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Success Rate</div>
                <div className="kpi-value mono">{formatRate(stats.summary.success_rate)}</div>
                <div className="kpi-sub">
                  {stats.summary.by_status.completed} ok · {stats.summary.by_status.failed} fail ·{" "}
                  {stats.summary.by_status.timed_out} timeout
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Latency (P50 / P95)</div>
                <div className="kpi-value mono">
                  {formatDurationMs(stats.summary.duration_ms.p50_ms)}
                  <span className="kpi-sep">/</span>
                  {formatDurationMs(stats.summary.duration_ms.p95_ms)}
                </div>
                <div className="kpi-sub">
                  Avg {formatDurationMs(stats.summary.duration_ms.avg_ms)} · Max{" "}
                  {formatDurationMs(stats.summary.duration_ms.max_ms)}
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Tokens Used</div>
                <div className="kpi-value mono">{formatTokens(stats.summary.tokens.total)}</div>
                <div className="kpi-sub">
                  Avg {formatTokens(stats.summary.tokens.avg)} across{" "}
                  {stats.summary.tokens.reported_tasks} reported
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Reviews & Blockers</div>
                <div className="kpi-value mono">{stats.summary.reviews.total_blockers}</div>
                <div className="kpi-sub">
                  {stats.summary.reviews.with_blockers}/{stats.summary.reviews.total} reviews flagged
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Worktree Verified</div>
                <div className="kpi-value mono">
                  {stats.summary.worktrees.total_used > 0
                    ? `${stats.summary.worktrees.verified}/${stats.summary.worktrees.total_used}`
                    : "—"}
                </div>
                <div className="kpi-sub">
                  run {stats.summary.by_kind.run} · resume {stats.summary.by_kind.resume} · review{" "}
                  {stats.summary.by_kind.review}
                </div>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <span className="card-title">Breakdown by Executor</span>
                <span className="muted xs">corrupt skipped: {stats.summary.corrupt_tasks}</span>
              </div>
              <div className="md-table-wrap">
                <table className="stats-table">
                  <thead>
                    <tr>
                      <th>Executor</th>
                      <th>Tasks</th>
                      <th>Success</th>
                      <th>Avg / P95</th>
                      <th>Tokens</th>
                      <th>Blockers</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.by_executor.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="muted center">
                          No tasks in this window.
                        </td>
                      </tr>
                    ) : (
                      stats.by_executor.map((row) => (
                        <tr key={row.executor}>
                          <td>
                            <div className="exec-cell">
                              <strong>{row.executor}</strong>
                              <span className="chip xs subtle">{row.adapter}</span>
                            </div>
                          </td>
                          <td className="mono">{row.total_tasks}</td>
                          <td>
                            <div className="rate-cell">
                              <span className="mono">{formatRate(row.success_rate)}</span>
                              <div className="mini-bar">
                                <div
                                  className="mini-bar-fill"
                                  style={{ width: `${Math.round((row.success_rate ?? 0) * 100)}%` }}
                                />
                              </div>
                            </div>
                          </td>
                          <td className="mono">
                            {formatDurationMs(row.duration_ms.avg_ms)} /{" "}
                            {formatDurationMs(row.duration_ms.p95_ms)}
                          </td>
                          <td className="mono">{formatTokens(row.tokens.total)}</td>
                          <td className="mono">{row.reviews.total_blockers}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}

        {executors && (
          <>
            {executors.server.stale && executors.server.warning && (
              <div className="callout warn">
                <AlertIcon size={15} />
                <div>{executors.server.warning}</div>
              </div>
            )}

            <div className="card">
              <div className="card-header">
                <span className="card-title">Executor Roster</span>
                <span className="muted xs">
                  {executors.health_checked_at
                    ? `Checked ${new Date(executors.health_checked_at).toLocaleTimeString()}`
                    : "Click Check Health to probe CLIs"}
                </span>
              </div>
              <div className="executor-grid">
                {executors.executors.map((ex) => {
                  const healthCls =
                    ex.health?.status === "ready"
                      ? "ok"
                      : ex.health?.status === "needs_auth"
                        ? "warn"
                        : ex.health?.status === "unavailable"
                          ? "err"
                          : "subtle";
                  return (
                    <div key={ex.name} className={`exec-card ${ex.enabled ? "" : "disabled"}`}>
                      <div className="exec-card-top">
                        <div className="exec-card-title">
                          <strong>{ex.name}</strong>
                          {ex.is_default && <span className="chip xs accent">default</span>}
                          {!ex.enabled && <span className="chip xs subtle">disabled</span>}
                        </div>
                        {ex.health ? (
                          <span className={`chip xs ${healthCls}`}>
                            {ex.health.status === "ready" && <CheckIcon size={10} />}
                            {ex.health.status}
                          </span>
                        ) : (
                          <span className="chip xs subtle">{ex.adapter}</span>
                        )}
                      </div>
                      <div className="exec-card-meta mono">
                        {ex.model || ex.command}
                        {ex.effort ? ` · ${ex.effort}` : ""}
                        {ex.sandbox ? ` · ${ex.sandbox}` : ""}
                      </div>
                      {ex.role && <div className="exec-card-role">{ex.role}</div>}
                      {ex.health?.message && (
                        <div className="muted xs exec-health-msg">{ex.health.message}</div>
                      )}
                      {ex.tags && ex.tags.length > 0 && (
                        <div className="tag-row">
                          {ex.tags.map((t) => (
                            <span key={t} className="tag-pill">
                              {t}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <span className="card-title">Runtime & Strategy</span>
                <button
                  type="button"
                  className="icon-btn ghost xs"
                  onClick={() => void loadData(false)}
                  title="Refresh"
                >
                  <RefreshIcon size={12} />
                </button>
              </div>
              <div className="card-body meta-grid">
                <span className="meta-k">Server</span>
                <span className="meta-v mono">v{executors.server.version}</span>
                <span className="meta-k">Strategy</span>
                <span className="meta-v">
                  <span className="chip xs subtle">{executors.strategy.name}</span>{" "}
                  <span className="muted xs">
                    {executors.strategy.installed ? "installed" : "not synced"}
                  </span>
                </span>
                <span className="meta-k">Self-Delegation</span>
                <span className="meta-v">
                  {executors.policy?.allowSelfDelegation ? "Enabled" : "Disabled"}
                </span>
                <span className="meta-k">Config</span>
                <span className="meta-v mono break-all">{executors.config_path}</span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
