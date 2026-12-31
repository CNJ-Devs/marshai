import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type {
  DashboardQuotasResponse,
  ExecutorQuotaEntry,
  QuotaCredits,
  QuotaWindow,
} from "../types";
import { formatRelativeAge, formatTokens } from "../utils";
import { GaugeIcon, RefreshIcon } from "./Icons";

export interface QuotaControlProps {
  client: DashboardClient | null;
  liveCount?: number;
}

type QuotaSeverity = "err" | "warn" | "ok" | "muted";

const STALE_ON_OPEN_MS = 30_000;
const AUTO_REFRESH_MS = 45_000;
const CLOCK_TICK_MS = 10_000;
const LIVE_DROP_DEBOUNCE_MS = 250;

function formatPercent(value: number): string {
  const clamped = Math.max(0, Math.min(100, value));
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function resolveWindowPercents(win: QuotaWindow): {
  usedPct?: number;
  remPct?: number;
  exhausted: boolean;
} {
  const hasUsed = typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent);
  const hasRem = typeof win.remainingPercent === "number" && Number.isFinite(win.remainingPercent);

  let usedPct: number | undefined;
  if (hasUsed) {
    usedPct = Math.max(0, Math.min(100, win.usedPercent!));
  } else if (hasRem) {
    usedPct = Math.max(0, Math.min(100, Math.round((100 - win.remainingPercent!) * 10) / 10));
  }

  let remPct: number | undefined;
  if (hasRem) {
    remPct = Math.max(0, Math.min(100, win.remainingPercent!));
  } else if (usedPct !== undefined) {
    remPct = Math.max(0, Math.min(100, Math.round((100 - usedPct) * 10) / 10));
  }

  const exhausted =
    (remPct !== undefined && remPct <= 0) || (usedPct !== undefined && usedPct >= 100);

  return { usedPct, remPct, exhausted };
}

function entryQuotaState(entry: ExecutorQuotaEntry): {
  exhausted: boolean;
  fullyExhausted: boolean;
  partiallyExhausted: boolean;
  warning: boolean;
  maxUsed?: number;
} {
  if (entry.result.status !== "ok" || entry.result.kind !== "quota") {
    return {
      exhausted: false,
      fullyExhausted: false,
      partiallyExhausted: false,
      warning: false,
    };
  }
  let maxUsed: number | undefined;
  let winExhausted = false;
  let winNonExhausted = false;
  for (const win of entry.result.windows) {
    const { usedPct, exhausted } = resolveWindowPercents(win);
    if (exhausted) {
      winExhausted = true;
    } else if (usedPct !== undefined) {
      winNonExhausted = true;
    }
    if (usedPct !== undefined) {
      maxUsed = maxUsed === undefined ? usedPct : Math.max(maxUsed, usedPct);
    }
  }
  const fullyExhausted =
    entry.result.exhausted === true ||
    (entry.result.exhausted === undefined && winExhausted);
  const partiallyExhausted =
    entry.result.exhausted === false && winExhausted && winNonExhausted;
  const exhausted = fullyExhausted || partiallyExhausted;
  const warning = !exhausted && maxUsed !== undefined && maxUsed >= 80;
  return { exhausted, fullyExhausted, partiallyExhausted, warning, maxUsed };
}

function entrySortTier(entry: ExecutorQuotaEntry): number {
  const { status, kind } = entry.result;
  if (status === "ok" && kind === "quota") return 0;
  if (status === "ok" && (kind === "plan_only" || kind === "usage_stats")) return 1;
  return 2;
}

export function sortQuotaEntries(entries: readonly ExecutorQuotaEntry[]): ExecutorQuotaEntry[] {
  return entries
    .map((entry, idx) => ({ entry, idx, tier: entrySortTier(entry) }))
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx)
    .map((item) => item.entry);
}

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function formatResetCountdown(resetsAt: string | undefined, nowMs: number): {
  label: string;
  exactTitle: string;
} | null {
  if (!resetsAt) return null;
  const trimmed = resetsAt.trim();
  if (!trimmed) return null;
  const isoMatch = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (
    !isoMatch ||
    !isValidCalendarDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]))
  ) {
    return {
      label: trimmed.toLowerCase().startsWith("resets") ? trimmed : `Resets ${trimmed}`,
      exactTitle: trimmed,
    };
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) {
    return {
      label: trimmed.toLowerCase().startsWith("resets") ? trimmed : `Resets ${trimmed}`,
      exactTitle: trimmed,
    };
  }
  const exactTitle = new Date(targetMs).toLocaleString();
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return { label: "Resets soon", exactTitle };
  }
  if (diffMs < 60_000) {
    return { label: "Resets in <1m", exactTitle };
  }
  const totalMins = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) {
    return {
      label: hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`,
      exactTitle,
    };
  }
  if (hours > 0) {
    return {
      label: mins > 0 ? `Resets in ${hours}h ${mins}m` : `Resets in ${hours}h`,
      exactTitle,
    };
  }
  return { label: `Resets in ${mins}m`, exactTitle };
}

function hasDisplayableCredits(credits: QuotaCredits | undefined): credits is QuotaCredits {
  if (!credits) return false;
  if (credits.unlimited || credits.hasCredits) return true;
  const raw = credits.balance?.trim();
  if (!raw) return false;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    return Number.isFinite(num) && num > 0;
  }
  return true;
}

function formatCreditsText(credits: QuotaCredits): string {
  if (credits.unlimited) return "Credits: Unlimited";
  if (credits.balance && credits.balance.trim()) {
    const raw = credits.balance.trim();
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      return `Credits: $${Number(raw).toFixed(2)}`;
    }
    return `Credits: ${raw}`;
  }
  return credits.hasCredits ? "Credits: Available" : "Credits: None";
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function groupWindows(windows: readonly QuotaWindow[]): Array<{
  name: string | null;
  windows: QuotaWindow[];
}> {
  const groups: Array<{ name: string | null; windows: QuotaWindow[] }> = [];
  const byName = new Map<string | null, QuotaWindow[]>();
  for (const win of windows) {
    const key = win.group?.trim() || null;
    let bucket = byName.get(key);
    if (!bucket) {
      bucket = [];
      byName.set(key, bucket);
      groups.push({ name: key, windows: bucket });
    }
    bucket.push(win);
  }
  return groups;
}

function deriveSeverity(data: DashboardQuotasResponse | null): QuotaSeverity {
  if (!data) return "muted";
  const { summary } = data;
  if (summary.exhausted > 0) return "err";
  if (summary.warning > 0) return "warn";
  if (summary.ok > 0 && summary.worst_used_percent !== null) return "ok";
  return "muted";
}

function deriveTriggerTooltip(data: DashboardQuotasResponse | null): string {
  if (!data) return "Executor Quotas";
  const { summary } = data;
  if (summary.exhausted > 0) {
    return `Executor Quotas — ${summary.exhausted} exhausted`;
  }
  if (summary.warning > 0) {
    const worst = summary.worst_used_percent !== null ? ` (${formatPercent(summary.worst_used_percent)}% max used)` : "";
    return `Executor Quotas — ${summary.warning} low${worst}`;
  }
  if (summary.ok > 0 && summary.worst_used_percent !== null) {
    return `Executor Quotas — ${summary.ok} active (${formatPercent(summary.worst_used_percent)}% max used)`;
  }
  return "Executor Quotas";
}

function showExecutorSubtitle(entry: ExecutorQuotaEntry): boolean {
  if (entry.executors.length > 1) return true;
  if (entry.isolated) return true;
  const first = entry.executors[0];
  return Boolean(first && first.toLowerCase() !== entry.adapter.toLowerCase());
}

export const QuotaControl: React.FC<QuotaControlProps> = ({ client, liveCount }) => {
  const canFetch = Boolean(client && typeof client.getQuotas === "function");
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<DashboardQuotasResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dataRef = useRef<DashboardQuotasResponse | null>(null);
  const inFlightRef = useRef<{ seq: number; forced: boolean } | null>(null);
  const pendingForceRef = useRef(false);
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const prevLiveCountRef = useRef<number | undefined>(liveCount);
  const liveDropTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingForceRef.current = false;
      if (liveDropTimerRef.current !== null) {
        window.clearTimeout(liveDropTimerRef.current);
        liveDropTimerRef.current = null;
      }
    };
  }, []);

  const fetchQuotas = useCallback(
    async (force = false) => {
      if (!client || typeof client.getQuotas !== "function") return;
      if (inFlightRef.current) {
        if (!force) return;
        if (inFlightRef.current.forced) {
          pendingForceRef.current = true;
          return;
        }
      }
      const seq = ++reqSeqRef.current;
      inFlightRef.current = { seq, forced: force };
      if (!dataRef.current) setLoading(true);
      setRefreshing(true);
      let shouldFollowUp = false;
      try {
        const res = await client.getQuotas(force ? { force: true } : undefined);
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        dataRef.current = res;
        setData(res);
        setError(null);
        setNowMs(Date.now());
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && inFlightRef.current?.seq === seq) {
          inFlightRef.current = null;
          if (pendingForceRef.current) {
            pendingForceRef.current = false;
            shouldFollowUp = true;
          } else {
            setLoading(false);
            setRefreshing(false);
          }
        }
      }
      if (shouldFollowUp && mountedRef.current) {
        void fetchQuotas(true);
      }
    },
    [client]
  );

  // Quiet non-forced check once on mount so the topbar status dot reflects live warnings/exhaustion.
  useEffect(() => {
    if (!canFetch) return;
    void fetchQuotas(false);
  }, [canFetch, fetchQuotas]);

  // Refresh when opened (if missing or older than 30s) and poll every 45s while open.
  useEffect(() => {
    if (!open) return;
    const now = Date.now();
    setNowMs(now);
    if (canFetch) {
      const current = dataRef.current;
      if (!current) {
        void fetchQuotas(false);
      } else {
        const checkedMs = Date.parse(current.checked_at);
        if (!Number.isFinite(checkedMs) || now - checkedMs >= STALE_ON_OPEN_MS) {
          void fetchQuotas(true);
        }
      }
    }
    const clockTimer = window.setInterval(() => {
      setNowMs(Date.now());
    }, CLOCK_TICK_MS);
    const refreshTimer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") {
        void fetchQuotas(true);
      }
    }, AUTO_REFRESH_MS);
    return () => {
      window.clearInterval(clockTimer);
      window.clearInterval(refreshTimer);
    };
  }, [open, canFetch, fetchQuotas]);

  // Dismiss on Escape or outside pointerdown/click while open.
  useEffect(() => {
    if (!open) return;
    const onOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (!target || !target.isConnected) return;
      if (rootRef.current && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("click", onOutside);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("click", onOutside);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  // Trigger a debounced forced refresh whenever liveCount drops (task/worker completion).
  useEffect(() => {
    const prev = prevLiveCountRef.current;
    prevLiveCountRef.current = liveCount;
    if (!canFetch) return;
    if (typeof prev === "number" && typeof liveCount === "number" && liveCount < prev) {
      if (liveDropTimerRef.current !== null) {
        window.clearTimeout(liveDropTimerRef.current);
      }
      liveDropTimerRef.current = window.setTimeout(() => {
        liveDropTimerRef.current = null;
        void fetchQuotas(true);
      }, LIVE_DROP_DEBOUNCE_MS);
    }
  }, [liveCount, canFetch, fetchQuotas]);

  const severity = useMemo(() => deriveSeverity(data), [data]);
  const triggerTooltip = useMemo(() => deriveTriggerTooltip(data), [data]);
  const sortedEntries = useMemo(
    () => (data ? sortQuotaEntries(data.entries) : []),
    [data]
  );

  const headerStatusBadge = useMemo(() => {
    if (!data) return null;
    const { summary } = data;
    if (summary.exhausted > 0) {
      return { text: `${summary.exhausted} exhausted`, tone: "err" as const };
    }
    if (summary.warning > 0) {
      return { text: `${summary.warning} low`, tone: "warn" as const };
    }
    if (summary.ok > 0) {
      return { text: `${summary.ok} active`, tone: "ok" as const };
    }
    if (summary.needs_auth > 0) {
      return { text: `${summary.needs_auth} needs auth`, tone: "warn" as const };
    }
    return null;
  }, [data]);

  const freshnessLabel = useMemo(() => {
    if (refreshing) return "Checking…";
    if (!data?.checked_at) return loading ? "Checking…" : "";
    return `Updated ${formatRelativeAge(data.checked_at, nowMs)}`;
  }, [data?.checked_at, loading, nowMs, refreshing]);

  return (
    <div ref={rootRef} className="quota-control">
      <button
        ref={triggerRef}
        type="button"
        className={`quota-trigger-pill severity-${severity}${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="marshai-quota-panel"
        title={triggerTooltip}
        onClick={() => setOpen((prev) => !prev)}
      >
        <GaugeIcon size={12} className="quota-trigger-icon" />
        <span className={`quota-status-dot severity-${severity}`} aria-hidden="true" />
        <span className="quota-trigger-label">Quota</span>
      </button>

      {open && (
        <section
          id="marshai-quota-panel"
          className="quota-panel"
          role="dialog"
          aria-label="Executor Quotas"
        >
          <header className="quota-panel-head">
            <div className="quota-panel-title-wrap">
              <span className="quota-panel-title">Quotas</span>
              {headerStatusBadge && (
                <span className={`quota-badge tone-${headerStatusBadge.tone}`}>
                  {headerStatusBadge.text}
                </span>
              )}
            </div>
            <div className="quota-panel-controls">
              {freshnessLabel && (
                <span className="quota-freshness mono muted">{freshnessLabel}</span>
              )}
              <button
                type="button"
                className="btn ghost xs quota-refresh-btn"
                aria-label="Refresh quotas"
                disabled={!canFetch || refreshing}
                onClick={() => void fetchQuotas(true)}
              >
                <RefreshIcon size={11} className={refreshing ? "spin" : ""} />
                <span>Refresh</span>
              </button>
            </div>
          </header>

          <div className="quota-panel-body">
            {error && !data ? (
              <div className="quota-empty-state is-error">
                <div className="quota-error-msg">{error}</div>
                <button
                  type="button"
                  className="btn ghost xs"
                  disabled={!canFetch || refreshing}
                  onClick={() => void fetchQuotas(true)}
                >
                  Retry
                </button>
              </div>
            ) : loading && !data ? (
              <div className="quota-empty-state">
                <span className="spinner-xs" aria-hidden="true" />
                <span>Checking executor quotas…</span>
              </div>
            ) : sortedEntries.length === 0 ? (
              <div className="quota-empty-state">
                <span>No enabled executors configured.</span>
              </div>
            ) : (
              <>
                {error && (
                  <div className="quota-error-banner">
                    <span className="truncate" title={error}>{error}</span>
                    <button
                      type="button"
                      className="link-btn xs"
                      disabled={!canFetch || refreshing}
                      onClick={() => void fetchQuotas(true)}
                    >
                      Retry
                    </button>
                  </div>
                )}

                <div className="quota-cards">
                  {sortedEntries.map((entry) => {
                    const { result } = entry;
                    const state = entryQuotaState(entry);
                    const cardToneClass = state.exhausted
                      ? "is-exhausted"
                      : state.warning
                        ? "is-warning"
                        : "";
                    const windowGroups =
                      result.status === "ok" && result.kind === "quota"
                        ? groupWindows(result.windows)
                        : [];

                    return (
                      <article
                        key={entry.key}
                        className={`quota-card ${cardToneClass}`}
                        data-quota-key={entry.key}
                      >
                        <div className="quota-card-head">
                          <div className="quota-card-ident">
                            <span className="quota-card-name">{entry.display_name}</span>
                            {result.plan && (
                              <span className="quota-badge tone-subtle">{result.plan}</span>
                            )}
                            {entry.isolated && (
                              <span className="quota-badge tone-isolated">isolated</span>
                            )}
                          </div>
                          <div className="quota-card-status">
                            {result.status === "ok" && result.kind === "quota" && state.fullyExhausted && (
                              <span className="quota-badge tone-err">Exhausted</span>
                            )}
                            {result.status === "ok" && result.kind === "quota" && state.partiallyExhausted && (
                              <span className="quota-badge tone-err">Partially exhausted</span>
                            )}
                            {result.status === "ok" && result.kind === "quota" && state.warning && (
                              <span className="quota-badge tone-warn">Low</span>
                            )}
                            {result.status === "ok" && result.kind === "plan_only" && (
                              <span className="quota-badge tone-subtle">Plan only</span>
                            )}
                            {result.status === "ok" && result.kind === "usage_stats" && (
                              <span className="quota-badge tone-info">
                                {result.usageStats?.periodDays ?? 7}d stats
                              </span>
                            )}
                            {result.status === "needs_auth" && (
                              <span className="quota-badge tone-warn">Needs auth</span>
                            )}
                            {result.status === "unavailable" && (
                              <span className="quota-badge tone-muted">Unavailable</span>
                            )}
                            {result.status === "unsupported" && (
                              <span className="quota-badge tone-muted">Unsupported</span>
                            )}
                            {result.status === "error" && (
                              <span className="quota-badge tone-err">Probe failed</span>
                            )}
                          </div>
                        </div>

                        {showExecutorSubtitle(entry) && (
                          <div className="quota-card-executors mono muted xs">
                            {entry.executors.join(" · ")}
                          </div>
                        )}

                        {result.status === "ok" && result.kind === "quota" && (
                          <div className="quota-windows">
                            {windowGroups.map((group, gIdx) => {
                              const hideGroupTitle =
                                Boolean(group.name) &&
                                windowGroups.length === 1 &&
                                (group.name!.toLowerCase() === entry.adapter.toLowerCase() ||
                                  group.name!.toLowerCase() === entry.display_name.toLowerCase());
                              return (
                                <div
                                  key={group.name ?? `group-${gIdx}`}
                                  className="quota-window-group"
                                >
                                  {group.name && !hideGroupTitle && (
                                    <div className="quota-group-title">{group.name}</div>
                                  )}
                                  {group.windows.map((win) => {
                                    const { usedPct, remPct, exhausted } = resolveWindowPercents(win);
                                    const barTone =
                                      exhausted || (usedPct !== undefined && usedPct >= 95)
                                        ? "err"
                                        : usedPct !== undefined && usedPct >= 80
                                          ? "warn"
                                          : "ok";
                                    const resetInfo = formatResetCountdown(win.resetsAt, nowMs);
                                    return (
                                      <div key={win.id} className="quota-window-row">
                                        <div className="quota-window-meta">
                                          <span className="quota-window-label">
                                            {win.label || win.window || win.id}
                                          </span>
                                          <span
                                            className={`quota-window-value mono tone-${barTone}`}
                                            title={
                                              usedPct !== undefined
                                                ? `${formatPercent(usedPct)}% used`
                                                : undefined
                                            }
                                          >
                                            {exhausted
                                              ? "Exhausted"
                                              : remPct !== undefined
                                                ? `${formatPercent(remPct)}% left`
                                                : "—"}
                                          </span>
                                        </div>
                                        {usedPct !== undefined && (
                                          <div
                                            className="quota-bar"
                                            role="progressbar"
                                            aria-valuenow={Math.round(usedPct)}
                                            aria-valuemin={0}
                                            aria-valuemax={100}
                                            aria-label={`${win.label || win.id} used`}
                                          >
                                            <div
                                              className={`quota-bar-fill tone-${barTone}`}
                                              style={{ width: `${usedPct}%` }}
                                            />
                                          </div>
                                        )}
                                        {resetInfo && (
                                          <div
                                            className="quota-window-reset muted xs"
                                            title={resetInfo.exactTitle}
                                          >
                                            {resetInfo.label}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })}

                            {hasDisplayableCredits(result.credits) && (
                              <div className="quota-credits mono xs">
                                {formatCreditsText(result.credits)}
                              </div>
                            )}

                            {result.note && (
                              <div className="quota-note muted xs">{result.note}</div>
                            )}
                          </div>
                        )}

                        {result.status === "ok" && result.kind === "plan_only" && (
                          <>
                            {hasDisplayableCredits(result.credits) && (
                              <div className="quota-credits mono xs">
                                {formatCreditsText(result.credits)}
                              </div>
                            )}
                            <div className="quota-note muted xs">
                              {result.note ||
                                "Subscription plan detected; CLI does not report remaining quota percentages."}
                            </div>
                          </>
                        )}

                        {result.status === "ok" && result.kind === "usage_stats" && (
                          <div className="quota-stats-wrap">
                            {result.usageStats && (
                              <div className="quota-stats-grid">
                                {result.usageStats.sessions !== undefined && (
                                  <div className="quota-stat-cell">
                                    <span className="quota-stat-k muted">Sessions</span>
                                    <span className="quota-stat-v mono">
                                      {result.usageStats.sessions}
                                    </span>
                                  </div>
                                )}
                                {result.usageStats.prompts !== undefined && (
                                  <div className="quota-stat-cell">
                                    <span className="quota-stat-k muted">Prompts</span>
                                    <span className="quota-stat-v mono">
                                      {result.usageStats.prompts}
                                    </span>
                                  </div>
                                )}
                                {result.usageStats.tokens !== undefined && (
                                  <div className="quota-stat-cell">
                                    <span className="quota-stat-k muted">Tokens</span>
                                    <span className="quota-stat-v mono">
                                      {formatTokens(result.usageStats.tokens.total)}
                                    </span>
                                  </div>
                                )}
                                {result.usageStats.costUsd !== undefined && (
                                  <div className="quota-stat-cell">
                                    <span className="quota-stat-k muted">Cost</span>
                                    <span className="quota-stat-v mono">
                                      {formatUsd(result.usageStats.costUsd)}
                                    </span>
                                  </div>
                                )}
                              </div>
                            )}
                            {result.usageStats?.models && result.usageStats.models.length > 0 && (
                              <div className="quota-models-list">
                                {result.usageStats.models.slice(0, 3).map((model) => {
                                  const displayId =
                                    model.provider && !model.id.startsWith(`${model.provider}/`)
                                      ? `${model.provider}/${model.id}`
                                      : model.id;
                                  const titleId = model.variant
                                    ? `${displayId} (${model.variant})`
                                    : displayId;
                                  return (
                                    <div
                                      key={`${model.provider ?? ""}:${model.id}:${model.variant ?? ""}`}
                                      className="quota-model-row xs"
                                    >
                                      <span className="quota-model-id mono truncate" title={titleId}>
                                        {displayId}
                                      </span>
                                      <span className="quota-model-meta mono muted">
                                        {model.tokens !== undefined
                                          ? formatTokens(model.tokens.total)
                                          : ""}
                                        {model.tokens !== undefined && model.costUsd !== undefined
                                          ? " · "
                                          : ""}
                                        {model.costUsd !== undefined
                                          ? formatUsd(model.costUsd)
                                          : ""}
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                            {result.note && (
                              <div className="quota-note muted xs">{result.note}</div>
                            )}
                          </div>
                        )}

                        {(result.status === "needs_auth" ||
                          result.status === "unavailable" ||
                          result.status === "unsupported" ||
                          result.status === "error") && (
                          <div className="quota-note muted xs">
                            {result.error ||
                              result.note ||
                              (result.status === "needs_auth"
                                ? "Sign in required to inspect quota."
                                : result.status === "unsupported"
                                  ? "Quota telemetry is not supported for this adapter."
                                  : "Quota telemetry unavailable.")}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </section>
      )}
    </div>
  );
};
