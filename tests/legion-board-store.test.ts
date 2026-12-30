import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LegionEngine } from "../src/legion/engine.js";
import { TaskRunner } from "../src/runner.js";
import {
  appendBoardMessage, getLegionPaths, readBoardMessages, readLatestBoardSeq, saveMembers, withLegionFileLockSync,
} from "../src/legion/store.js";

function trackReads(boardPath: string) {
  const { ino, dev } = fs.statSync(boardPath);
  const isBoard = (file: unknown) => {
    if (typeof file !== "number") return file === boardPath;
    const stat = fs.fstatSync(file);
    return stat.ino === ino && stat.dev === dev;
  };
  const reads: number[] = [];
  const read = fs.readSync;
  const readFile = fs.readFileSync;
  vi.spyOn(fs, "readSync").mockImplementation((fd, buffer, offset, length, position) => {
    const n = read(fd, buffer, offset, length, position);
    if (isBoard(fd)) reads.push(n);
    return n;
  });
  vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
    if (isBoard(file)) reads.push(Infinity);
    return readFile(file, options);
  });
  return reads;
}

describe("Board append recovery", () => {
  const legionId = "recovery";
  let home: string;
  let boardPath: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-board-"));
    boardPath = getLegionPaths(legionId, home).boardPath;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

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

  it("bounds normal append and latest-sequence reads to the tail of a large board", () => {
    post("a".repeat(2_000_000));
    post("small");
    const reads = trackReads(boardPath);
    expect(post("next").seq).toBe(3);
    expect(readLatestBoardSeq(legionId, home)).toBe(3);
    expect(reads.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(128 * 1024);
    reads.length = 0;
    expect(readBoardMessages(legionId, { author: "coordinator", sinceSeq: 1, limit: 2 }, home)
      .map(m => m.text)).toEqual(["small", "next"]);
    expect(reads.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(64 * 1024);
    for (const sinceSeq of [2, 3]) {
      reads.length = 0;
      expect(readBoardMessages(legionId, { sinceSeq, limit: 50 }, home).map(m => m.text))
        .toEqual(sinceSeq === 2 ? ["next"] : []);
      expect(reads.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(64 * 1024);
    }
  });

  it("preserves long unterminated records and repairs split UTF-8 across read chunks", () => {
    const first = post("中文".repeat(70_000));
    fs.truncateSync(boardPath, fs.statSync(boardPath).size - 1);
    const second = post("second");
    const damaged = Buffer.from('{"seq":3,"text":"' + "中文".repeat(70_000));
    fs.appendFileSync(boardPath, damaged.subarray(0, -1));
    const third = post("third");
    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    expect(readBoardMessages(legionId, undefined, home)).toEqual([first, second, third]);
  });

  it("updates exact counts, early signals and screenshots without rescanning the board", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const engine = new LegionEngine({ marshaiHome: home, runner: new TaskRunner({ marshaiHome: home }) });
    const { legion, members } = engine.createLegion({ title: "Large board", cwd: home });
    const id = legion.legionId;
    const file = getLegionPaths(id, home).boardPath;
    const worker = { ...members[0], name: "worker", role: "worker" as const };
    saveMembers(id, [...members, worker], home);
    const row = {
      author: "other", channel: "main", legionId: id, timestamp: "2020-01-01T00:00:00Z",
      mentions: [], channelMentions: [], citations: [], tags: [], screenshots: [],
    };
    const early = { ...row, seq: 1, text: "@worker [done]", tags: ["done"], screenshots: [{ path: "/old" }] };
    const lines = Array.from({ length: 200 }, (_, i) =>
      JSON.stringify({ ...row, seq: i + 2, text: "中".repeat(4000) }));
    fs.writeFileSync(file, [JSON.stringify(early), "malformed", ...lines, ""].join("\r\n"));
    const reads = trackReads(file);
    const first = engine.buildOverview(id);
    expect(first.counts).toMatchObject({ messages: 201, doneCount: 1 });
    expect(first.latestMessages).toHaveLength(20);
    expect(first.stalls.map(stall => stall.kind)).toEqual(["unanswered_mention", "no_coordinator_activity"]);
    first.latestMessages[0].text = "mutated";
    first.recentScreenshots[0].path = "mutated";
    const coldReads = reads.splice(0);
    expect(Math.max(...coldReads)).toBeLessThanOrEqual(64 * 1024);
    expect(engine.checkStall(id).stalls).toEqual(first.stalls);
    expect(engine.buildOverview(id).latestMessages[0].text).toBe("中".repeat(4000));
    const reply = { ...row, seq: 202, author: "worker", text: "[done] reply", tags: ["done"] };
    fs.appendFileSync(file, JSON.stringify(reply) + "\n");
    const next = engine.getStatus(id);
    expect(next.counts).toMatchObject({ messages: 202, doneCount: 2 });
    expect(next.stalls).toMatchObject([{ kind: "no_coordinator_activity", seq: 202 }]);
    const overview = engine.buildOverview(id);
    expect(overview.latestMessages.at(-1)).toEqual(reply);
    expect(overview.recentScreenshots).toEqual(early.screenshots);
    expect(reads.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(64 * 1024);
    saveMembers(id, [...members, { ...worker, name: "worker-2" }], home);
    expect(engine.checkStall(id).stalls).toContainEqual(expect.objectContaining({
      kind: "unanswered_mention", member: "worker-2", seq: 1,
    }));
  });

  it("rebuilds a summary on replacement, truncation or tail repair and refuses symlink swaps", async () => {
    const engine = new LegionEngine({ marshaiHome: home, runner: new TaskRunner({ marshaiHome: home }) });
    const { legion: { legionId: id } } = engine.createLegion({ title: "Recovery", cwd: home });
    const file = getLegionPaths(id, home).boardPath;
    const send = (text: string) => engine.postMessage({ legionId: id, author: "coordinator", text, wake: false });
    const { message } = await send("[done]");
    const counts = () => engine.getStatus(id).counts;
    expect(counts().doneCount).toBe(1);
    fs.appendFileSync(file, '{"seq":2,');
    expect(counts().messages).toBe(1);
    await send("repaired");
    expect(counts()).toMatchObject({ messages: 2, doneCount: 1 });
    fs.truncateSync(file, 0);
    expect(counts()).toMatchObject({ messages: 0, doneCount: 0 });
    await send("again");
    expect(counts().doneCount).toBe(0);
    fs.renameSync(file, file + ".old");
    fs.writeFileSync(file, JSON.stringify(message));
    expect(counts().doneCount).toBe(1);
    await send("newline repaired");
    expect(counts()).toMatchObject({ messages: 2, doneCount: 1 });
    fs.unlinkSync(file);
    fs.symlinkSync(file + ".old", file);
    expect(counts).toThrow(/symlink/i);
  });

  it("retries a short read if a writer repairs an interrupted tail during a scan", () => {
    const first = post("first");
    const size = fs.statSync(boardPath).size;
    fs.appendFileSync(boardPath, '{"seq":2,');
    const read = fs.readSync;
    vi.spyOn(fs, "readSync").mockImplementationOnce((fd, buffer, offset, length, position) => {
      fs.truncateSync(boardPath, size);
      return read(fd, buffer, offset, length, position);
    });
    expect(readLatestBoardSeq(legionId, home)).toBe(first.seq);
  });
});
