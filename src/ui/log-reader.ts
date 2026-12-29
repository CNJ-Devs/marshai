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

function alignBufferToNewlineStart(buffer: Buffer): { sliced: Buffer; skippedBytes: number } {
  const nl = buffer.indexOf(0x0a);
  if (nl === -1) {
    return { sliced: Buffer.alloc(0), skippedBytes: buffer.length };
  }
  return { sliced: buffer.subarray(nl + 1), skippedBytes: nl + 1 };
}

function alignBufferToNewlineEnd(buffer: Buffer): Buffer {
  const lastNl = buffer.lastIndexOf(0x0a);
  if (lastNl === -1) {
    return Buffer.alloc(0);
  }
  return buffer.subarray(0, lastNl + 1);
}

function tailLineOffset(buffer: Buffer, maxLines: number): number {
  let end = buffer.length;
  if (buffer[end - 1] === 0x0a) end--;
  for (let i = 0; i < maxLines; i++) {
    if (end <= 0) return 0;
    end = buffer.lastIndexOf(0x0a, end - 1);
  }
  return end + 1;
}

function toRawLines(text: string, maxLines = 400): { lines: RawLogLine[]; truncated: boolean } {
  if (!text) return { lines: [], truncated: false };
  const split = text.replace(/\r\n/g, "\n").split("\n");
  if (split.at(-1) === "") split.pop();
  const truncated = split.length > maxLines;
  const visible = truncated ? split.slice(-maxLines) : split;
  const baseLine = split.length - visible.length + 1;
  return {
    lines: visible.map((raw, i) => {
      if (raw.length <= MAX_RAW_LINE_CHARS) {
        return { line_number: baseLine + i, text: raw };
      }
      return {
        line_number: baseLine + i,
        text: `${raw.slice(0, MAX_RAW_LINE_CHARS)} … [truncated ${raw.length - MAX_RAW_LINE_CHARS} chars]`,
        truncated: true,
      };
    }),
    truncated,
  };
}

/**
 * Reads a bounded window of a task's `output.log` without loading the entire file into memory.
 * Supports:
 * - Initial tail load (omit `cursorByte` & `beforeByte`)
 * - Incremental polling (`cursorByte`, aligned to `\n` while running so JSONL lines never tear)
 * - Backward history pagination (`beforeByte`)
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
  if (!params.logPath) {
    return {
      exists: false,
      file_size: 0,
      mtime_ms: null,
      start_byte: 0,
      end_byte: 0,
      next_cursor_byte: 0,
      has_more_before: false,
      incremental: false,
      mode,
      events: [],
      events_truncated: false,
      in_flight_count: 0,
      raw_lines: [],
      raw_truncated: false,
    };
  }

  const stat = statSafeRegularFile(params.logPath);
  if (!stat) {
    return {
      exists: false,
      file_size: 0,
      mtime_ms: null,
      start_byte: 0,
      end_byte: 0,
      next_cursor_byte: 0,
      has_more_before: false,
      incremental: false,
      mode,
      events: [],
      events_truncated: false,
      in_flight_count: 0,
      raw_lines: [],
      raw_truncated: false,
    };
  }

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

  let readStart = 0;
  let readEnd = stat.size;
  let shouldSkipFirstPartial = false;

  if (isIncremental) {
    const cursor = Math.min(Math.floor(params.cursorByte!), stat.size);
    if (cursor === stat.size) {
      return {
        exists: true,
        file_size: stat.size,
        mtime_ms: stat.mtimeMs,
        start_byte: cursor,
        end_byte: cursor,
        next_cursor_byte: cursor,
        has_more_before: cursor > 0,
        incremental: true,
        mode,
        events: [],
        events_truncated: false,
        in_flight_count: 0,
        raw_lines: [],
        raw_truncated: false,
      };
    }
    readStart = cursor;
    readEnd = Math.min(stat.size, cursor + maxBytes);
  } else if (isBackward) {
    readEnd = Math.min(Math.floor(params.beforeByte!), stat.size);
    readStart = Math.max(0, readEnd - maxBytes);
    shouldSkipFirstPartial = readStart > 0;
  } else {
    readEnd = stat.size;
    readStart = Math.max(0, stat.size - maxBytes);
    shouldSkipFirstPartial = readStart > 0;
  }

  const range = readFileByteRange(params.logPath, readStart, readEnd - readStart);
  if (!range) {
    return {
      exists: false,
      file_size: 0,
      mtime_ms: null,
      start_byte: 0,
      end_byte: 0,
      next_cursor_byte: 0,
      has_more_before: false,
      incremental: isIncremental,
      mode,
      events: [],
      events_truncated: false,
      in_flight_count: 0,
      raw_lines: [],
      raw_truncated: false,
    };
  }

  let effectiveStart = readStart;
  let working = range.buffer;

  if (shouldSkipFirstPartial) {
    const aligned = alignBufferToNewlineStart(working);
    effectiveStart += aligned.skippedBytes;
    working = aligned.sliced;
  }

  let effectiveEnd = readStart + range.buffer.length;
  // While the executor is still writing, hold back any trailing incomplete line until the next poll.
  if (params.isRunning && working.length > 0 && working[working.length - 1] !== 0x0a) {
    const trimmed = alignBufferToNewlineEnd(working);
    if (trimmed.length === 0 && isIncremental && range.fileSize - effectiveStart < maxBytes) {
      return {
        exists: true,
        file_size: range.fileSize,
        mtime_ms: range.mtimeMs,
        start_byte: effectiveStart,
        end_byte: effectiveStart,
        next_cursor_byte: effectiveStart,
        has_more_before: effectiveStart > 0,
        incremental: true,
        mode,
        events: [],
        events_truncated: false,
        in_flight_count: 0,
        raw_lines: [],
        raw_truncated: false,
      };
    }
    if (trimmed.length > 0) {
      effectiveEnd = effectiveStart + trimmed.length;
      working = trimmed;
    }
  }

  // A byte window can contain more rows than either view can show. Keep that prefix pageable.
  if (mode === "both" && !isIncremental) {
    const limit = Math.min(params.maxRawLines ?? 400, params.maxEvents ?? DEFAULT_MAX_EVENTS);
    const skipped = limit > 0 ? tailLineOffset(working, limit) : 0;
    effectiveStart += skipped;
    working = working.subarray(skipped);
  }

  const text = working.toString("utf8");
  const parsed =
    mode === "raw"
      ? {
          events: [] as TimelineEvent[],
          events_truncated: false,
          in_flight_count: 0,
          latest_usage: undefined,
        }
      : parseLogText(text, {
          adapter: params.adapter,
          maxEvents: params.maxEvents ?? DEFAULT_MAX_EVENTS,
          // Disjoint byte windows need distinct parser-generated IDs (e.g. raw_1).
          startLine: effectiveStart + 1,
        });
  for (const event of parsed.events) event.line_number -= effectiveStart;

  const rawResult =
    mode === "timeline"
      ? { lines: [] as RawLogLine[], truncated: false }
      : toRawLines(text, params.maxRawLines ?? 400);

  return {
    exists: true,
    file_size: range.fileSize,
    mtime_ms: range.mtimeMs,
    start_byte: effectiveStart,
    end_byte: effectiveEnd,
    next_cursor_byte: effectiveEnd,
    has_more_before: effectiveStart > 0,
    incremental: isIncremental,
    mode,
    events: parsed.events,
    events_truncated: parsed.events_truncated,
    in_flight_count: parsed.in_flight_count,
    ...(parsed.latest_usage ? { latest_usage: parsed.latest_usage } : {}),
    raw_lines: rawResult.lines,
    raw_truncated: rawResult.truncated,
  };
}
