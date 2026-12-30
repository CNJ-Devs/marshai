import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendBoardMessage, getLegionPaths, readBoardMessages, withLegionFileLockSync,
} from "../src/legion/store.js";

describe("Board append recovery", () => {
  const legionId = "recovery";
  let home: string;
  let boardPath: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-board-"));
    boardPath = getLegionPaths(legionId, home).boardPath;
  });

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function post(text: string) {
    return withLegionFileLockSync(legionId, () => appendBoardMessage(legionId, {
      author: "coordinator", channel: "main", text, timestamp: new Date().toISOString(),
      mentions: [], channelMentions: [], citations: [], tags: [], screenshots: [],
    }, home), home);
  }

  it("removes only the interrupted suffix before allocating consecutive sequences", () => {
    const first = post("编译完毕 🛠");
    fs.appendFileSync(boardPath, "older malformed row\r\n\n");
    const prefix = fs.readFileSync(boardPath, "utf8");
    fs.appendFileSync(boardPath, Buffer.from('{"seq":2,"text":"中').subarray(0, -1));
    const a = post("A");
    const b = post("B");

    expect([a.seq, b.seq]).toEqual([2, 3]);
    expect(readBoardMessages(legionId, undefined, home)).toEqual([first, a, b]);
    expect(fs.readFileSync(boardPath, "utf8")).toBe(
      `${prefix}${JSON.stringify(a)}\n${JSON.stringify(b)}\n`
    );
  });

  it("keeps a complete last record whose newline was interrupted", () => {
    const first = post("first");
    const second = post("second");
    fs.truncateSync(boardPath, fs.statSync(boardPath).size - 1);
    const a = post("A");
    const b = post("B");

    expect([a.seq, b.seq]).toEqual([3, 4]);
    expect(readBoardMessages(legionId, undefined, home)).toEqual([first, second, a, b]);
  });

  it("recovers an interrupted first record without reserving a sequence", () => {
    fs.mkdirSync(path.dirname(boardPath), { recursive: true });
    fs.writeFileSync(boardPath, '{"seq":1,');
    const a = post("A");
    const b = post("B");

    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(readBoardMessages(legionId, undefined, home)).toEqual([a, b]);
  });

  it("refuses to repair a symlink target", () => {
    fs.mkdirSync(path.dirname(boardPath), { recursive: true });
    const target = path.join(home, "other.jsonl");
    fs.writeFileSync(target, '{"seq":1,');
    fs.symlinkSync(target, boardPath);
    expect(() => post("A")).toThrow(/symlink/);
    expect(fs.readFileSync(target, "utf8")).toBe('{"seq":1,');
  });
});
