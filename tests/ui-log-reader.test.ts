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
