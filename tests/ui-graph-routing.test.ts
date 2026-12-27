import { describe, expect, it } from "vitest";
import {
  aggregateHandoffs,
  buildHandoffTrail,
  computeMentionEdgePath,
  computePortRoutedEdge,
  resolveMessageTargets,
} from "../ui/src/graph-routing.js";
import type { LegionBoardMessage } from "../ui/src/types.js";

function makeMsg(
  seq: number,
  author: string,
  mentions: string[],
  text: string
): LegionBoardMessage {
  return {
    seq,
    legionId: "lgn_test",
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
  it("anchors hub-to-worker routes through the empty upper corridor with rounded elbows", () => {
    const hub = { left: 200, top: 10, width: 220, height: 54 };
    const worker = { left: 80, top: 140, width: 74, height: 60 };
    const geom = computePortRoutedEdge(hub, worker, {
      fromIsHub: true,
      upperCorridorY: 82,
    });

    expect(geom.fromSide).toBe("bottom");
    expect(geom.toSide).toBe("top");
    expect(geom.y1).toBe(hub.top + hub.height);
    expect(geom.y2).toBe(worker.top);
    expect(geom.midY).toBe(82); // Horizontal run & badge sit strictly in empty upper corridor
    expect(geom.d.startsWith("M ")).toBe(true);
    expect(geom.d).toContain(" Q ");
  });

  it("uses straight lines for adjacent siblings and reserved bottom bus for cross-column jumps", () => {
    const leftNode = { left: 40, top: 150, width: 74, height: 60 };
    const adjacentNode = { left: 170, top: 152, width: 74, height: 60 };
    const adjGeom = computePortRoutedEdge(leftNode, adjacentNode, { containerWidth: 760 });
    expect(adjGeom.fromSide).toBe("right");
    expect(adjGeom.toSide).toBe("left");
    expect(adjGeom.d).toContain(" L ");
    expect(adjGeom.d).not.toContain(" C ");

    const farNode = { left: 480, top: 152, width: 74, height: 60 };
    const farGeom = computePortRoutedEdge(leftNode, farNode, {
      containerWidth: 760,
      lowerBusY: 240,
    });
    expect(farGeom.fromSide).toBe("bottom");
    expect(farGeom.toSide).toBe("bottom");
    expect(farGeom.usesBottomBus).toBe(true);
    expect(farGeom.midY).toBe(240);

    // Deep drop in narrow 360px side-pane picks nearer outer gutter (left worker -> left gutter, right worker -> right gutter)
    const hub = { left: 50, top: 10, width: 240, height: 54 };
    const lowerLeftWorker = { left: 40, top: 260, width: 74, height: 60 };
    const narrowLeftGeom = computePortRoutedEdge(hub, lowerLeftWorker, {
      fromIsHub: true,
      containerWidth: 340,
      laneOffset: 200, // extreme offset must be clamped inside box bounds
    });
    expect(narrowLeftGeom.fromSide).toBe("left");
    expect(narrowLeftGeom.toSide).toBe("left");
    expect(narrowLeftGeom.y1).toBeLessThanOrEqual(hub.top + hub.height);
    expect(narrowLeftGeom.y1).toBeGreaterThanOrEqual(hub.top);

    const lowerRightWorker = { left: 220, top: 260, width: 74, height: 60 };
    const narrowRightGeom = computePortRoutedEdge(hub, lowerRightWorker, {
      fromIsHub: true,
      containerWidth: 340,
    });
    expect(narrowRightGeom.fromSide).toBe("right");
    expect(narrowRightGeom.toSide).toBe("right");
  });

  it("draws straight lines in Mentions graph for unobstructed unidirectional edges and curves only for bidirectional or obstructed links", () => {
    const coord = { name: "coordinator", x: 260, y: 150, r: 24 };
    const arch = { name: "architect", x: 260, y: 46, r: 18 };
    const reviewer = { name: "reviewer", x: 84, y: 118, r: 18 };
    const coder = { name: "coder-1", x: 436, y: 118, r: 18 };
    const allNodes = [coord, arch, reviewer, coder];

    // Single direct link coordinator -> architect MUST be straight!
    const direct = computeMentionEdgePath(coord, arch, {
      hasReverse: false,
      obstacles: allNodes,
    });
    expect(direct.isStraight).toBe(true);
    expect(direct.d).toContain(" L ");
    expect(direct.d).not.toContain(" Q ");

    // Bidirectional pair with clear line-of-sight curves gently on opposite sides
    const biA = computeMentionEdgePath(coord, coder, {
      hasReverse: true,
      obstacles: allNodes,
    });
    const biB = computeMentionEdgePath(coder, coord, {
      hasReverse: true,
      obstacles: allNodes,
    });
    expect(biA.isStraight).toBe(false);
    expect(biB.isStraight).toBe(false);
    expect(biA.midY).not.toBeCloseTo(biB.midY, 1);

    // Obstructed cross-ring link reviewer -> coder-1 curves away from center coordinator
    const across = computeMentionEdgePath(reviewer, coder, {
      hasReverse: false,
      obstacles: allNodes,
    });
    expect(across.isStraight).toBe(false);
    expect(across.midY).toBeLessThan(reviewer.y);
  });

  it("aggregates handoffs and builds spotlight trails with incoming/outgoing directions", () => {
    const known = new Set(["coordinator", "coder-1", "coder-2", "reviewer"]);
    const messages: LegionBoardMessage[] = [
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
