import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskDir } from "../src/store.js";
import { LegionOverviewTab } from "../ui/src/components/LegionOverviewTab.js";
import {
  assertNoMainChannelMention,
  parseBoardMessage,
  resolveMentionRecipients,
  validateChannelName,
  validateMemberName,
} from "../src/legion/mentions.js";
import { detectLegionStall } from "../src/legion/monitor.js";
import type {
  LegionBoardMessage,
  LegionChannelRecord,
  LegionMember,
} from "../src/legion/types.js";

function makeMember(overrides: Partial<LegionMember> & { name: string }): LegionMember {
  const now = new Date("2026-01-01T00:00:00.000Z").toISOString();
  return {
    role: "worker",
    status: "waiting",
    cwd: "/tmp/repo",
    workspaceMode: "inherit",
    taskIds: [],
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    ...overrides,
  };
}

function makeMsg(
  overrides: Partial<LegionBoardMessage> & { seq: number; author: string; text: string }
): LegionBoardMessage {
  return {
    legionId: "lgn_test",
    channel: "main",
    mentions: [],
    channelMentions: [],
    citations: [],
    tags: [],
    screenshots: [],
    timestamp: new Date("2026-01-01T00:00:00.000Z").toISOString(),
    ...overrides,
  };
}

describe("legion mentions & message parser", () => {
  it("validates member and channel names and rejects reserved names", () => {
    expect(validateMemberName("worker-1")).toBe("worker-1");
    expect(() => validateMemberName("All")).toThrow();
    expect(() => validateMemberName("all")).toThrow(/Reserved/);
    expect(() => validateMemberName("../evil")).toThrow();
    expect(validateChannelName("UI-Audit")).toBe("ui-audit");
    expect(() => validateChannelName("bad channel")).toThrow();
  });

  it("extracts @mentions, @#channels, #seq citations, tags, and Screenshot refs", () => {
    const parsed = parseBoardMessage(
      [
        "@alpha @#backend please verify #3 and #12 [done] [checkpoint]",
        "Screenshot: /tmp/demo.png | After layout fix",
        "Also ping @shard-1 and note email@example.com is ignored.",
      ].join("\n")
    );
    expect(parsed.mentions).toEqual(["alpha", "shard-1"]);
    expect(parsed.channelMentions).toEqual(["backend"]);
    expect(parsed.citations).toEqual([3, 12]);
    expect(parsed.tags).toEqual(["done", "checkpoint"]);
    expect(parsed.screenshots).toEqual([
      { path: "/tmp/demo.png", caption: "After layout fix" },
    ]);

    expect(() => assertNoMainChannelMention(["main"])).toThrow(/@#main/);
    expect(() => assertNoMainChannelMention(["backend"])).not.toThrow();
  });

  it.each([
    ["inline code", "Do not wake `@all` or `@worker-a @#ops`."],
    ["multi-backtick spans", "Example: ``@all `@worker-a` @#ops`` and ```@worker-b```."],
    ["multiline spans", "Use `@all\n@worker-a @#ops` as an example."],
    ["backtick fences", "```text\n@worker-b @#ops\n@all\n```"],
    ["tilde fences", "  ~~~sh\r\n@all @worker-a @#ops\r\n  ~~~"],
    ["unclosed fences", "```\n@all @worker-a @#ops"],
  ])("ignores mentions in %s", (_, text) => {
    expect(parseBoardMessage(text)).toMatchObject({ mentions: [], channelMentions: [] });
  });

  it("resolves only prose recipients across code examples and matching fences", () => {
    const parsed = parseBoardMessage([
      "@Alpha please check `@all` and ``use `@#main` for @beta``.",
      "````js",
      "```",
      "~~~",
      "```` not a closing fence",
      "@all @beta @#ops",
      "`````  ",
      "@#QA @alpha and email@example.com",
    ].join("\n"));
    expect(parsed.mentions).toEqual(["alpha"]);
    expect(parsed.channelMentions).toEqual(["qa"]);
    const members = ["alpha", "beta", "reviewer"].map((name) => makeMember({ name }));
    const channels = [{ name: "qa", createdAt: members[0]!.createdAt, members: ["reviewer"] }];
    expect(resolveMentionRecipients(parsed, members, channels, "coordinator")).toEqual(["alpha", "reviewer"]);
  });

  it.each([
    "> ~~~sh\n> @all @#ops\n> ~~~",
    "> ```\n> @all @#ops\n> ````",
    "- ~~~\n  @all @#ops\n  ~~~",
    "1. ```md\n   @all @#ops\n   ```",
    "> ~~~\n> @all @#ops",
    "- ```\n  @all @#ops",
  ])("keeps mentions live after a quoted or listed fence in %j", (example) => {
    expect(parseBoardMessage(example + "\n@alpha")).toMatchObject({
      mentions: ["alpha"], channelMentions: [],
    });
  });

  it("keeps prose after unmatched or escaped backticks and still recognizes later spans", () => {
    expect(parseBoardMessage("Stray ` @alpha ``@all`` @beta").mentions).toEqual(["alpha", "beta"]);
    expect(parseBoardMessage("Escaped \\` @alpha `@all` @beta").mentions).toEqual(["alpha", "beta"]);
    expect(parseBoardMessage("`@alpha\n\n@beta`").mentions).toEqual(["alpha", "beta"]);
  });

  it("leaves citations, tags, and screenshots independent of mention filtering", () => {
    const parsed = parseBoardMessage("```\n@all #42 [done]\nScreenshot: /tmp/demo.png\n```");
    expect(parsed).toEqual({
      mentions: [], channelMentions: [], citations: [42], tags: ["done"],
      screenshots: [{ path: "/tmp/demo.png" }],
    });
  });

  it("expands @all, numbered shard groups, and @#channel while skipping author & killed", () => {
    const members: LegionMember[] = [
      makeMember({ name: "coordinator", role: "coordinator" }),
      makeMember({ name: "coder-1" }),
      makeMember({ name: "coder-2" }),
      makeMember({ name: "dead", status: "killed" }),
      makeMember({ name: "reviewer" }),
    ];
    const channels: LegionChannelRecord[] = [
      {
        name: "main",
        createdAt: "2026-01-01T00:00:00.000Z",
        members: members.map((m) => m.name),
      },
      {
        name: "qa",
        createdAt: "2026-01-01T00:00:00.000Z",
        members: ["reviewer", "dead"],
      },
    ];

    expect(
      resolveMentionRecipients(parseBoardMessage("@coder @#qa"), members, channels, "coordinator")
    ).toEqual(["coder-1", "coder-2", "reviewer"]);

    expect(
      resolveMentionRecipients(parseBoardMessage("@all"), members, channels, "reviewer")
    ).toEqual(["coordinator", "coder-1", "coder-2"]);
  });
});

describe("detectLegionStall (4 deterministic classes)", () => {
  const baseMs = Date.parse("2026-01-01T00:00:00.000Z");

  it("reports unanswered prose mentions without alerting workers named in code", () => {
    const findings = detectLegionStall({
      members: [makeMember({ name: "alpha" }), makeMember({ name: "beta" })],
      messages: [makeMsg({ seq: 45, author: "coordinator", text: "@alpha review `@all`\n~~~\n@beta\n~~~" })],
      nowMs: baseMs + 5 * 60_000,
    });
    expect(findings).toMatchObject([{ kind: "unanswered_mention", member: "alpha", seq: 45 }]);
  });

  it("detects silent_working, unanswered_mention, no_coordinator_activity, and stuck_wait", () => {
    // Case 1: silent_working + unanswered_mention + no_coordinator_activity
    const members1: LegionMember[] = [
      makeMember({ name: "coordinator", role: "coordinator", lastSeenAt: new Date(baseMs).toISOString() }),
      makeMember({
        name: "worker-a",
        status: "working",
        currentTaskId: "tsk_1",
        updatedAt: new Date(baseMs).toISOString(),
        lastSeenAt: new Date(baseMs).toISOString(),
      }),
      makeMember({
        name: "worker-b",
        status: "waiting",
        updatedAt: new Date(baseMs).toISOString(),
        lastSeenAt: new Date(baseMs).toISOString(),
      }),
    ];
    const msgs1: LegionBoardMessage[] = [
      makeMsg({
        seq: 1,
        author: "coordinator",
        text: "@worker-b check logs",
        timestamp: new Date(baseMs).toISOString(),
      }),
      makeMsg({
        seq: 2,
        author: "worker-a",
        text: "[done] finished slice",
        tags: ["done"],
        timestamp: new Date(baseMs + 60_000).toISOString(),
      }),
    ];

    const findings1 = detectLegionStall({
      members: members1,
      messages: msgs1,
      nowMs: baseMs + 11 * 60_000,
    });
    const kinds1 = findings1.map((f) => f.kind);
    expect(kinds1).toContain("silent_working");
    expect(kinds1).toContain("unanswered_mention");
    expect(kinds1).toContain("no_coordinator_activity");

    // Case 2: stuck_wait when no one is working past 15m
    const members2: LegionMember[] = [
      makeMember({ name: "coordinator", role: "coordinator" }),
      makeMember({
        name: "worker-idle",
        status: "waiting",
        updatedAt: new Date(baseMs).toISOString(),
        lastSeenAt: new Date(baseMs).toISOString(),
      }),
    ];
    const findings2 = detectLegionStall({
      members: members2,
      messages: [],
      nowMs: baseMs + 16 * 60_000,
    });
    expect(findings2.map((f) => f.kind)).toEqual(["stuck_wait"]);
  });
});

describe("working silence across the board and current execution", () => {
  const minute = 60_000;
  const nowMs = Date.parse("2026-01-01T01:00:00Z");
  const worker = makeMember({ name: "builder", status: "working", currentTaskId: "tsk_build" });
  let root: string;
  let home: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-activity-"));
    home = path.join(root, "home");
    fs.mkdirSync(home);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function check(member = worker, messages: LegionBoardMessage[] = []) {
    return detectLegionStall({ members: [member], messages, nowMs, marshaiHome: home });
  }

  function writeLog(file: string, ageMs: number) {
    fs.writeFileSync(file, "private execution output\n", { flag: "a" });
    const time = new Date(nowMs - ageMs);
    fs.utimesSync(file, time, time);
  }

  it("suppresses alerts during continued writes and alerts exactly ten minutes after the last output", () => {
    const { logPath, metaPath } = createTaskDir(worker.currentTaskId!, home);
    const posts = [makeMsg({ seq: 1, author: worker.name, text: "Starting" })];
    fs.writeFileSync(metaPath, "{invalid");
    writeLog(logPath, 44_000);
    expect(check(worker, posts)).toEqual([]);
    writeLog(logPath, 3_000);
    expect(check(worker, posts)).toEqual([]);
    const later = detectLegionStall({
      members: [worker], messages: posts, nowMs: nowMs + 10 * minute - 3_000, marshaiHome: home,
    });
    expect(later).toMatchObject([{ kind: "silent_working", ageMs: 10 * minute }]);
    expect(later[0]!.message).toContain("10m");
    expect(JSON.stringify(later)).not.toContain("private execution output");
  });

  it("uses the newest task or worker update, while a live PID alone cannot hide a hang", () => {
    const { logPath, metaPath } = createTaskDir(worker.currentTaskId!, home);
    writeLog(logPath, 15 * minute);
    const meta = {
      taskId: worker.currentTaskId, status: "running", pid: process.pid,
      updatedAt: new Date(nowMs - 30_000).toISOString(),
    };
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    expect(check()).toEqual([]);
    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, updatedAt: worker.updatedAt }));
    expect(check()).toMatchObject([{ kind: "silent_working", ageMs: 15 * minute }]);
    expect(check()[0]!.recommendedAction).toMatch(/process|PID/i);
    const recent = makeMsg({ seq: 2, author: worker.name, text: "Testing", timestamp: meta.updatedAt });
    expect(check(worker, [recent])).toEqual([]);
    expect(check(worker, [{ ...recent, author: "someone-else" }])).toHaveLength(1);
    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, taskId: "tsk_other" }));
    expect(check()).toHaveLength(1);
    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, rawLastMessage: "x".repeat(1024 * 1024) }));
    expect(check()).toHaveLength(1);
  });

  it("reports a stopped process after true silence even with no board posts", () => {
    const { logPath, metaPath } = createTaskDir(worker.currentTaskId!, home);
    writeLog(logPath, 12 * minute);
    fs.writeFileSync(metaPath, JSON.stringify({
      taskId: worker.currentTaskId, updatedAt: worker.updatedAt, status: "running", pid: 42,
    }));
    const probe = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(new Error("exited"), { code: "ESRCH" });
    });
    try {
      const findings = check();
      expect(findings).toMatchObject([{ kind: "silent_working", ageMs: 12 * minute }]);
      expect(findings[0]!.recommendedAction).toContain("process is gone");
      expect(probe).toHaveBeenCalledWith(42, 0);
    } finally {
      probe.mockRestore();
    }
  });

  it("honors individual thresholds before global defaults and ignores the previous task", () => {
    const { logPath } = createTaskDir(worker.currentTaskId!, home);
    writeLog(logPath, 3 * minute);
    expect(check({ ...worker, silentThresholdMs: 2 * minute })).toMatchObject([{ ageMs: 3 * minute }]);
    expect(check()).toEqual([]);
    writeLog(logPath, 20 * minute);
    expect(check()).toHaveLength(1);
    expect(detectLegionStall({
      members: [{ ...worker, silentThresholdMs: 30 * minute }], messages: [], nowMs, marshaiHome: home,
      thresholds: { workingSilentThresholdMs: minute },
    })).toEqual([]);
    writeLog(logPath, 0);
    expect(check({ ...worker, currentTaskId: "tsk_next", lastTaskId: worker.currentTaskId })).toHaveLength(1);
  });

  it.each(["traversal", "home", "tasks", "directory", "log", "metadata", "stored path"])(
    "ignores fresh activity outside the task via %s",
    (escape) => {
      const other = path.join(root, "outside");
      const external = createTaskDir(worker.currentTaskId!, other);
      writeLog(external.logPath, 0);
      const metadata = JSON.stringify({
        taskId: worker.currentTaskId, status: "running", updatedAt: new Date(nowMs).toISOString(),
      });
      fs.writeFileSync(external.metaPath, metadata);
      if (escape === "home") {
        fs.rmdirSync(home);
        fs.symlinkSync(other, home);
        home += path.sep;
      } else if (escape === "tasks") {
        fs.symlinkSync(path.join(other, "tasks"), path.join(home, "tasks"));
      } else if (escape === "directory") {
        fs.mkdirSync(path.join(home, "tasks"));
        fs.symlinkSync(external.taskDir, path.join(home, "tasks", worker.currentTaskId!));
      } else {
        const paths = createTaskDir(worker.currentTaskId!, home);
        if (escape === "log") fs.symlinkSync(external.logPath, paths.logPath);
        if (escape === "metadata") fs.symlinkSync(external.metaPath, paths.metaPath);
        if (escape === "stored path") {
          fs.writeFileSync(paths.metaPath, JSON.stringify({
            taskId: worker.currentTaskId, status: "running", updatedAt: worker.updatedAt, logPath: external.logPath,
          }));
        }
      }
      const currentTaskId = escape === "traversal" ? "../../outside/tasks/tsk_build" : worker.currentTaskId;
      expect(check({ ...worker, currentTaskId })).toMatchObject([{ kind: "silent_working", ageMs: 60 * minute }]);
    }
  );
});

it("renders four plain-language stall explanations, next actions, and the expected phase in the overview", () => {
  const nowMs = Date.parse("2026-01-01T01:00:00Z");
  const builder = makeMember({ name: "builder", status: "working", statusNote: "Soak test" });
  const members = [
    makeMember({ name: "coordinator", role: "coordinator" }), builder, makeMember({ name: "reviewer" }),
  ];
  const messages = [
    makeMsg({ seq: 1, author: "coordinator", text: "@reviewer please check" }),
    makeMsg({ seq: 2, author: "builder", text: "[checkpoint] ready", tags: ["checkpoint"] }),
  ];
  const stalls = detectLegionStall({ members, messages, nowMs });
  stalls.push(...detectLegionStall({ members: [members[2]!], messages: [], nowMs }));
  builder.currentTaskId = "tsk_build";
  const html = renderToStaticMarkup(createElement(LegionOverviewTab, {
    nowMs, liveByTaskId: {}, onJumpToBoard: vi.fn(), onJumpToMember: vi.fn(), onJumpToTask: vi.fn(), onToast: vi.fn(),
    overview: {
      legion: {
        legionId: "lgn_test", title: "Build", status: "active", cwd: builder.cwd, maxAutoWakeHops: 4,
        createdAt: builder.createdAt, updatedAt: builder.updatedAt, channels: [],
      },
      plan: null, view: null, members, stalls, latestMessages: messages, recentScreenshots: [], progressPct: 0,
      counts: { total: 2, working: 1, waiting: 1, stopped: 0, killed: 0, messages: 2, doneCount: 0 },
    },
  }));
  expect(html).toContain("No recent worker activity");
  expect(html).toContain("Mention awaiting a reply");
  expect(html).toContain("Coordinator follow-up needed");
  expect(html).toContain("Team waiting for assignments");
  expect(html).toContain("Expected phase · Soak test");
  expect(html).toContain("Open log");
  expect(html).toContain("Open board");
  for (const stall of stalls) {
    expect(html).not.toContain(stall.kind);
    expect(html).toContain(stall.recommendedAction);
  }
});
