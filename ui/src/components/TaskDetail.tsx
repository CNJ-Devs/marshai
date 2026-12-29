import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import { MarkdownView } from "../markdown";
import type {
  DashboardTaskDetail,
  DashboardTaskItem,
  RawLogLine,
  TaskGitDiffReport,
  TimelineEvent,
} from "../types";
import { useDashboardPolling } from "../useDashboardPolling";
import {
  buildResumePrompt,
  buildTriagePrompt,
  copyText,
  editorSchemeOpenLabel,
  formatBytes,
  formatDurationMs,
  formatRelativeAge,
  formatTokens,
  getTaskElapsedMs,
  livenessLabel,
  resolveTaskFilePath,
  shortTaskId,
  statusLabel,
} from "../utils";
import { HumanInterventionBanner } from "./HumanInterventionBanner";
import {
  ActivityIcon,
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalIcon,
  FileIcon,
  GitBranchIcon,
  MessageIcon,
  PinIcon,
  RefreshIcon,
  StopIcon,
  TerminalIcon,
} from "./Icons";

export type DetailTab = "overview" | "activity" | "raw" | "git";
type ActivityFilter = "all" | "commentary" | "command" | "file_change" | "error";

interface TaskDetailProps {
  client: DashboardClient;
  taskId?: string;
  taskSummary: DashboardTaskItem | null;
  nowMs: number;
  isNarrow: boolean;
  onBack: () => void;
  onBackToLegion?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSelectTask: (taskId: string) => void;
  onTaskChanged: () => void;
  onToast: (message: string, tone?: "info" | "success" | "error") => void;
}

function mergeEvents(existing: TimelineEvent[], incoming: TimelineEvent[]): TimelineEvent[] {
  if (incoming.length === 0) return existing;
  const next = [...existing];
  const indexById = new Map<string, number>();
  next.forEach((ev, idx) => indexById.set(ev.id, idx));

  for (const ev of incoming) {
    const found = indexById.get(ev.id);
    if (found !== undefined) {
      const prev = next[found]!;
      next[found] = {
        ...prev,
        ...ev,
        title: ev.title && ev.title !== "Tool result" && ev.title !== "Tool error" ? ev.title : prev.title,
        command: ev.command ?? prev.command,
        detail: ev.detail ?? prev.detail,
        detail_truncated: ev.detail_truncated ?? prev.detail_truncated,
        line_number: prev.line_number,
      };
    } else {
      indexById.set(ev.id, next.length);
      next.push(ev);
    }
  }
  return next;
}

function offsetLines<T extends { line_number: number }>(lines: T[], offset: number): T[] {
  return lines.map((line) => ({ ...line, line_number: line.line_number + offset }));
}

const EventRow: React.FC<{
  event: TimelineEvent;
  onOpenLink?: (url: string) => void;
  defaultOpen?: boolean;
}> = ({ event, onOpenLink, defaultOpen = false }) => {
  const [open, setOpen] = useState(defaultOpen || event.kind === "error");
  const hasDetail = Boolean(event.detail && event.detail.trim().length > 0);

  const icon =
    event.kind === "command" ? (
      <TerminalIcon size={13} />
    ) : event.kind === "commentary" ? (
      <MessageIcon size={13} />
    ) : event.kind === "file_change" ? (
      <FileIcon size={13} />
    ) : event.kind === "error" ? (
      <AlertIcon size={13} />
    ) : (
      <ActivityIcon size={13} />
    );

  return (
    <div className={`tl-item tl-${event.kind} tl-status-${event.status}`}>
      <div className="tl-gutter">
        <span className="tl-node">
          {event.status === "running" ? <span className="spinner-xs" /> : icon}
        </span>
        <span className="tl-line" />
      </div>
      <div className="tl-body">
        <button
          type="button"
          className={`tl-head ${hasDetail ? "clickable" : ""}`}
          onClick={() => hasDetail && setOpen((v) => !v)}
          aria-expanded={hasDetail ? open : undefined}
        >
          <span className="tl-title">{event.title}</span>
          <span className="tl-meta">
            {event.phase && <span className="chip xs subtle">{event.phase}</span>}
            {event.kind === "command" && event.exit_code !== undefined && event.exit_code !== null && (
              <span className={`chip xs ${event.exit_code === 0 ? "ok" : "err"}`}>
                exit {event.exit_code}
              </span>
            )}
            {event.kind === "command" && event.status === "running" && (
              <span className="chip xs running">running</span>
            )}
            <span className="tl-lineno">L{event.line_number}</span>
            {hasDetail && (
              <ChevronDownIcon size={12} className={`chev ${open ? "open" : ""}`} />
            )}
          </span>
        </button>
        {open && hasDetail && (
          <div className="tl-detail">
            {event.kind === "commentary" ? (
              <MarkdownView source={event.detail!} onOpenLink={onOpenLink} />
            ) : (
              <pre className="mono-pre">{event.detail}</pre>
            )}
            {event.detail_truncated && (
              <div className="trunc-note">Output truncated for responsiveness. View Raw Log or log file for full text.</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export const TaskDetail: React.FC<TaskDetailProps> = (props) => {
  const taskId = props.taskId ?? props.taskSummary?.task_id;
  return taskId ? <TaskPane key={taskId} {...props} taskId={taskId} /> : null;
};

const TaskPane: React.FC<TaskDetailProps & { taskId: string }> = ({
  client,
  taskId,
  taskSummary,
  nowMs,
  isNarrow,
  onBack,
  onBackToLegion,
  onPrev,
  onNext,
  onSelectTask,
  onTaskChanged,
  onToast,
}) => {
  const [activeTab, setActiveTab] = useState<DetailTab | null>(null);
  const [detail, setDetail] = useState<DashboardTaskDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(true);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const [outputMode, setOutputMode] = useState<"rendered" | "raw" | null>(null);

  // Log state (Activity + Raw)
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [rawLines, setRawLines] = useState<RawLogLine[]>([]);
  const [logMeta, setLogMeta] = useState<{
    fileSize: number;
    startByte: number;
    nextCursorByte: number;
    hasMoreBefore: boolean;
    eventsTruncated: boolean;
    inFlightCount: number;
    exists: boolean;
  }>({
    fileSize: 0,
    startByte: 0,
    nextCursorByte: 0,
    hasMoreBefore: false,
    eventsTruncated: false,
    inFlightCount: 0,
    exists: true,
  });
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>("all");
  const [autoFollow, setAutoFollow] = useState(true);
  const [rawWrap, setRawWrap] = useState(false);

  // Git diff state (strictly on-demand)
  const [diffReport, setDiffReport] = useState<TaskGitDiffReport | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  // Inline confirm cancel & triage state
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [triaging, setTriaging] = useState(false);

  const cursorRef = useRef<number | null>(null);
  const lineCountRef = useRef(0);
  const logLimitsRef = useRef({ events: 400, lines: 800 });
  const logRequestRef = useRef<{ flush: boolean } | null>(null);
  const logScrollRef = useRef<HTMLDivElement | null>(null);
  const activeTaskIdRef = useRef<string | null>(taskId);
  const currentTask = taskSummary && taskSummary.status !== "running" && detail?.task.status === "running"
    ? taskSummary
    : detail?.task ?? taskSummary;
  const isRunning = currentTask?.status === "running";

  useEffect(() => {
    activeTaskIdRef.current = taskId;
    return () => {
      activeTaskIdRef.current = null;
      logRequestRef.current = null;
    };
  }, [taskId]);

  useEffect(() => {
    if (currentTask && !activeTab) setActiveTab(isRunning ? "activity" : "overview");
  }, [activeTab, currentTask, isRunning]);

  const detailRequestRef = useRef<Promise<DashboardTaskDetail> | null>(null);
  const loadDetail = useCallback(async () => {
    if (detailRequestRef.current) return;
    const request = client.getTaskDetail(taskId);
    detailRequestRef.current = request;
    try {
      const res = await request;
      if (detailRequestRef.current !== request) return;
      setDetail(res);
      setDetailError(null);
    } catch (err) {
      if (detailRequestRef.current === request) {
        setDetailError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (detailRequestRef.current === request) {
        detailRequestRef.current = null;
        setDetailLoading(false);
      }
    }
  }, [client, taskId]);

  const intervention = taskSummary?.human_intervention;
  useEffect(() => {
    void loadDetail();
    return () => { detailRequestRef.current = null; };
  }, [
    loadDetail, taskSummary?.status, taskSummary?.updated_at, intervention?.active_takeover,
    intervention?.tier, intervention?.reason, intervention?.reason_code, intervention?.editor_url,
    intervention?.remediation.message, intervention?.remediation.command,
  ]);
  // Off-list tasks have no summary poll to surface a new takeover after completion.
  const detailPollMs = detailError ? 5000 : taskSummary ? null
    : isRunning || currentTask?.human_intervention ? 2500 : 15000;
  useDashboardPolling(loadDetail, detailPollMs);
  const bannerTask = detailError && taskSummary ? taskSummary : currentTask;

  const fetchLogWindow = async (opts: { incremental?: boolean; beforeByte?: number } = {}) => {
    if (logRequestRef.current) return;
    const reqTaskId = taskId;
    const request = { flush: false };
    logRequestRef.current = request;
    const isCurrent = () => activeTaskIdRef.current === reqTaskId && logRequestRef.current === request;
    if (!opts.incremental) setLogLoading(true);
    try {
      const res = await client.getTaskLog({
        taskId: reqTaskId,
        mode: "both",
        cursorByte: opts.incremental && cursorRef.current !== null ? cursorRef.current : undefined,
        beforeByte: opts.beforeByte,
      });
      if (!isCurrent()) return;
      // Line numbers restart in each bounded byte window, including any truncated prefix.
      const lineCount = res.raw_lines.at(-1)?.line_number ?? 0;
      if (opts.beforeByte !== undefined) {
        setAutoFollow(false);
        logLimitsRef.current.events += res.events.length;
        logLimitsRef.current.lines += res.raw_lines.length;
        setEvents((prev) => mergeEvents(res.events, offsetLines(prev, lineCount)));
        setRawLines((prev) => [...res.raw_lines, ...offsetLines(prev, lineCount)]);
        lineCountRef.current += lineCount;
        setLogMeta((prev) => ({
          ...prev,
          startByte: Math.min(prev.startByte, res.start_byte),
          hasMoreBefore: res.has_more_before,
          fileSize: res.file_size,
          exists: res.exists,
        }));
      } else if (opts.incremental) {
        if (res.events.length > 0 || res.raw_lines.length > 0) {
          const offset = lineCountRef.current;
          const incoming = offsetLines(res.events, offset);
          const lines = offsetLines(res.raw_lines, offset);
          const { events: eventLimit, lines: lineLimit } = logLimitsRef.current;
          setEvents((prev) => mergeEvents(prev, incoming).slice(-eventLimit));
          setRawLines((prev) => [...prev, ...lines].slice(-lineLimit));
          lineCountRef.current += lineCount;
        }
        cursorRef.current = res.next_cursor_byte;
        setLogMeta((prev) => ({
          ...prev,
          fileSize: res.file_size,
          nextCursorByte: res.next_cursor_byte,
          inFlightCount: res.in_flight_count,
          exists: res.exists,
        }));
      } else {
        setEvents(res.events);
        setRawLines(res.raw_lines);
        lineCountRef.current = lineCount;
        cursorRef.current = res.next_cursor_byte;
        setLogMeta({
          fileSize: res.file_size,
          startByte: res.start_byte,
          nextCursorByte: res.next_cursor_byte,
          hasMoreBefore: res.has_more_before,
          eventsTruncated: res.events_truncated,
          inFlightCount: res.in_flight_count,
          exists: res.exists,
        });
      }
      setLogError(null);
    } catch (err) {
      if (isCurrent()) setLogError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrent()) {
        logRequestRef.current = null;
        if (!opts.incremental) setLogLoading(false);
        if (request.flush) void fetchLogWindow({ incremental: cursorRef.current !== null });
      }
    }
  };

  const wasRunning = useRef(isRunning);
  useEffect(() => {
    const finished = wasRunning.current && !isRunning;
    wasRunning.current = isRunning;
    if (finished) {
      // A poll begun before completion can still be holding back the last partial line.
      if (logRequestRef.current) logRequestRef.current.flush = true;
      else if (cursorRef.current !== null) void fetchLogWindow({ incremental: true });
    }
    if (activeTab !== "activity" && activeTab !== "raw") return;
    if (cursorRef.current === null) {
      void fetchLogWindow();
    }
    if (!isRunning) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void fetchLogWindow({ incremental: true });
    }, 2000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, taskId, isRunning]);

  // Auto-scroll to bottom on new live events when follow mode is enabled
  useEffect(() => {
    if (!autoFollow || !isRunning) return;
    if (activeTab !== "activity" && activeTab !== "raw") return;
    const el = logScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [events.length, rawLines.length, autoFollow, isRunning, activeTab]);

  // On-demand Git diff loader (guarded against stale task switches)
  const loadDiff = async () => {
    const reqTaskId = taskId;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const report = await client.getTaskDiff(reqTaskId);
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffReport(report);
      }
    } catch (err) {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeTaskIdRef.current === reqTaskId) {
        setDiffLoading(false);
      }
    }
  };

  useEffect(() => {
    if (activeTab === "git" && !diffReport && !diffLoading && !diffError) {
      void loadDiff();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, taskId]);

  const filteredEvents = useMemo(() => {
    if (activityFilter === "all") return events;
    return events.filter((e) => e.kind === activityFilter);
  }, [events, activityFilter]);

  const eventCounts = useMemo(() => {
    const counts = { all: events.length, commentary: 0, command: 0, file_change: 0, error: 0 };
    for (const ev of events) {
      if (ev.kind === "commentary") counts.commentary += 1;
      else if (ev.kind === "command") counts.command += 1;
      else if (ev.kind === "file_change") counts.file_change += 1;
      else if (ev.kind === "error") counts.error += 1;
    }
    return counts;
  }, [events]);

  const backToLegion = onBackToLegion && (
    <button type="button" className="btn xs ghost" onClick={onBackToLegion}>
      ← Back to Legion
    </button>
  );
  if (!currentTask) {
    return (
      <section className="detail-empty">
        {backToLegion}
        {isNarrow && <button type="button" className="btn xs ghost" onClick={onBack}>← Tasks</button>}
        {detailError ? <div className="callout err">{detailError}</div> : "Loading task details…"}
      </section>
    );
  }

  const onOpenLink = client.capabilities.canOpenExternalLink
    ? (url: string) => void client.openExternalLink(url)
    : undefined;

  const handleCopy = async (label: string, text: string) => {
    const ok = await copyText(text);
    onToast(ok ? `Copied ${label}` : `Failed to copy ${label}`, ok ? "success" : "error");
  };

  const handleOpenFile = async (absPath: string) => {
    const ok = await client.openFileInPane(absPath);
    if (!ok) {
      await handleCopy("path", absPath);
    }
  };

  const handleAttachContext = async () => {
    const summaryLines = [
      `MarshAI Task: ${currentTask.task_id}`,
      `Status: ${currentTask.status} (${currentTask.executor}${currentTask.model ? ` / ${currentTask.model}` : ""})`,
      `CWD: ${currentTask.cwd}`,
      currentTask.worktree_path ? `Worktree: ${currentTask.worktree_path}` : null,
      detail?.result?.summary ? `Summary: ${detail.result.summary}` : null,
      detail?.result?.blockers?.length
        ? `Blockers:\n- ${detail.result.blockers.join("\n- ")}`
        : null,
      detail?.raw_output && !detail?.result
        ? `Output excerpt:\n${detail.raw_output.slice(0, 4000)}`
        : null,
    ]
      .filter(Boolean)
      .join("\n");
    const ok = await client.attachContextToChat(
      `MarshAI · ${currentTask.executor} ${shortTaskId(currentTask.task_id)}`,
      summaryLines
    );
    onToast(
      ok ? "Attached task context to next chat message" : "Host does not support context attachment",
      ok ? "success" : "error"
    );
  };

  const handleAttachDiff = async () => {
    if (!diffReport?.diff_text || diffReport.task_id !== currentTask.task_id) return;
    const truncated = diffReport.diff_text.length > 12000;
    const excerpt = diffReport.diff_text.slice(0, 12000);
    const truncNote = truncated
      ? `\n\n_(Excerpt truncated to 12,000 chars of ${diffReport.diff_text.length.toLocaleString()} total chars.)_`
      : "";
    const ok = await client.attachContextToChat(
      `MarshAI · ${shortTaskId(currentTask.task_id)} Diff`,
      `MarshAI Git Diff for ${currentTask.task_id} (${resolvedBaseDir}):\n\n\`\`\`diff\n${excerpt}\n\`\`\`${truncNote}`
    );
    onToast(
      ok ? "Attached Git diff to next chat message" : "Host does not support context attachment",
      ok ? "success" : "error"
    );
  };

  const handleStartTriageChat = async () => {
    if (triaging) return;
    setTriaging(true);
    try {
      const prompt = buildTriagePrompt(
        currentTask,
        detail?.result?.summary,
        detail?.result?.blockers
      );
      const ok = await client.startBackgroundConversation(prompt);
      onToast(
        ok
          ? "Sent triage prompt to host chat"
          : "Host declined launching triage conversation",
        ok ? "success" : "error"
      );
    } finally {
      setTriaging(false);
    }
  };

  const handleCancel = async () => {
    setCancelling(true);
    try {
      const res = await client.cancelTask(currentTask.task_id);
      onToast(res.message || "Cancellation requested", "success");
      setConfirmCancel(false);
      onTaskChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCancelling(false);
    }
  };

  const elapsedMs = getTaskElapsedMs(currentTask, nowMs);
  const canOpenFiles = client.capabilities.canOpenFileInPane;
  const resolvedBaseDir =
    currentTask.worktree_path && currentTask.worktree_path_verified !== false
      ? currentTask.worktree_path
      : currentTask.cwd;
  const needsTriage =
    currentTask.status === "failed" ||
    currentTask.status === "timed_out" ||
    currentTask.result_status === "blocked" ||
    currentTask.result_status === "failed" ||
    detail?.result?.status === "blocked" ||
    detail?.result?.status === "failed";

  return (
    <section className="detail-pane">
      {/* Sticky Header */}
      <header className="detail-header">
        <div className="detail-nav-row">
          <div className="detail-nav-left">
            {backToLegion}
            {isNarrow && (
              <button type="button" className="icon-btn ghost sm" onClick={onBack} title="Back to list (Esc)">
                <ChevronLeftIcon size={15} />
                <span>Tasks</span>
              </button>
            )}
            <span className={`status-pill status-${currentTask.status}`}>
              <span className={`status-dot ${currentTask.status === "running" ? "pulse" : ""}`} />
              {statusLabel(currentTask.status)}
            </span>
            {currentTask.status === "running" && (
              <span className={`liveness-badge liveness-${currentTask.liveness}`}>
                {livenessLabel(currentTask.liveness)} · {formatRelativeAge(currentTask.last_activity_at, nowMs)}
              </span>
            )}
            <button
              type="button"
              className="id-chip mono"
              onClick={() => void handleCopy("task ID", currentTask.task_id)}
              title="Click to copy full task ID"
            >
              {shortTaskId(currentTask.task_id)}
              <CopyIcon size={11} />
            </button>
          </div>
          <div className="detail-nav-right">
            <button
              type="button"
              className="icon-btn ghost sm"
              onClick={onPrev}
              disabled={!onPrev}
              title="Previous task (k)"
            >
              <ChevronLeftIcon size={14} />
            </button>
            <button
              type="button"
              className="icon-btn ghost sm"
              onClick={onNext}
              disabled={!onNext}
              title="Next task (j)"
            >
              <ChevronRightIcon size={14} />
            </button>
          </div>
        </div>

        <h2 className="detail-title">{currentTask.title}</h2>

        <div className="detail-meta-strip">
          <span className="meta-pill strong">{currentTask.executor}</span>
          {currentTask.model && <span className="meta-pill mono">{currentTask.model}</span>}
          {currentTask.effort && <span className="meta-pill">{currentTask.effort}</span>}
          {currentTask.sandbox && <span className="meta-pill">{currentTask.sandbox}</span>}
          <span className="meta-pill">{currentTask.kind}</span>
          {currentTask.worktree && (
            <span
              className={`meta-pill ${currentTask.worktree_path_verified ? "ok" : "warn"}`}
              title={currentTask.worktree_path ?? "Unverified worktree"}
            >
              <GitBranchIcon size={11} />
              worktree
            </span>
          )}
          <span className="meta-spacer" />
          <span className="meta-stat mono" title="Elapsed duration">
            {formatDurationMs(elapsedMs)}
          </span>
          {currentTask.tokens_used !== undefined && (
            <span className="meta-stat mono" title="Tokens used">
              {formatTokens(currentTask.tokens_used)} tok
            </span>
          )}
          <span className="meta-stat mono" title="Log file size">
            {formatBytes(logMeta.fileSize || currentTask.log_bytes)}
          </span>
        </div>

        {/* Lineage breadcrumb if resume chain exists */}
        {detail && (detail.lineage.parent || detail.lineage.children.length > 0) && (
          <div className="lineage-bar">
            {detail.lineage.parent && (
              <button
                type="button"
                className="lineage-link"
                onClick={() => onSelectTask(detail.lineage.parent!.task_id)}
              >
                ← Parent {shortTaskId(detail.lineage.parent.task_id)} ({detail.lineage.parent.status})
              </button>
            )}
            {detail.lineage.children.map((ch) => (
              <button
                key={ch.task_id}
                type="button"
                className="lineage-link"
                onClick={() => onSelectTask(ch.task_id)}
              >
                → Resume {shortTaskId(ch.task_id)} ({ch.status})
              </button>
            ))}
          </div>
        )}

        {/* Quick Actions */}
        <div className="detail-actions">
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => void handleCopy("resume prompt", buildResumePrompt(currentTask))}
          >
            <CopyIcon size={12} /> Resume Cmd
          </button>
          <button
            type="button"
            className="btn xs ghost"
            onClick={() =>
              canOpenFiles
                ? void handleOpenFile(currentTask.log_path)
                : void handleCopy("log path", currentTask.log_path)
            }
            title={currentTask.log_path}
          >
            {canOpenFiles ? <ExternalIcon size={12} /> : <CopyIcon size={12} />}
            {canOpenFiles ? "Open Log" : "Copy Log Path"}
          </button>
          {client.capabilities.canUpdateModelContext && (
            <button type="button" className="btn xs ghost" onClick={() => void handleAttachContext()}>
              <PinIcon size={12} /> Attach to Chat
            </button>
          )}
          {needsTriage && client.capabilities.canSendMessage && (
            <button
              type="button"
              className="btn xs ghost"
              disabled={triaging}
              onClick={() => void handleStartTriageChat()}
              title="Send a focused triage prompt to the host chat (opens a new conversation in Antigravity)"
            >
              <MessageIcon size={12} /> {triaging ? "Opening…" : "Triage in Chat"}
            </button>
          )}
          <span className="action-spacer" />
          {currentTask.status === "running" && (
            <>
              {client.capabilities.canCancelTasks && currentTask.cancellable ? (
                confirmCancel ? (
                  <div className="cancel-confirm-group">
                    <span className="cancel-hint">Stop task?</span>
                    <button
                      type="button"
                      className="btn xs danger"
                      disabled={cancelling}
                      onClick={() => void handleCancel()}
                    >
                      {cancelling ? "Stopping…" : "Confirm"}
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={cancelling}
                      onClick={() => setConfirmCancel(false)}
                    >
                      Keep
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn xs danger-outline"
                    onClick={() => setConfirmCancel(true)}
                  >
                    <StopIcon size={11} /> Cancel
                  </button>
                )
              ) : (
                <span
                  className="readonly-hint"
                  title={
                    client.capabilities.mode === "http"
                      ? "Standalone HTTP monitor is read-only; cancel via marshai_cancel in your Commander host."
                      : "Task is not owned by this MCP server process."
                  }
                >
                  {client.capabilities.mode === "http" ? "Read-only" : "External"}
                </span>
              )}
            </>
          )}
        </div>

        {/* Detail Tabs */}
        <div className="detail-tabs" role="tablist">
          {(
            [
              { id: "overview", label: "Overview" },
              {
                id: "activity",
                label: "Activity",
                badge:
                  logMeta.inFlightCount > 0
                    ? `${logMeta.inFlightCount} live`
                    : events.length > 0
                      ? String(events.length)
                      : undefined,
              },
              { id: "raw", label: "Raw Log" },
              {
                id: "git",
                label: currentTask.worktree ? "Worktree & Git" : "Git Diff",
                badge: currentTask.git_snapshot?.has_uncommitted_changes ? "•" : undefined,
              },
            ] as Array<{ id: DetailTab; label: string; badge?: string }>
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`tab-btn ${activeTab === tab.id ? "active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              {tab.badge && (
                <span className={`tab-badge ${tab.id === "activity" && logMeta.inFlightCount > 0 ? "live" : ""}`}>
                  {tab.badge}
                </span>
              )}
            </button>
          ))}
        </div>
      </header>

      {bannerTask?.human_intervention && (
        <HumanInterventionBanner
          task={bannerTask}
          client={client}
          canMutate={client.capabilities.canMutateLegions}
          onRefresh={async () => {
            if (activeTaskIdRef.current !== taskId) return;
            detailRequestRef.current = null;
            onTaskChanged();
            await loadDetail();
          }}
          onToast={onToast}
        />
      )}

      {/* Tab Body */}
      <div className="detail-body" ref={logScrollRef}>
        {activeTab === "overview" && (
          <div className="overview-stack">
            {currentTask.error && (
              <div className="callout err">
                <AlertIcon size={15} />
                <div>
                  <div className="callout-title">Execution Error</div>
                  <div className="callout-text mono">{currentTask.error}</div>
                </div>
              </div>
            )}

            {detailLoading && !detail && (
              <div className="panel-loading">
                <span className="spinner-xs" /> Loading task details…
              </div>
            )}

            {detailError && <div className="callout err">{detailError}</div>}

            {detail && (
              <>
                {/* Collapsible Prompt */}
                <div className="card">
                  <button
                    type="button"
                    className="card-header-btn"
                    onClick={() => setPromptOpen((v) => !v)}
                    aria-expanded={promptOpen}
                  >
                    <span className="card-title">Task Prompt</span>
                    <span className="card-header-right">
                      {detail.prompt ? (
                        <span className="muted xs mono">{formatBytes(detail.prompt_bytes)}</span>
                      ) : (
                        <span className="muted xs">Not persisted (legacy task)</span>
                      )}
                      <ChevronDownIcon size={14} className={`chev ${promptOpen ? "open" : ""}`} />
                    </span>
                  </button>
                  {promptOpen && (
                    <div className="card-body">
                      {detail.prompt ? (
                        <>
                          <div className="inline-actions-right">
                            <button
                              type="button"
                              className="btn xs ghost"
                              onClick={() => void handleCopy("prompt", detail.prompt!)}
                            >
                              <CopyIcon size={11} /> Copy Prompt
                            </button>
                          </div>
                          <MarkdownView source={detail.prompt} onOpenLink={onOpenLink} />
                          {detail.prompt_truncated && (
                            <div className="trunc-note">
                              Prompt truncated to 128 KB (total {formatBytes(detail.prompt_bytes)}).
                            </div>
                          )}
                        </>
                      ) : (
                        <div className="muted sm">
                          This task ran before prompt persistence was enabled. Only metadata and logs are available.
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Structured Result */}
                {detail.result && (
                  <div className="card">
                    <div className="card-header">
                      <span className="card-title">Structured Result</span>
                      <span className={`chip xs result-${detail.result.status}`}>
                        {detail.result.status}
                      </span>
                    </div>
                    <div className="card-body stack-md">
                      <p className="result-summary">{detail.result.summary}</p>

                      {detail.result.blockers.length > 0 && (
                        <div className="callout warn">
                          <AlertIcon size={15} />
                          <div className="stack-xs">
                            <div className="callout-title">
                              Blockers ({detail.result.blockers.length})
                            </div>
                            <ul className="plain-list">
                              {detail.result.blockers.map((b, idx) => (
                                <li key={idx}>{b}</li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      )}

                      {detail.result.changed_files.length > 0 && (
                        <div>
                          <div className="sub-label">
                            Changed Files ({detail.result.changed_files.length})
                          </div>
                          <div className="file-chip-list">
                            {detail.result.changed_files.map((file, idx) => {
                              const safePath = resolveTaskFilePath(resolvedBaseDir, file);
                              return (
                                <button
                                  key={idx}
                                  type="button"
                                  className="file-chip mono"
                                  onClick={() =>
                                    safePath
                                      ? void handleOpenFile(safePath)
                                      : void handleCopy("path", file)
                                  }
                                  title={
                                    safePath
                                      ? canOpenFiles
                                        ? `${editorSchemeOpenLabel(client.capabilities.editorScheme)}: ${safePath}`
                                        : `Copy ${safePath}`
                                      : `Copy ${file} (outside workspace)`
                                  }
                                >
                                  <FileIcon size={11} />
                                  <span>{file}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {detail.result.commands_run.length > 0 && (
                        <div>
                          <div className="sub-label">
                            Commands Run ({detail.result.commands_run.filter((c) => c.passed).length}/
                            {detail.result.commands_run.length} passed)
                          </div>
                          <div className="cmd-list">
                            {detail.result.commands_run.map((cmd, idx) => (
                              <div key={idx} className={`cmd-row ${cmd.passed ? "ok" : "err"}`}>
                                <span className="cmd-status-icon">
                                  {cmd.passed ? <CheckIcon size={13} /> : <AlertIcon size={13} />}
                                </span>
                                <div className="cmd-row-body">
                                  <div className="mono cmd-text">{cmd.command}</div>
                                  {cmd.notes && <div className="muted xs">{cmd.notes}</div>}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {detail.result.next_steps.length > 0 && (
                        <div>
                          <div className="sub-label">Next Steps</div>
                          <ul className="plain-list">
                            {detail.result.next_steps.map((step, idx) => (
                              <li key={idx}>{step}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Raw / Markdown Output (crucial for use_output_schema: false!) */}
                {detail.raw_output && (!detail.result || outputMode !== null) && (
                  <div className="card">
                    <div className="card-header">
                      <span className="card-title">
                        {detail.is_markdown_output ? "Output Report (Markdown)" : "Final Output"}
                      </span>
                      <div className="card-header-right">
                        <div className="segmented xs">
                          <button
                            type="button"
                            className={outputMode !== "raw" ? "active" : ""}
                            onClick={() => setOutputMode("rendered")}
                          >
                            Rendered
                          </button>
                          <button
                            type="button"
                            className={outputMode === "raw" ? "active" : ""}
                            onClick={() => setOutputMode("raw")}
                          >
                            Raw
                          </button>
                        </div>
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => void handleCopy("output", detail.raw_output!)}
                        >
                          <CopyIcon size={11} /> Copy
                        </button>
                      </div>
                    </div>
                    <div className="card-body">
                      {outputMode !== "raw" ? (
                        <MarkdownView source={detail.raw_output} onOpenLink={onOpenLink} />
                      ) : (
                        <pre className="mono-pre wrap">{detail.raw_output}</pre>
                      )}
                      {detail.raw_output_truncated && (
                        <div className="trunc-note">
                          Output truncated to 256 KB (total {formatBytes(detail.raw_output_bytes)}).
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {detail.result && detail.raw_output && outputMode === null && (
                  <div className="muted-link-row">
                    <button
                      type="button"
                      className="link-btn xs"
                      onClick={() => setOutputMode("raw")}
                    >
                      Show raw final message ({formatBytes(detail.raw_output_bytes)})
                    </button>
                  </div>
                )}

                {/* Running placeholder when no final output yet */}
                {!detail.result && !detail.raw_output && isRunning && (
                  <div className="card empty-card">
                    <span className="spinner-xs" />
                    <div>
                      <div className="card-title">Task is running</div>
                      <div className="muted sm">
                        {currentTask.live_headline || "Waiting for executor output…"}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() => setActiveTab("activity")}
                    >
                      View Live Activity
                    </button>
                  </div>
                )}

                {/* Metadata Grid */}
                <div className="card">
                  <div className="card-header">
                    <span className="card-title">Execution Metadata</span>
                  </div>
                  <div className="card-body meta-grid">
                    <span className="meta-k">Task ID</span>
                    <span className="meta-v mono">{currentTask.task_id}</span>
                    <span className="meta-k">CWD</span>
                    <span className="meta-v mono break-all">{currentTask.cwd}</span>
                    {currentTask.session_id && (
                      <>
                        <span className="meta-k">Session</span>
                        <span className="meta-v mono break-all">{currentTask.session_id}</span>
                      </>
                    )}
                    <span className="meta-k">Adapter</span>
                    <span className="meta-v">{currentTask.adapter}</span>
                    <span className="meta-k">Schema</span>
                    <span className="meta-v">
                      {currentTask.use_output_schema === false ? "Raw / Markdown" : "Structured JSON"}
                    </span>
                    <span className="meta-k">Started</span>
                    <span className="meta-v mono">{new Date(currentTask.created_at).toLocaleString()}</span>
                    {currentTask.completed_at && (
                      <>
                        <span className="meta-k">Finished</span>
                        <span className="meta-v mono">{new Date(currentTask.completed_at).toLocaleString()}</span>
                      </>
                    )}
                    {currentTask.exit_code !== undefined && (
                      <>
                        <span className="meta-k">Exit Code</span>
                        <span className="meta-v mono">{String(currentTask.exit_code)}</span>
                      </>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === "activity" && (
          <div className="log-tab">
            <div className="log-toolbar">
              <div className="pill-filter-row">
                {(
                  [
                    { id: "all", label: "All", count: eventCounts.all },
                    { id: "commentary", label: "Commentary", count: eventCounts.commentary },
                    { id: "command", label: "Commands", count: eventCounts.command },
                    { id: "file_change", label: "Files", count: eventCounts.file_change },
                    { id: "error", label: "Errors", count: eventCounts.error },
                  ] as Array<{ id: ActivityFilter; label: string; count: number }>
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`filter-chip xs ${activityFilter === f.id ? "active" : ""} ${f.id === "error" && f.count > 0 ? "has-err" : ""}`}
                    onClick={() => setActivityFilter(f.id)}
                  >
                    {f.label} <span className="chip-count">{f.count}</span>
                  </button>
                ))}
              </div>
              <div className="log-toolbar-right">
                {isRunning && (
                  <label className="toggle-label">
                    <input
                      type="checkbox"
                      checked={autoFollow}
                      onChange={(e) => setAutoFollow(e.target.checked)}
                    />
                    <span>Follow</span>
                  </label>
                )}
                <button
                  type="button"
                  className="icon-btn ghost xs"
                  onClick={() => void fetchLogWindow({ incremental: cursorRef.current !== null })}
                  title="Refresh activity"
                >
                  <RefreshIcon size={12} />
                </button>
              </div>
            </div>

            {logMeta.hasMoreBefore && (
              <div className="load-earlier-row">
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={logLoading}
                  onClick={() => void fetchLogWindow({ beforeByte: logMeta.startByte })}
                >
                  Load earlier events ({formatBytes(logMeta.startByte)} before cursor)
                </button>
              </div>
            )}

            {logError && <div className="callout err">{logError}</div>}

            {!logLoading && filteredEvents.length === 0 ? (
              <div className="empty-state">
                <ActivityIcon size={20} />
                <div>No matching activity events yet.</div>
                {!logMeta.exists && <div className="muted xs">output.log has not been created yet.</div>}
              </div>
            ) : (
              <div className="tl-list">
                {filteredEvents.map((ev, idx) => (
                  <EventRow
                    key={ev.id}
                    event={ev}
                    onOpenLink={onOpenLink}
                    defaultOpen={idx === filteredEvents.length - 1 && ev.status === "running"}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {activeTab === "raw" && (
          <div className="log-tab">
            <div className="log-toolbar">
              <div className="muted xs mono">
                {formatBytes(logMeta.startByte)}–{formatBytes(logMeta.nextCursorByte)} /{" "}
                {formatBytes(logMeta.fileSize)}
              </div>
              <div className="log-toolbar-right">
                <label className="toggle-label">
                  <input
                    type="checkbox"
                    checked={rawWrap}
                    onChange={(e) => setRawWrap(e.target.checked)}
                  />
                  <span>Wrap</span>
                </label>
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() =>
                    void handleCopy(
                      "visible log",
                      rawLines.map((l) => l.text).join("\n")
                    )
                  }
                >
                  <CopyIcon size={11} /> Copy
                </button>
                <button
                  type="button"
                  className="icon-btn ghost xs"
                  onClick={() => void fetchLogWindow({ incremental: cursorRef.current !== null })}
                  title="Refresh log"
                >
                  <RefreshIcon size={12} />
                </button>
              </div>
            </div>

            {logMeta.hasMoreBefore && (
              <div className="load-earlier-row">
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={logLoading}
                  onClick={() => void fetchLogWindow({ beforeByte: logMeta.startByte })}
                >
                  Load earlier bytes ({formatBytes(logMeta.startByte)} earlier)
                </button>
              </div>
            )}

            {logError && <div className="callout err">{logError}</div>}

            <div className={`raw-log-box ${rawWrap ? "wrap" : ""}`}>
              {rawLines.length === 0 ? (
                <div className="muted sm pad-md">No log lines available.</div>
              ) : (
                rawLines.map((line, i) => (
                  <div key={`${line.line_number}-${i}`} className="raw-line">
                    <span className="raw-ln">{line.line_number}</span>
                    <span className="raw-tx">{line.text}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {activeTab === "git" && (
          <div className="overview-stack">
            <div className="card">
              <div className="card-header">
                <span className="card-title">Workspace & Snapshot</span>
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={diffLoading}
                  onClick={() => void loadDiff()}
                >
                  <RefreshIcon size={11} /> {diffLoading ? "Loading…" : "Refresh Diff"}
                </button>
              </div>
              <div className="card-body meta-grid">
                <span className="meta-k">Mode</span>
                <span className="meta-v">
                  {currentTask.worktree ? (
                    <span className={`chip xs ${currentTask.worktree_path_verified ? "ok" : "warn"}`}>
                      {currentTask.worktree_path_verified ? "Managed worktree (verified)" : "Worktree (unverified)"}
                    </span>
                  ) : (
                    "Direct repository cwd"
                  )}
                </span>
                <span className="meta-k">Path</span>
                <span className="meta-v mono break-all">{currentTask.worktree_path ?? currentTask.cwd}</span>
                {currentTask.git_snapshot?.base_commit && (
                  <>
                    <span className="meta-k">Base Commit</span>
                    <span className="meta-v mono">{currentTask.git_snapshot.base_commit.slice(0, 12)}</span>
                  </>
                )}
                {currentTask.git_snapshot?.head_commit && (
                  <>
                    <span className="meta-k">Head Commit</span>
                    <span className="meta-v mono">{currentTask.git_snapshot.head_commit.slice(0, 12)}</span>
                  </>
                )}
              </div>
            </div>

            {diffLoading && !diffReport && (
              <div className="panel-loading">
                <span className="spinner-xs" /> Inspecting Git status & diff…
              </div>
            )}

            {diffError && <div className="callout err">{diffError}</div>}

            {diffReport && !diffReport.available && (
              <div className="callout warn">
                <AlertIcon size={15} />
                <div>{diffReport.error || "Git diff is unavailable for this task."}</div>
              </div>
            )}

            {diffReport && diffReport.available && (
              <>
                <div className="card">
                  <div className="card-header">
                    <span className="card-title">
                      Changed Files ({diffReport.status_files.length} status · {diffReport.diff_stats.length} diff)
                    </span>
                    <span className="muted xs mono">{formatBytes(diffReport.total_diff_bytes)}</span>
                  </div>
                  <div className="card-body">
                    {diffReport.status_files.length === 0 && diffReport.diff_stats.length === 0 ? (
                      <div className="muted sm">Working tree is clean relative to base commit.</div>
                    ) : (
                      <div className="diff-stat-list">
                        {(diffReport.diff_stats.length > 0
                          ? diffReport.diff_stats
                          : diffReport.status_files.map((f) => ({ path: f.path, added: null, deleted: null }))
                        ).map((entry, idx) => (
                          <div key={idx} className="diff-stat-row">
                            <span className="mono diff-stat-path">{entry.path}</span>
                            <span className="diff-stat-nums mono">
                              {entry.added !== null && <span className="diff-add">+{entry.added}</span>}
                              {entry.deleted !== null && <span className="diff-del">−{entry.deleted}</span>}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {diffReport.diff_text && (
                  <div className="card">
                    <div className="card-header">
                      <span className="card-title">Unified Diff</span>
                      <div className="card-header-right">
                        {client.capabilities.canUpdateModelContext && (
                          <button
                            type="button"
                            className="btn xs ghost"
                            onClick={() => void handleAttachDiff()}
                          >
                            <PinIcon size={11} /> Attach Diff
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => void handleCopy("diff", diffReport.diff_text)}
                        >
                          <CopyIcon size={11} /> Copy Diff
                        </button>
                      </div>
                    </div>
                    <div className="diff-view">
                      {diffReport.diff_text.split("\n").map((line, i) => {
                        const cls = line.startsWith("+++") || line.startsWith("---")
                          ? "d-hdr"
                          : line.startsWith("@@")
                            ? "d-hunk"
                            : line.startsWith("+")
                              ? "d-add"
                              : line.startsWith("-")
                                ? "d-del"
                                : line.startsWith("diff --git")
                                  ? "d-file"
                                  : "d-ctx";
                        return (
                          <div key={i} className={`d-line ${cls}`}>
                            {line || " "}
                          </div>
                        );
                      })}
                    </div>
                    {diffReport.truncated && (
                      <div className="trunc-note pad-sm">
                        Diff truncated (total {formatBytes(diffReport.total_diff_bytes)}). Inspect in terminal for complete patch.
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
