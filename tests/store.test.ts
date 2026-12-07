import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTaskDir,
  createTaskId,
  listTasks,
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

  it("reads the last N lines of a log file", () => {
    const home = makeTempDir();
    const logPath = path.join(home, "output.log");
    fs.writeFileSync(logPath, "line1\nline2\nline3\nline4\n", "utf8");
    expect(readLogTail(logPath, 2)).toBe("line3\nline4");
    expect(readLogTail(path.join(home, "none.log"), 5)).toBe("");
  });
});
