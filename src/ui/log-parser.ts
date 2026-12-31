import {
  extractDeniedActions,
  extractExplicitEnvelopeError,
  formatDeniedActionsError,
  isStructuredTaskResult,
  readErrorString,
} from "../adapters/parse.js";
import type { AdapterKind } from "../types.js";

export type TimelineEventKind =
  | "lifecycle"
  | "commentary"
  | "command"
  | "tool"
  | "file_change"
  | "error"
  | "raw";

export type TimelineEventStatus = "running" | "completed" | "failed" | "info" | "warning";

export interface TimelineFileChange {
  path: string;
  kind: string;
}

export interface TimelineUsage {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  total_tokens?: number;
}

export interface TimelineEvent {
  id: string;
  kind: TimelineEventKind;
  status: TimelineEventStatus;
  title: string;
  detail?: string;
  detail_truncated?: boolean;
  phase?: string;
  command?: string;
  exit_code?: number | null;
  files?: TimelineFileChange[];
  usage?: TimelineUsage;
  severity?: "info" | "warning" | "error";
  line_number: number;
}

export interface ParsedLogTimeline {
  events: TimelineEvent[];
  in_flight_count: number;
  latest_usage?: TimelineUsage;
  events_truncated: boolean;
}

export interface LiveActivitySummary {
  headline: string;
  phase?: string;
  active_command?: string;
  last_kind: TimelineEventKind;
  in_flight_count: number;
}

const MAX_COMMAND_CHARS = 500;
const MAX_TITLE_CHARS = 180;
const MAX_DETAIL_CHARS = 4096;
const MAX_FILES_PER_EVENT = 25;

function truncateText(
  value: string,
  maxChars: number
): { text: string; truncated: boolean } {
  if (value.length <= maxChars) {
    return { text: value, truncated: false };
  }
  return {
    text: `${value.slice(0, maxChars)}\n… [truncated ${value.length - maxChars} chars]`,
    truncated: true,
  };
}

function singleLine(value: string, maxChars = MAX_TITLE_CHARS): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function parseUsage(raw: unknown): TimelineUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const input =
    typeof u.input_tokens === "number"
      ? u.input_tokens
      : typeof u.inputTokens === "number"
        ? u.inputTokens
        : undefined;
  const output =
    typeof u.output_tokens === "number"
      ? u.output_tokens
      : typeof u.outputTokens === "number"
        ? u.outputTokens
        : undefined;
  const cached =
    typeof u.cached_input_tokens === "number"
      ? u.cached_input_tokens
      : typeof u.cache_read_input_tokens === "number"
        ? u.cache_read_input_tokens
        : typeof u.cacheReadTokens === "number"
          ? u.cacheReadTokens
          : typeof u.cacheReadInputTokens === "number"
            ? u.cacheReadInputTokens
            : undefined;
  const total =
    typeof u.total_tokens === "number"
      ? u.total_tokens
      : typeof u.totalTokens === "number"
        ? u.totalTokens
        : input !== undefined || output !== undefined
          ? (input ?? 0) + (output ?? 0)
          : undefined;
  if (
    input === undefined &&
    output === undefined &&
    cached === undefined &&
    total === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function formatShellDisplay(command: string): string {
  const trimmed = command.trim();
  // Unwrap verbose `/bin/zsh -lc '...'` shells for cleaner timeline headlines.
  const match = /^(?:\/bin\/(?:z|ba)?sh)\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(trimmed);
  if (match && match[2]) {
    return singleLine(match[2], MAX_COMMAND_CHARS);
  }
  return singleLine(trimmed, MAX_COMMAND_CHARS);
}

function isErrorLikeLine(line: string): boolean {
  return /\b(error|failed|exception|fatal|panic|econnrefused|timeout|timed out|retry|retrying|rate.?limit|429|unauthorized|401|403)\b/i.test(
    line
  );
}

function parseCodexItem(
  stage: "started" | "updated" | "completed",
  item: Record<string, unknown>,
  lineNumber: number
): TimelineEvent | null {
  const itemType = asString(item.type) ?? "unknown";
  const id = asString(item.id) ?? `codex_${lineNumber}`;
  const isCompleted = stage === "completed";

  if (itemType === "agent_message" || itemType === "message") {
    const text = asString(item.text) ?? asString(item.content) ?? "";
    if (!text.trim()) return null;
    const phase = asString(item.phase);
    const detailTrunc = truncateText(text.trim(), MAX_DETAIL_CHARS);
    return {
      id,
      kind: "commentary",
      status: isCompleted ? "completed" : "running",
      title: singleLine(text, 160),
      detail: detailTrunc.text,
      ...(detailTrunc.truncated ? { detail_truncated: true } : {}),
      ...(phase ? { phase } : {}),
      line_number: lineNumber,
    };
  }

  if (itemType === "command_execution") {
    const rawCmd = asString(item.command) ?? "(command)";
    const cmdDisplay = formatShellDisplay(rawCmd);
    const exitCode =
      typeof item.exit_code === "number" ? item.exit_code : item.exit_code === null ? null : undefined;
    const itemStatus = asString(item.status);
    const failed =
      (typeof exitCode === "number" && exitCode !== 0) ||
      itemStatus === "failed" ||
      itemStatus === "declined";
    const status: TimelineEventStatus = !isCompleted
      ? "running"
      : failed
        ? "failed"
        : "completed";
    const aggOut = asString(item.aggregated_output) ?? "";
    const detailTrunc = aggOut.trim() ? truncateText(aggOut.trim(), MAX_DETAIL_CHARS) : null;
    return {
      id,
      kind: "command",
      status,
      title: cmdDisplay,
      command: cmdDisplay,
      ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
      ...(detailTrunc ? { detail: detailTrunc.text } : {}),
      ...(detailTrunc?.truncated ? { detail_truncated: true } : {}),
      line_number: lineNumber,
    };
  }

  if (itemType === "file_change") {
    const rawChanges = Array.isArray(item.changes) ? item.changes : [];
    const files: TimelineFileChange[] = [];
    for (const c of rawChanges.slice(0, MAX_FILES_PER_EVENT)) {
      const co = asObject(c);
      if (co && asString(co.path)) {
        files.push({
          path: co.path as string,
          kind: asString(co.kind) ?? "update",
        });
      }
    }
    const extraCount = rawChanges.length - files.length;
    const firstFile = files[0]?.path ? files[0].path.split("/").pop() : undefined;
    const title =
      files.length === 0
        ? "File change"
        : files.length === 1 && extraCount <= 0
          ? `${files[0]!.kind}: ${firstFile ?? files[0]!.path}`
          : `${rawChanges.length} file changes${firstFile ? ` (${firstFile}, …)` : ""}`;
    const detailLines = files.map((f) => `${f.kind.padEnd(7)} ${f.path}`);
    if (extraCount > 0) detailLines.push(`… and ${extraCount} more file(s)`);
    return {
      id,
      kind: "file_change",
      status: isCompleted ? "completed" : "running",
      title: singleLine(title),
      ...(detailLines.length > 0 ? { detail: detailLines.join("\n") } : {}),
      ...(files.length > 0 ? { files } : {}),
      line_number: lineNumber,
    };
  }

  if (itemType === "tool_call" || itemType === "mcp_tool_call") {
    const toolName =
      asString(item.tool) ??
      asString(item.name) ??
      (asString(item.server) && asString(item.tool_name)
        ? `${item.server}.${item.tool_name}`
        : "tool");
    const rawArgs = item.arguments ?? item.input;
    const argsStr =
      typeof rawArgs === "string"
        ? rawArgs
        : rawArgs !== undefined
          ? JSON.stringify(rawArgs, null, 2)
          : "";
    const detailTrunc = argsStr ? truncateText(argsStr, MAX_DETAIL_CHARS) : null;
    return {
      id,
      kind: "tool",
      status: !isCompleted
        ? "running"
        : asString(item.status) === "failed"
          ? "failed"
          : "completed",
      title: `tool: ${toolName}`,
      ...(detailTrunc ? { detail: detailTrunc.text } : {}),
      ...(detailTrunc?.truncated ? { detail_truncated: true } : {}),
      line_number: lineNumber,
    };
  }

  if (itemType === "reasoning") {
    const text = asString(item.text) ?? asString(item.summary) ?? "";
    if (!text.trim()) return null;
    const detailTrunc = truncateText(text.trim(), MAX_DETAIL_CHARS);
    return {
      id,
      kind: "commentary",
      status: isCompleted ? "completed" : "running",
      title: singleLine(text, 140),
      detail: detailTrunc.text,
      ...(detailTrunc.truncated ? { detail_truncated: true } : {}),
      phase: "reasoning",
      line_number: lineNumber,
    };
  }

  if (itemType === "web_search") {
    const query = asString(item.query) ?? "web search";
    return {
      id,
      kind: "tool",
      status: isCompleted ? "completed" : "running",
      title: `search: ${singleLine(query, 120)}`,
      line_number: lineNumber,
    };
  }

  if (itemType === "error") {
    const msg = asString(item.message) ?? "Error event";
    const severityRaw = asString(item.severity);
    const severity: "warning" | "error" = severityRaw === "warning" ? "warning" : "error";
    const detailTrunc = truncateText(msg, MAX_DETAIL_CHARS);
    return {
      id,
      kind: "error",
      status: severity === "warning" ? "warning" : "failed",
      severity,
      title: singleLine(msg, 160),
      detail: detailTrunc.text,
      ...(detailTrunc.truncated ? { detail_truncated: true } : {}),
      line_number: lineNumber,
    };
  }

  return {
    id,
    kind: "tool",
    status: isCompleted ? "completed" : "running",
    title: singleLine(`${itemType}: ${asString(item.message) ?? asString(item.name) ?? ""}`.trim()),
    line_number: lineNumber,
  };
}

function parseJsonLine(
  obj: Record<string, unknown>,
  lineNumber: number,
  onUsage: (u: TimelineUsage) => void
): TimelineEvent[] {
  const type = asString(obj.type);

  // Codex JSONL events
  if (type === "thread.started") {
    const tid = asString(obj.thread_id) ?? asString(obj.session_id);
    return [
      {
        id: `lifecycle_thread_${lineNumber}`,
        kind: "lifecycle",
        status: "info",
        title: tid ? `Session started (${tid.slice(0, 12)}…)` : "Session started",
        ...(tid ? { detail: `thread_id: ${tid}` } : {}),
        line_number: lineNumber,
      },
    ];
  }
  if (type === "turn.started") {
    return [
      {
        id: `lifecycle_turn_start_${lineNumber}`,
        kind: "lifecycle",
        status: "info",
        title: "Turn started",
        line_number: lineNumber,
      },
    ];
  }
  if (type === "turn.completed") {
    const usage = parseUsage(obj.usage);
    if (usage) onUsage(usage);
    const totalLabel = usage?.total_tokens !== undefined ? ` · ${usage.total_tokens.toLocaleString()} tokens` : "";
    return [
      {
        id: `lifecycle_turn_done_${lineNumber}`,
        kind: "lifecycle",
        status: "completed",
        title: `Turn completed${totalLabel}`,
        ...(usage ? { usage } : {}),
        line_number: lineNumber,
      },
    ];
  }
  if (type === "turn.failed" || type === "error") {
    const msg =
      readErrorString(obj.error) ??
      readErrorString(obj.message) ??
      "Execution error";
    const detailTrunc = truncateText(msg, MAX_DETAIL_CHARS);
    return [
      {
        id: `err_${lineNumber}`,
        kind: "error",
        status: "failed",
        severity: "error",
        title: singleLine(msg, 160),
        detail: detailTrunc.text,
        ...(detailTrunc.truncated ? { detail_truncated: true } : {}),
        line_number: lineNumber,
      },
    ];
  }
  if (
    (type === "item.started" || type === "item.updated" || type === "item.completed") &&
    asObject(obj.item)
  ) {
    const stage =
      type === "item.started" ? "started" : type === "item.updated" ? "updated" : "completed";
    const ev = parseCodexItem(stage, obj.item as Record<string, unknown>, lineNumber);
    return ev ? [ev] : [];
  }

  // OpenCode JSONL events (`opencode run --format json`)
  if (
    type === "step_start" ||
    type === "step_finish" ||
    type === "text" ||
    type === "tool_use"
  ) {
    const part = asObject(obj.part);
    const sid = asString(obj.sessionID) ?? asString(part?.sessionID);
    if (type === "step_start") {
      return [
        {
          id: asString(part?.id) ?? `oc_step_start_${lineNumber}`,
          kind: "lifecycle",
          status: "info",
          title: sid ? `Step started (${sid.slice(0, 12)}…)` : "Step started",
          line_number: lineNumber,
        },
      ];
    }
    if (type === "step_finish") {
      const rawTokens = asObject(part?.tokens);
      const cacheObj = asObject(rawTokens?.cache);
      const inputTokens = typeof rawTokens?.input === "number" ? rawTokens.input : undefined;
      const outputTokens = typeof rawTokens?.output === "number" ? rawTokens.output : undefined;
      const reasoningTokens =
        typeof rawTokens?.reasoning === "number" ? rawTokens.reasoning : undefined;
      const cachedTokens =
        typeof cacheObj?.read === "number" ? cacheObj.read : undefined;
      const computedTotal =
        typeof rawTokens?.total === "number"
          ? rawTokens.total
          : inputTokens !== undefined ||
              outputTokens !== undefined ||
              reasoningTokens !== undefined ||
              cachedTokens !== undefined ||
              typeof cacheObj?.write === "number"
            ? (inputTokens ?? 0) +
              (outputTokens ?? 0) +
              (reasoningTokens ?? 0) +
              (cachedTokens ?? 0) +
              (typeof cacheObj?.write === "number" ? cacheObj.write : 0)
            : undefined;
      const usage: TimelineUsage | undefined = rawTokens
        ? {
            ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
            ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
            ...(cachedTokens !== undefined ? { cached_input_tokens: cachedTokens } : {}),
            ...(computedTotal !== undefined ? { total_tokens: computedTotal } : {}),
          }
        : undefined;
      if (usage && Object.keys(usage).length > 0) {
        onUsage(usage);
      }
      const totalLabel =
        usage?.total_tokens !== undefined
          ? ` · ${usage.total_tokens.toLocaleString()} tokens`
          : "";
      const reason = asString(part?.reason);
      return [
        {
          id: asString(part?.id) ?? `oc_step_finish_${lineNumber}`,
          kind: "lifecycle",
          status: "completed",
          title: `Step finished${reason ? ` (${reason})` : ""}${totalLabel}`,
          ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
          line_number: lineNumber,
        },
      ];
    }
    if (type === "text") {
      const txt = asString(part?.text)?.trim() || asString(obj.text)?.trim();
      if (!txt) return [];
      const trunc = truncateText(txt, MAX_DETAIL_CHARS);
      return [
        {
          id: asString(part?.id) ?? `oc_txt_${lineNumber}`,
          kind: "commentary",
          status: "completed",
          title: singleLine(txt, 160),
          detail: trunc.text,
          ...(trunc.truncated ? { detail_truncated: true } : {}),
          phase: "commentary",
          line_number: lineNumber,
        },
      ];
    }
    if (type === "tool_use") {
      const toolName = asString(part?.tool) ?? asString(obj.tool) ?? "tool";
      const state = asObject(part?.state);
      const statusRaw = asString(state?.status);
      const status: TimelineEventStatus =
        statusRaw === "error" || statusRaw === "failed"
          ? "failed"
          : statusRaw === "completed"
            ? "completed"
            : "running";
      const payload = state?.output ?? state?.input;
      const detailStr =
        typeof payload === "string"
          ? payload
          : payload !== undefined
            ? JSON.stringify(payload, null, 2)
            : "";
      const trunc = detailStr ? truncateText(detailStr, MAX_DETAIL_CHARS) : null;
      return [
        {
          id: asString(part?.callID) ?? asString(part?.id) ?? `oc_tool_${lineNumber}`,
          kind: "tool",
          status,
          title: `tool: ${toolName}`,
          ...(trunc ? { detail: trunc.text } : {}),
          ...(trunc?.truncated ? { detail_truncated: true } : {}),
          line_number: lineNumber,
        },
      ];
    }
  }

  // Unified grok 2.0 streams internal reasoning frames with session_id; ignore them so they
  // never spam the timeline or fall through to the generic Final result envelope branch.
  if (type === "thinking") {
    return [];
  }

  // Cursor Agent stream-json tool_call events
  if (type === "tool_call") {
    if (!asObject(obj.tool_call)) return [];
    const tc = obj.tool_call as Record<string, unknown>;
    const subtype = asString(obj.subtype);
    const tcKeys = Object.keys(tc);
    const toolName = tcKeys[0] ?? "tool";
    const callId = asString(obj.call_id) ?? `cursor_tool_${lineNumber}`;
    const detailStr = JSON.stringify(tc, null, 2);
    const trunc = truncateText(detailStr, MAX_DETAIL_CHARS);
    return [
      {
        id: callId,
        kind: "tool",
        status: subtype === "completed" ? "completed" : "running",
        title: `tool: ${toolName}`,
        detail: trunc.text,
        ...(trunc.truncated ? { detail_truncated: true } : {}),
        line_number: lineNumber,
      },
    ];
  }

  // Claude / Cursor stream-json events
  if (type === "system") {
    const subtype = asString(obj.subtype) ?? "init";
    const sid = asString(obj.session_id) ?? asString(obj.conversation_id);
    return [
      {
        id: `sys_${lineNumber}`,
        kind: "lifecycle",
        status: "info",
        title: sid ? `System ${subtype} (${sid.slice(0, 12)}…)` : `System ${subtype}`,
        line_number: lineNumber,
      },
    ];
  }
  if (type === "assistant") {
    if (!asObject(obj.message)) return [];
    const msg = obj.message as Record<string, unknown>;
    // Unified grok 2.0 --include-partial-messages emits per-token assistant deltas with timestamp_ms
    // before the assembled assistant frame without timestamp_ms; skip text deltas to avoid row spam.
    const isPartialDelta = typeof obj.timestamp_ms === "number";
    const content = Array.isArray(msg.content) ? msg.content : [];
    const out: TimelineEvent[] = [];
    for (let i = 0; i < content.length; i += 1) {
      const block = asObject(content[i]);
      if (!block) continue;
      const bType = asString(block.type);
      if (bType === "text" && !isPartialDelta && asString(block.text)?.trim()) {
        const txt = (block.text as string).trim();
        const trunc = truncateText(txt, MAX_DETAIL_CHARS);
        out.push({
          id: `asst_txt_${lineNumber}_${i}`,
          kind: "commentary",
          status: "completed",
          title: singleLine(txt, 160),
          detail: trunc.text,
          ...(trunc.truncated ? { detail_truncated: true } : {}),
          phase: "commentary",
          line_number: lineNumber,
        });
      } else if (bType === "tool_use") {
        const toolName = asString(block.name) ?? "tool";
        const inputStr = block.input !== undefined ? JSON.stringify(block.input, null, 2) : "";
        const trunc = inputStr ? truncateText(inputStr, MAX_DETAIL_CHARS) : null;
        out.push({
          id: asString(block.id) ?? `tool_${lineNumber}_${i}`,
          kind: "tool",
          status: "running",
          title: `${toolName}`,
          ...(trunc ? { detail: trunc.text } : {}),
          ...(trunc?.truncated ? { detail_truncated: true } : {}),
          line_number: lineNumber,
        });
      }
    }
    return out;
  }
  if (type === "user") {
    if (!asObject(obj.message)) return [];
    const msg = obj.message as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const out: TimelineEvent[] = [];
    for (let i = 0; i < content.length; i += 1) {
      const block = asObject(content[i]);
      if (!block || asString(block.type) !== "tool_result") continue;
      const rawContent =
        typeof block.content === "string"
          ? block.content
          : block.content !== undefined
            ? JSON.stringify(block.content)
            : "";
      const trunc = rawContent ? truncateText(rawContent, MAX_DETAIL_CHARS) : null;
      const isErr = block.is_error === true;
      out.push({
        id: asString(block.tool_use_id) ?? `tool_res_${lineNumber}_${i}`,
        kind: "tool",
        status: isErr ? "failed" : "completed",
        title: isErr ? "Tool error" : "Tool result",
        ...(trunc ? { detail: trunc.text } : {}),
        ...(trunc?.truncated ? { detail_truncated: true } : {}),
        line_number: lineNumber,
      });
    }
    return out;
  }

  // Claude / Antigravity final JSON envelope
  if (
    type === "result" ||
    (type === undefined &&
      ("structured_output" in obj ||
        "conversation_id" in obj ||
        "session_id" in obj))
  ) {
    const usage = parseUsage(obj.usage);
    if (usage) onUsage(usage);
    let structured = isStructuredTaskResult(obj.structured_output)
      ? obj.structured_output
      : isStructuredTaskResult(obj)
        ? obj
        : undefined;
    const rawText =
      asString(obj.result) ??
      asString(obj.response) ??
      asString(obj.error) ??
      structured?.summary;
    if (!structured && rawText) {
      try {
        const parsedInner: unknown = JSON.parse(rawText.trim());
        if (isStructuredTaskResult(parsedInner)) {
          structured = parsedInner;
        }
      } catch {
        // Keep plain text rawText.
      }
    }
    const explicitErr = extractExplicitEnvelopeError(obj, rawText);
    const denied = extractDeniedActions(obj);
    const deniedErr =
      !explicitErr && denied.length > 0 && (!structured || structured.status === "failed")
        ? formatDeniedActionsError(denied)
        : undefined;
    const errorMessage = explicitErr ?? deniedErr;
    const isErr = Boolean(errorMessage);
    const detailText = deniedErr && rawText ? `${deniedErr}\n\n${rawText.trim()}` : (errorMessage ?? rawText);
    const trunc = detailText ? truncateText(detailText.trim(), MAX_DETAIL_CHARS) : null;
    const totalLabel = usage?.total_tokens !== undefined ? ` · ${usage.total_tokens.toLocaleString()} tokens` : "";
    return [
      {
        id: `env_${lineNumber}`,
        kind: isErr ? "error" : "lifecycle",
        status: isErr ? "failed" : "completed",
        ...(isErr ? { severity: "error" as const } : {}),
        title: isErr
          ? singleLine(errorMessage ?? "Execution error", 160)
          : `Final result${totalLabel}`,
        ...(trunc ? { detail: trunc.text } : {}),
        ...(trunc?.truncated ? { detail_truncated: true } : {}),
        ...(usage ? { usage } : {}),
        line_number: lineNumber,
      },
    ];
  }

  // Generic JSON object fallback
  const label = type ?? asString(obj.event) ?? asString(obj.kind) ?? "json";
  const detailTrunc = truncateText(JSON.stringify(obj), MAX_DETAIL_CHARS);
  return [
    {
      id: `json_${lineNumber}`,
      kind: "raw",
      status: "info",
      title: singleLine(label, 120),
      detail: detailTrunc.text,
      ...(detailTrunc.truncated ? { detail_truncated: true } : {}),
      line_number: lineNumber,
    },
  ];
}

/** Parses Codex/Claude/Antigravity JSONL (and plain text fallback) into a merged activity timeline. */
export function parseLogText(
  text: string,
  options?: { adapter?: AdapterKind; maxEvents?: number; startLine?: number }
): ParsedLogTimeline {
  const maxEvents = Math.max(10, options?.maxEvents ?? 300);
  const startLine = options?.startLine ?? 1;
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  const events: TimelineEvent[] = [];
  const indexById = new Map<string, number>();
  const suppressedIds = new Set<string>();
  let latestUsage: TimelineUsage | undefined;

  const upsertEvent = (ev: TimelineEvent) => {
    if (suppressedIds.has(ev.id)) {
      return;
    }
    const existingIdx = indexById.get(ev.id);
    if (existingIdx !== undefined) {
      const prev = events[existingIdx]!;
      events[existingIdx] = {
        ...prev,
        ...ev,
        // Preserve start title/command if completion payload omits them.
        title: ev.title && ev.title !== "Tool result" && ev.title !== "Tool error" ? ev.title : prev.title,
        command: ev.command ?? prev.command,
        detail: ev.detail ?? prev.detail,
        detail_truncated: ev.detail_truncated ?? prev.detail_truncated,
        line_number: prev.line_number,
      };
      return;
    }
    // Collapse redundant Codex `tool_call: exec` immediately preceding `command_execution`.
    if (
      ev.kind === "command" &&
      events.length > 0 &&
      events[events.length - 1]!.kind === "tool" &&
      events[events.length - 1]!.title === "tool: exec"
    ) {
      const removed = events.pop()!;
      indexById.delete(removed.id);
      suppressedIds.add(removed.id);
    }
    indexById.set(ev.id, events.length);
    events.push(ev);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) continue;
    const lineNumber = startLine + i;

    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const obj = asObject(parsed);
        if (obj) {
          const parsedEvents = parseJsonLine(obj, lineNumber, (u) => {
            latestUsage = u;
          });
          for (const ev of parsedEvents) {
            upsertEvent(ev);
          }
          continue;
        }
      } catch {
        // Fall through to plain-text handling.
      }
    }

    const isErr = isErrorLikeLine(trimmed);
    const trunc = truncateText(trimmed, MAX_DETAIL_CHARS);
    upsertEvent({
      id: `raw_${lineNumber}`,
      kind: isErr ? "error" : "raw",
      status: isErr ? "warning" : "info",
      ...(isErr ? { severity: "warning" as const } : {}),
      title: singleLine(trimmed, 160),
      detail: trunc.text.length > 160 ? trunc.text : undefined,
      ...(trunc.truncated ? { detail_truncated: true } : {}),
      line_number: lineNumber,
    });
  }

  // Filter out dangling Codex `tool: exec` stubs that sit right before a completed exec or at tail.
  const cleaned: TimelineEvent[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const cur = events[i]!;
    const next = events[i + 1];
    if (cur.kind === "tool" && cur.title === "tool: exec" && next?.kind === "command") {
      continue;
    }
    cleaned.push(cur);
  }

  const eventsTruncated = cleaned.length > maxEvents;
  const bounded = eventsTruncated ? cleaned.slice(-maxEvents) : cleaned;
  const inFlightCount = bounded.filter((e) => e.status === "running").length;

  return {
    events: bounded,
    in_flight_count: inFlightCount,
    ...(latestUsage ? { latest_usage: latestUsage } : {}),
    events_truncated: eventsTruncated,
  };
}

/** Extracts a concise 1-line live activity headline from a log tail slice for Task List cards. */
export function extractLiveActivity(
  tailText: string,
  adapter?: AdapterKind
): LiveActivitySummary | null {
  if (!tailText.trim()) return null;
  const parsed = parseLogText(tailText, { adapter, maxEvents: 60 });
  if (parsed.events.length === 0) return null;

  // Prefer the newest meaningful non-lifecycle event (or in-flight command).
  const runningCmd = [...parsed.events]
    .reverse()
    .find((e) => e.status === "running" && e.kind === "command");
  const latestMeaningful =
    [...parsed.events]
      .reverse()
      .find((e) => e.kind !== "lifecycle" && !(e.kind === "tool" && e.title === "tool: exec")) ??
    parsed.events[parsed.events.length - 1]!;

  const target = runningCmd ?? latestMeaningful;
  const prefix =
    target.kind === "command"
      ? target.status === "running"
        ? "Running: "
        : "Ran: "
      : target.kind === "file_change"
        ? "Edited: "
        : target.kind === "error"
          ? "Error: "
          : "";

  return {
    headline: singleLine(`${prefix}${target.title}`, 140),
    ...(target.phase ? { phase: target.phase } : {}),
    ...(runningCmd?.command ? { active_command: runningCmd.command } : {}),
    last_kind: target.kind,
    in_flight_count: parsed.in_flight_count,
  };
}
