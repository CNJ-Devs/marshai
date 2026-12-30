import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_RAW_LINE_CHARS, readTaskLogWindow } from "../src/ui/log-reader.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-log-reader-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("UI bounded log reader", () => {
  it("holds the very first partial JSONL row until its newline arrives", () => {
    const logPath = path.join(makeTempDir(), "output.log");
    const row = JSON.stringify({
      type: "item.completed", item: { id: "first", type: "agent_message", text: "你好" },
    });
    const bytes = Buffer.from(row + "\r\n");
    const split = bytes.indexOf("好") + 1;
    fs.writeFileSync(logPath, bytes.subarray(0, split));
    const tail = readTaskLogWindow({ logPath, isRunning: true });
    expect(tail).toMatchObject({ start_byte: 0, end_byte: 0, next_cursor_byte: 0, raw_lines: [], events: [] });
    fs.appendFileSync(logPath, bytes.subarray(split));
    const next = readTaskLogWindow({ logPath, isRunning: true, cursorByte: tail.next_cursor_byte });
    expect(next.raw_lines).toEqual([{ line_number: 1, text: row }]);
    expect(next.events).toMatchObject([{ id: "first", title: "你好" }]);
    expect(next.next_cursor_byte).toBe(bytes.length);
  });

  it.each(["both", "raw", "timeline"] as const)("pages a 600-line burst without gaps in %s mode", (mode) => {
    const logPath = path.join(makeTempDir(), "output.log");
    const rows = Array.from({ length: 600 }, (_, i) => `行 ${i}`);
    const prefix = "previous\n";
    const bytes = Buffer.from(prefix + rows.join("\r\n") + "\r\n");
    fs.writeFileSync(logPath, bytes);
    let cursor = prefix.length;
    const limit = mode === "raw" ? 400 : 250;
    for (let i = 0; i < rows.length; i += limit) {
      const page = readTaskLogWindow({ logPath, cursorByte: cursor, mode, isRunning: true });
      const expected = rows.slice(i, i + limit);
      expect(page.start_byte).toBe(cursor);
      expect(page.raw_lines.map((line) => line.text)).toEqual(mode === "timeline" ? [] : expected);
      expect(page.events.map((event) => event.title)).toEqual(mode === "raw" ? [] : expected);
      cursor += Buffer.byteLength(expected.join("\r\n") + "\r\n");
      expect(page.end_byte).toBe(cursor);
      expect(page.next_cursor_byte).toBe(cursor);
    }
    expect(cursor).toBe(bytes.length);
    const tail = readTaskLogWindow({ logPath, mode });
    expect(tail.start_byte).toBe(bytes.length - Buffer.byteLength(rows.slice(-limit).join("\r\n") + "\r\n"));
  });

  it("keeps a terminal row spanning a byte boundary intact and flushes its unterminated tail", () => {
    const logPath = path.join(makeTempDir(), "output.log");
    const first = "a".repeat(4094) + "\n";
    const last = "终点";
    fs.writeFileSync(logPath, first + last);
    const page = readTaskLogWindow({ logPath, cursorByte: 0, maxBytes: 4096 });
    expect(page.next_cursor_byte).toBe(first.length);
    expect(page.raw_lines).toHaveLength(1);
    const end = readTaskLogWindow({ logPath, cursorByte: page.next_cursor_byte, maxBytes: 4096 });
    expect(end.raw_lines).toEqual([{ line_number: 1, text: last }]);
    expect(end.next_cursor_byte).toBe(end.file_size);
  });

  it("keeps multi-event JSONL rows together when they exceed a page's combined event budget", () => {
    const logPath = path.join(makeTempDir(), "output.log");
    const rows = ["first", "second"].map((name) => JSON.stringify({
      type: "assistant",
      message: { content: Array.from({ length: 6 }, (_, i) => ({ type: "text", text: `${name} ${i}` })) },
    }));
    fs.writeFileSync(logPath, rows.join("\n") + "\n");
    const split = Buffer.byteLength(rows[0]! + "\n");
    const first = readTaskLogWindow({ logPath, cursorByte: 0, maxEvents: 10 });
    const last = readTaskLogWindow({ logPath, maxEvents: 10 });
    expect(first.next_cursor_byte).toBe(split);
    expect(last.start_byte).toBe(split);
    expect(first.events.map((event) => event.title)).toEqual(Array.from({ length: 6 }, (_, i) => `first ${i}`));
    expect(last.events.map((event) => event.title)).toEqual(Array.from({ length: 6 }, (_, i) => `second ${i}`));
    expect(first.events_truncated || last.events_truncated).toBe(false);
  });

  it("makes bounded backward progress across a 300,001-byte line", () => {
    const logPath = path.join(makeTempDir(), "output.log");
    fs.writeFileSync(logPath, "x".repeat(300_000) + "\n");
    const tail = readTaskLogWindow({ logPath });
    expect(tail.end_byte).toBe(300_001);
    expect(tail.start_byte).toBe(300_001 - 256 * 1024);
    expect(tail.has_more_before).toBe(true);
    expect(tail.raw_truncated).toBe(true);
    expect(tail.events_truncated).toBe(true);
    expect(tail.raw_lines).toMatchObject([{ truncated: true }]);
    const earlier = readTaskLogWindow({ logPath, beforeByte: tail.start_byte });
    expect(earlier).toMatchObject({ start_byte: 0, end_byte: tail.start_byte, has_more_before: false });
    expect(earlier.raw_lines).toMatchObject([{ truncated: true }]);
  });

  it("keeps a full row that begins exactly at the tail window boundary", () => {
    const logPath = path.join(makeTempDir(), "output.log");
    const row = "x".repeat(4095);
    fs.writeFileSync(logPath, `old\n${row}\n`);
    const tail = readTaskLogWindow({ logPath, maxBytes: 4096, isRunning: true });
    expect(tail.start_byte).toBe(4);
    expect(tail.raw_lines).toEqual([{ line_number: 1, text: row }]);
    expect(tail.raw_truncated).toBe(false);
    expect(tail.events_truncated).toBe(false);
  });

  it("aligns incremental polling to newline boundaries while running so JSONL never tears", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "output.log");
    const line1 = JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "First" } });
    fs.writeFileSync(logPath, `${line1}\n{"type":"item.started","item":{"id":"m2"`, "utf8");

    const win1 = readTaskLogWindow({ logPath, adapter: "codex", isRunning: true });
    expect(win1.exists).toBe(true);
    expect(win1.events).toHaveLength(1);
    expect(win1.events[0]?.id).toBe("m1");
    // Trailing partial line must be held back for the next poll.
    expect(win1.next_cursor_byte).toBe(Buffer.byteLength(`${line1}\n`, "utf8"));
    expect(win1.next_cursor_byte).toBeLessThan(win1.file_size);

    // Finish writing the partial line.
    fs.appendFileSync(logPath, `,"type":"agent_message","text":"Second"}}\n`, "utf8");
    const win2 = readTaskLogWindow({
      logPath,
      adapter: "codex",
      isRunning: true,
      cursorByte: win1.next_cursor_byte,
    });
    expect(win2.incremental).toBe(true);
    expect(win2.events).toHaveLength(1);
    expect(win2.events[0]?.id).toBe("m2");
    expect(win2.next_cursor_byte).toBe(win2.file_size);
  });

  it("caps tail window bytes and supports backward pagination", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "output.log");
    const lines = Array.from({ length: 120 }, (_, i) =>
      JSON.stringify({
        type: "item.completed",
        item: { id: `m_${i}`, type: "agent_message", text: `Line ${i} ${"a".repeat(80)}` },
      })
    );
    fs.writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");

    const tail = readTaskLogWindow({
      logPath,
      adapter: "codex",
      maxBytes: 4096,
      mode: "both",
    });
    expect(tail.has_more_before).toBe(true);
    expect(tail.end_byte).toBe(tail.file_size);
    expect(tail.end_byte - tail.start_byte).toBeLessThanOrEqual(4096);
    expect(tail.events.length).toBeGreaterThan(0);

    const earlier = readTaskLogWindow({
      logPath,
      adapter: "codex",
      beforeByte: tail.start_byte,
      maxBytes: 4096,
      mode: "both",
    });
    expect(earlier.end_byte).toBe(tail.start_byte);
    expect(earlier.events.length).toBeGreaterThan(0);
    expect(earlier.events[0]?.id).not.toBe(tail.events[0]?.id);
  });

  it("truncates ultra-long raw lines to protect iframe memory", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "output.log");
    fs.writeFileSync(logPath, `${"z".repeat(MAX_RAW_LINE_CHARS + 5000)}\n`, "utf8");

    const win = readTaskLogWindow({ logPath, mode: "raw" });
    expect(win.raw_lines).toHaveLength(1);
    expect(win.raw_lines[0]?.truncated).toBe(true);
    expect(win.raw_lines[0]?.text.length).toBeLessThan(MAX_RAW_LINE_CHARS + 120);
  });
});
