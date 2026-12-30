import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CorruptTaskMetadataError,
  createTaskDir,
  createTaskId,
  listTasks,
  listTasksDetailed,
  loadTask,
  readLogTail,
  saveTask,
} from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("store", () => {
  it("saves, loads, and lists task records ordered newest first", () => {
    const home = makeTempDir();

    const id1 = createTaskId();
    const paths1 = createTaskDir(id1, home);
    const rec1: TaskRecord = {
      taskId: id1,
      kind: "run",
      executor: "codex",
      adapter: "codex",
      cwd: "/tmp/repo",
      status: "completed",
      createdAt: "2026-12-07T01:00:00.000Z",
      updatedAt: "2026-12-07T01:00:10.000Z",
      logPath: paths1.logPath,
      outputPath: paths1.outputPath,
    };
    saveTask(rec1, home);

    const id2 = `${createTaskId()}_2`;
    const paths2 = createTaskDir(id2, home);
    const rec2: TaskRecord = {
      ...rec1,
      taskId: id2,
      createdAt: "2026-12-07T02:00:00.000Z",
      updatedAt: "2026-12-07T02:00:05.000Z",
      logPath: paths2.logPath,
      outputPath: paths2.outputPath,
    };
    saveTask(rec2, home);

    expect(loadTask(id1, home)?.taskId).toBe(id1);
    expect(loadTask("missing", home)).toBeNull();

    const listed = listTasks(10, home);
    expect(listed.map((t) => t.taskId)).toEqual([id2, id1]);
  });

  it("round-trips opencode and cursor adapter task records cleanly", () => {
    const home = makeTempDir();
    for (const adapter of ["opencode", "cursor"] as const) {
      const id = `${createTaskId()}_${adapter}`;
      const paths = createTaskDir(id, home);
      saveTask(
        {
          taskId: id,
          kind: "run",
          executor: adapter,
          adapter,
          cwd: "/tmp/repo",
          status: "completed",
          createdAt: "2026-12-27T01:00:00.000Z",
          updatedAt: "2026-12-27T01:00:10.000Z",
          logPath: paths.logPath,
          outputPath: paths.outputPath,
        },
        home
      );
      expect(loadTask(id, home)?.adapter).toBe(adapter);
    }
    const detailed = listTasksDetailed(10, home);
    expect(detailed.corrupt).toHaveLength(0);
    expect(detailed.tasks.map((t) => t.adapter).sort()).toEqual(["cursor", "opencode"]);
  });

  it("reads the last N lines of a log file", () => {
    const home = makeTempDir();
    const logPath = path.join(home, "output.log");
    fs.writeFileSync(logPath, "line1\nline2\nline3\nline4\n", "utf8");
    expect(readLogTail(logPath, 2)).toBe("line3\nline4");
    expect(readLogTail(path.join(home, "none.log"), 5)).toBe("");
  });

  it("reads a short tail from the end without loading the log history", () => {
    const logPath = path.join(makeTempDir(), "output.log");
    fs.writeFileSync(logPath, "history\n".repeat(500_000) + "one\r\n\r\n三个");
    const whole = vi.spyOn(fs, "readFileSync");
    const reads = vi.spyOn(fs, "readSync");
    try {
      expect(readLogTail(logPath, 3)).toBe("one\n\n三个");
      expect(whole).not.toHaveBeenCalled();
      const bytes = reads.mock.results.reduce((sum, read) => sum + read.value, 0);
      expect(bytes).toBeGreaterThan(0);
      expect(bytes).toBeLessThanOrEqual(64 * 1024);
    } finally {
      whole.mockRestore();
      reads.mockRestore();
    }
  });

  it("reassembles UTF-8 across chunks and counts only one trailing line terminator", () => {
    const logPath = path.join(makeTempDir(), "output.log");
    const longLine = "你".repeat(30_000);
    fs.writeFileSync(logPath, `omit\n${longLine}\r\n\r\n`);
    expect(readLogTail(logPath, 2)).toBe(`${longLine}\n`);
    expect(readLogTail(logPath, 1)).toBe("");
    expect(readLogTail(logPath, 0)).toBe("");
  });

  it("caps reverse reads even for a single huge line and keeps its UTF-8 suffix intact", () => {
    const logPath = path.join(makeTempDir(), "output.log");
    fs.writeFileSync(logPath, "你".repeat(1_000_000) + "end");
    const reads = vi.spyOn(fs, "readSync");
    try {
      const result = readLogTail(logPath, 1);
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(512 * 1024);
      expect(result.endsWith("你end")).toBe(true);
      expect(result.includes("\uFFFD")).toBe(false);
      expect(reads.mock.results.reduce((sum, read) => sum + read.value, 0)).toBeLessThanOrEqual(512 * 1024);
    } finally {
      reads.mockRestore();
    }
  });

  it("skips symlinks and returns an empty tail when the log shrinks while reading", () => {
    const home = makeTempDir();
    const logPath = path.join(home, "output.log");
    const link = path.join(home, "link.log");
    fs.writeFileSync(logPath, "private");
    fs.symlinkSync(logPath, link);
    expect(readLogTail(link, 1)).toBe("");
    const read = vi.spyOn(fs, "readSync").mockReturnValueOnce(0);
    try {
      expect(readLogTail(logPath, 1)).toBe("");
    } finally {
      read.mockRestore();
    }
  });

  it("throws CorruptTaskMetadataError on invalid JSON or missing required fields and skips corrupt tasks when listing", () => {
    const home = makeTempDir();

    const validId = "tsk_valid";
    const validPaths = createTaskDir(validId, home);
    saveTask(
      {
        taskId: validId,
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: "/tmp/repo",
        status: "completed",
        createdAt: "2026-12-07T01:00:00.000Z",
        updatedAt: "2026-12-07T01:00:10.000Z",
        logPath: validPaths.logPath,
        outputPath: validPaths.outputPath,
      },
      home
    );

    const badJsonId = "tsk_bad_json";
    const badJsonPaths = createTaskDir(badJsonId, home);
    fs.writeFileSync(badJsonPaths.metaPath, "{ truncated", "utf8");

    const missingFieldId = "tsk_missing_status";
    const missingFieldPaths = createTaskDir(missingFieldId, home);
    fs.writeFileSync(
      missingFieldPaths.metaPath,
      JSON.stringify({
        taskId: missingFieldId,
        kind: "run",
        executor: "codex",
        adapter: "codex",
        cwd: "/tmp/repo",
        createdAt: "2026-12-07T01:00:00.000Z",
        updatedAt: "2026-12-07T01:00:10.000Z",
        logPath: missingFieldPaths.logPath,
        outputPath: missingFieldPaths.outputPath,
      }),
      "utf8"
    );

    expect(() => loadTask(badJsonId, home)).toThrow(CorruptTaskMetadataError);
    expect(() => loadTask(missingFieldId, home)).toThrow(
      CorruptTaskMetadataError
    );

    const listed = listTasks(10, home);
    expect(listed.map((t) => t.taskId)).toEqual([validId]);

    const detailed = listTasksDetailed(10, home);
    expect(detailed.tasks.map((t) => t.taskId)).toEqual([validId]);
    expect(detailed.corrupt.map((c) => c.taskId).sort()).toEqual([
      badJsonId,
      missingFieldId,
    ]);
  });
});
