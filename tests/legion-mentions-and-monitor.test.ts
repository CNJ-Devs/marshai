import { describe, expect, it } from "vitest";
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
