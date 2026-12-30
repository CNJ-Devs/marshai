import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LegionEngine } from "../src/legion/engine.js";
import { getLegionPaths, saveLegion, saveMembers } from "../src/legion/store.js";
import type { LegionBoardMessage, LegionMember } from "../src/legion/types.js";
import { TaskRunner } from "../src/runner.js";

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-board-"));
  const engine = new LegionEngine({ marshaiHome: home, runner: new TaskRunner({ marshaiHome: home }) });
  onTestFinished(() => {
    engine.dispose();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const { legion, members } = engine.createLegion({ title: "Board", cwd: home });
  const { legionId } = legion;
  const { boardPath } = getLegionPaths(legionId, home);
  const post = (text: string, author = "coordinator") =>
    engine.postMessage({ legionId, author, text, wake: false });
  return { home, engine, legion, legionId, members, boardPath, post };
}

function appendAfterNextSnapshot(boardPath: string, message: LegionBoardMessage) {
  const read = fs.readFileSync;
  const spy = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
    const snapshot = read(file, options);
    if (file === boardPath) {
      spy.mockRestore();
      fs.appendFileSync(boardPath, `${JSON.stringify(message)}\n`);
    }
    return snapshot;
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Board cursors", () => {
  it.each(["mission", "wargame"] as const)("keeps a concurrent %s post available after a filtered read", async kind => {
    const { home, engine, legion, legionId, boardPath, post } = fixture();
    saveLegion({ ...legion, kind }, home);
    const { message: first } = await post("first");
    const { message: visible } = await post("notice", "system");
    if (kind === "wargame") await post("private", "cand-2");
    const next = { ...first, text: "concurrent", seq: kind === "wargame" ? 4 : 3 };
    appendAfterNextSnapshot(boardPath, next);

    const query = { legionId, viewer: "cand-1", author: "coordinator" };
    const page = engine.readBoard(query);
    expect(page).toEqual({ messages: [first], latestSeq: visible.seq });
    expect(engine.readBoard({ ...query, sinceSeq: page.latestSeq }).messages).toEqual([next]);
  });

  it("does not advance a timeout cursor past a post arriving after the deadline check", async () => {
    const { engine, legionId, boardPath, post } = fixture();
    const { message } = await post("before wait");
    const next = { ...message, text: "concurrent", seq: message.seq + 1 };
    vi.useFakeTimers();
    const wait = engine.waitBoard({ legionId, sinceSeq: message.seq, timeoutMs: 10 });
    appendAfterNextSnapshot(boardPath, next);
    vi.advanceTimersByTime(10);
    const result = await wait;
    expect(result).toEqual({ messages: [], timedOut: true, latestSeq: message.seq });
    expect(engine.readBoard({ legionId, sinceSeq: result.latestSeq }).messages).toEqual([next]);
  });

  it("retains the last checked cursor when aborted before a new post is evaluated", async () => {
    const { engine, legionId, boardPath, post } = fixture();
    const { message } = await post("before wait");
    const controller = new AbortController();
    const wait = engine.waitBoard({ legionId, sinceSeq: message.seq, signal: controller.signal });
    const next = { ...message, text: "concurrent", seq: message.seq + 1 };
    fs.appendFileSync(boardPath, `${JSON.stringify(next)}\n`);
    controller.abort();
    const result = await wait;
    expect(result).toEqual({ messages: [], timedOut: true, latestSeq: message.seq });
    expect(engine.readBoard({ legionId, sinceSeq: result.latestSeq }).messages).toEqual([next]);
  });
});

describe("Targeted Board waits", () => {
  it("delivers a shard group post to the same eligible members as posting", async () => {
    const { engine, legionId, home, members, post } = fixture();
    const shard = (name: string): LegionMember => ({ ...members[0]!, name, role: "worker" });
    saveMembers(legionId, [...members, shard("shard-1"), shard("shard-2"),
      { ...shard("shard-3"), status: "killed" }], home);
    const group = await post("@shard review");
    expect(group.recipients).toEqual(["shard-1", "shard-2"]);
    await post("@shard own update", "shard-1");
    await post("@shard-2 another task");
    const direct = await post("@shard-1 follow up");
    const wait = (mentionTarget: string) =>
      engine.waitBoard({ legionId, sinceSeq: 0, mentionTarget, timeoutMs: 10 });
    expect((await wait(" @SHARD-1 ")).messages).toEqual([group.message, direct.message]);
    expect((await wait("shard-3")).messages).toEqual([]);
  });

  it("gives an exact member name precedence over the matching shard group", async () => {
    const { engine, legionId, home, members, post } = fixture();
    saveMembers(legionId, [...members, ...["shard", "shard-1"].map(name =>
      ({ ...members[0]!, name, role: "worker" as const }))], home);
    const exact = await post("@shard review");
    expect(exact.recipients).toEqual(["shard"]);
    const result = await engine.waitBoard({ legionId, sinceSeq: 0, mentionTarget: "shard-1", timeoutMs: 10 });
    expect(result).toEqual({ messages: [], latestSeq: exact.message.seq, timedOut: true });
  });
});
