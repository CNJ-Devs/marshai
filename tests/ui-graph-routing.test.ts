import { describe, expect, it } from "vitest";
import {
  aggregateHandoffs,
  buildHandoffTrail,
  computePortRoutedEdge,
  resolveMessageTargets,
} from "../ui/src/graph-routing.js";
import type { SwarmBoardMessage } from "../ui/src/types.js";

function makeMsg(
  seq: number,
  author: string,
  mentions: string[],
  text: string
): SwarmBoardMessage {
  return {
    seq,
    swarmId: "swm_test",
    author,
    channel: "general",
    text,
    mentions,
    channelMentions: [],
    citations: [],
    tags: [],
    screenshots: [],
    timestamp: `2026-12-27T00:00:0${seq}Z`,
  };
}

describe("UI graph port routing and handoff aggregation", () => {
  it("anchors hub-to-worker routes strictly from bottom port to top port (never over text centers)", () => {
    const hub = { left: 200, top: 10, width: 220, height: 54 };
    const worker = { left: 80, top: 140, width: 74, height: 60 };
    const geom = computePortRoutedEdge(hub, worker, { fromIsHub: true });

    expect(geom.fromSide).toBe("bottom");
    expect(geom.toSide).toBe("top");
    expect(geom.y1).toBe(hub.top + hub.height); // Bottom edge of hub
    expect(geom.y2).toBe(worker.top); // Top edge of worker
    expect(geom.d.startsWith("M ")).toBe(true);
    expect(geom.d).toContain(" C ");
  });

  it("anchors same-row sibling workers side-to-side and arches long cross-column jumps underneath", () => {
    const leftNode = { left: 40, top: 150, width: 74, height: 60 };
    const adjacentNode = { left: 170, top: 152, width: 74, height: 60 };
    const adjGeom = computePortRoutedEdge(leftNode, adjacentNode, { containerWidth: 760 });
    expect(adjGeom.fromSide).toBe("right");
    expect(adjGeom.toSide).toBe("left");
    expect(adjGeom.x1).toBe(leftNode.left + leftNode.width);
    expect(adjGeom.x2).toBe(adjacentNode.left);

    const farNode = { left: 480, top: 152, width: 74, height: 60 };
    const farGeom = computePortRoutedEdge(leftNode, farNode, { containerWidth: 760 });
    expect(farGeom.fromSide).toBe("bottom");
    expect(farGeom.toSide).toBe("bottom");
    expect(farGeom.midY).toBeGreaterThan(leftNode.top + leftNode.height);

    // Deep drop in narrow 360px side-pane skirts cleanly via right gutter
    const hub = { left: 50, top: 10, width: 240, height: 54 };
    const lowerWorker = { left: 40, top: 260, width: 74, height: 60 };
    const narrowGeom = computePortRoutedEdge(hub, lowerWorker, {
      fromIsHub: true,
      containerWidth: 340,
      laneOffset: 200, // extreme offset must be clamped inside box bounds
    });
    expect(narrowGeom.fromSide).toBe("right");
    expect(narrowGeom.toSide).toBe("right");
    expect(narrowGeom.y1).toBeLessThanOrEqual(hub.top + hub.height);
    expect(narrowGeom.y1).toBeGreaterThanOrEqual(hub.top);
  });

  it("aggregates handoffs and builds spotlight trails with incoming/outgoing directions", () => {
    const known = new Set(["coordinator", "coder-1", "coder-2", "reviewer"]);
    const messages: SwarmBoardMessage[] = [
      makeMsg(1, "coordinator", ["coder-1"], "@coder-1 Implement API routes"),
      makeMsg(2, "coder-1", ["reviewer"], "@reviewer Ready for diff review"),
      makeMsg(3, "reviewer", ["coder-1"], "@coder-1 Fix edge case in parser"),
      makeMsg(4, "coordinator", ["coder-1"], "@coder-1 Re-run verification"),
    ];

    expect(resolveMessageTargets(messages[0]!, known, true)).toEqual([
      { target: "coder-1", viaAll: false },
    ]);

    const agg = aggregateHandoffs(messages, known, true);
    const coordToCoder = agg.find((h) => h.from === "coordinator" && h.to === "coder-1");
    expect(coordToCoder).toMatchObject({ count: 2, latestSeq: 4 });

    const trail = buildHandoffTrail(messages, known, "coder-1", true, 5);
    expect(trail.map((t) => [t.seq, t.direction])).toEqual([
      [4, "in"],
      [3, "in"],
      [2, "out"],
      [1, "in"],
    ]);
  });
});
