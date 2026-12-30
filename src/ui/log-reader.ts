import type { AdapterKind } from "../types.js";
import { parseLogText, type TimelineEvent, type TimelineUsage } from "./log-parser.js";
import { readFileByteRange, statSafeRegularFile } from "./safe-fs.js";

export const DEFAULT_LOG_WINDOW_BYTES = 256 * 1024;
export const MAX_LOG_WINDOW_BYTES = 512 * 1024;
export const MAX_RAW_LINE_CHARS = 8192;
export const DEFAULT_MAX_EVENTS = 250;

export type LogReadMode = "timeline" | "raw" | "both";

export interface RawLogLine {
  line_number: number;
  text: string;
  truncated?: boolean;
}

export interface TaskLogWindow {
  exists: boolean;
  file_size: number;
  mtime_ms: number | null;
  start_byte: number;
  end_byte: number;
  next_cursor_byte: number;
  has_more_before: boolean;
  incremental: boolean;
  mode: LogReadMode;
  events: TimelineEvent[];
  events_truncated: boolean;
  in_flight_count: number;
  latest_usage?: TimelineUsage;
  raw_lines: RawLogLine[];
  raw_truncated: boolean;
}

function clampWindowBytes(requested?: number): number {
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_LOG_WINDOW_BYTES;
  }
  return Math.max(4096, Math.min(Math.floor(requested), MAX_LOG_WINDOW_BYTES));
}

function limitLines(buffer: Buffer, limit: number, fromStart: boolean): Buffer {
  if (fromStart) {
    let end = 0;
    for (let i = 0; i < limit; i++) {
      const nl = buffer.indexOf(0x0a, end);
      if (nl < 0) return buffer;
      end = nl + 1;
    }
    return buffer.subarray(0, end);
  }

  let start = buffer.length;
  if (buffer[start - 1] === 0x0a) start--;
  for (let i = 0; i < limit; i++) {
    if (start <= 0) return buffer;
    start = buffer.lastIndexOf(0x0a, start - 1);
  }
  return buffer.subarray(start + 1);
}

function toRawLines(text: string): RawLogLine[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((raw, i) => {
    if (raw.length <= MAX_RAW_LINE_CHARS) return { line_number: i + 1, text: raw };
    return {
      line_number: i + 1,
      text: `${raw.slice(0, MAX_RAW_LINE_CHARS)} … [truncated ${raw.length - MAX_RAW_LINE_CHARS} chars]`,
      truncated: true,
    };
  });
}

/**
 * Poll forward from cursorByte, or read back from beforeByte (default EOF).
 * Only rows larger than the byte budget may require multiple bounded fragments.
 */
export function readTaskLogWindow(params: {
  logPath: string | null;
  adapter?: AdapterKind;
  isRunning?: boolean;
  mode?: LogReadMode;
  cursorByte?: number;
  beforeByte?: number;
  maxBytes?: number;
  maxEvents?: number;
  maxRawLines?: number;
}): TaskLogWindow {
  const mode: LogReadMode = params.mode ?? "both";
  const stat = params.logPath ? statSafeRegularFile(params.logPath) : null;
  const maxBytes = clampWindowBytes(params.maxBytes);
  const isIncremental =
    typeof params.cursorByte === "number" &&
    Number.isFinite(params.cursorByte) &&
    params.cursorByte >= 0;
  const isBackward =
    !isIncremental &&
    typeof params.beforeByte === "number" &&
    Number.isFinite(params.beforeByte) &&
    params.beforeByte > 0;

  const size = stat?.size ?? 0;
  const readEnd = isBackward ? Math.min(Math.floor(params.beforeByte!), size) : size;
  const readStart = isIncremental
    ? Math.min(Math.floor(params.cursorByte!), size)
    : Math.max(0, readEnd - maxBytes);
  // Inspect the preceding byte so a window starting exactly on a line boundary keeps that row.
  const lookBehind = readStart > 0 ? 1 : 0;
  const readLength = Math.min(readEnd - readStart, maxBytes);
  const range = stat && params.logPath
    ? readFileByteRange(params.logPath, readStart - lookBehind, readLength + lookBehind)
    : null;
  if (!range) {
    return {
      exists: false,
      file_size: 0,
      mtime_ms: null,
      start_byte: 0,
      end_byte: 0,
      next_cursor_byte: 0,
      has_more_before: false,
      incremental: !!stat && isIncremental,
      mode,
      events: [],
      events_truncated: false,
      in_flight_count: 0,
      raw_lines: [],
      raw_truncated: false,
    };
  }

  const startsMidLine = lookBehind > 0 && range.buffer[0] !== 0x0a;
  let availableStart = Math.min(range.fileSize, readStart);
  let available = range.buffer.subarray(lookBehind);
  const atEof = readStart + available.length >= range.fileSize;
  if (!isIncremental && startsMidLine) {
    const nl = available.indexOf(0x0a);
    // A single oversized row must still move the history cursor back by a bounded fragment.
    if (nl >= 0 && nl + 1 < available.length) {
      availableStart += nl + 1;
      available = available.subarray(nl + 1);
    }
  }

  // The file can grow between the initial stat and read. Only terminal EOF seals a row without LF.
  if ((atEof && params.isRunning) || (!atEof && !isBackward)) {
    const complete = available.lastIndexOf(0x0a) + 1;
    const oversized = isIncremental && !atEof && complete === 0 && available.length === maxBytes;
    if (!oversized) available = available.subarray(0, complete);
  }

  const maxEvents = Math.max(1, Math.floor(params.maxEvents ?? DEFAULT_MAX_EVENTS));
  const maxRawLines = Math.max(1, Math.floor(params.maxRawLines ?? 400));
  let limit = mode === "raw" ? maxRawLines : mode === "timeline" ? maxEvents : Math.min(maxRawLines, maxEvents);
  for (;;) {
    const window = limitLines(available, limit, isIncremental);
    const start = availableStart + (isIncremental ? 0 : available.length - window.length);
    const end = start + window.length;
    const text = window.toString("utf8");
    const parsed = mode === "raw" ? undefined : parseLogText(text, {
      adapter: params.adapter,
      maxEvents,
      // Disjoint byte windows need distinct parser-generated IDs (e.g. raw_1).
      startLine: start + 1,
    });
    // One Claude JSONL row can expand to several events. Keep whole rows pageable until
    // only an indivisible row remains, in which case the parser reports truncation.
    if (parsed?.events_truncated) {
      const count = text.split("\n").length - Number(text.endsWith("\n"));
      if (count > 1) {
        limit = Math.ceil(count / 2);
        continue;
      }
    }

    for (const event of parsed?.events ?? []) event.line_number -= start;
    const rawLines = mode === "timeline" ? [] : toRawLines(text);
    const partialStart = window.length > 0 && startsMidLine && start === readStart;
    const partialEnd = window.length > 0 && end < range.fileSize && window.at(-1) !== 0x0a;
    if (partialStart && rawLines.length) rawLines[0]!.truncated = true;
    if (partialEnd && rawLines.length) rawLines.at(-1)!.truncated = true;

    return {
      exists: true,
      file_size: range.fileSize,
      mtime_ms: range.mtimeMs,
      start_byte: start,
      end_byte: end,
      next_cursor_byte: end,
      has_more_before: start > 0,
      incremental: isIncremental,
      mode,
      events: parsed?.events ?? [],
      events_truncated: !!parsed && (parsed.events_truncated || partialStart || partialEnd),
      in_flight_count: parsed?.in_flight_count ?? 0,
      ...(parsed?.latest_usage ? { latest_usage: parsed.latest_usage } : {}),
      raw_lines: rawLines,
      raw_truncated: mode !== "timeline" && (partialStart || partialEnd),
    };
  }
}
