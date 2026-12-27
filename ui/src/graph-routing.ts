import type { LegionBoardMessage } from "./types";

export interface NodeBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type PortSide = "top" | "bottom" | "left" | "right";

export interface RoutedEdgeGeometry {
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  midX: number;
  midY: number;
  fromSide: PortSide;
  toSide: PortSide;
  usesBottomBus: boolean;
}

export interface MentionNodePoint {
  name: string;
  x: number;
  y: number;
  r: number;
}

export interface MentionEdgeGeometry {
  d: string;
  isStraight: boolean;
  midX: number;
  midY: number;
}

export interface HandoffSummary {
  from: string;
  to: string;
  count: number;
  latestSeq: number;
  latestText: string;
  viaAll: boolean;
}

export interface HandoffEventItem {
  seq: number;
  from: string;
  to: string;
  text: string;
  channel: string;
  direction: "out" | "in" | "active";
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function getPortPoint(box: NodeBox, side: PortSide, offset = 0): { x: number; y: number } {
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  const maxX = Math.max(0, box.width * 0.3);
  const maxY = Math.max(0, box.height * 0.3);
  switch (side) {
    case "top":
      return { x: cx + clamp(offset, -maxX, maxX), y: box.top };
    case "bottom":
      return { x: cx + clamp(offset, -maxX, maxX), y: box.top + box.height };
    case "left":
      return { x: box.left, y: cy + clamp(offset, -maxY, maxY) };
    case "right":
      return { x: box.left + box.width, y: cy + clamp(offset, -maxY, maxY) };
  }
}

/** Builds a crisp SVG path from waypoints with smooth rounded quadratic corners. */
function buildRoundedPolyline(
  points: ReadonlyArray<{ x: number; y: number }>,
  cornerRadius = 10
): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  if (points.length === 2) {
    return `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)} L ${points[1]!.x.toFixed(1)} ${points[1]!.y.toFixed(1)}`;
  }

  const segs: string[] = [`M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < 0.5 || len2 < 0.5) continue;
    const r = Math.min(cornerRadius, len1 * 0.45, len2 * 0.45);
    const sx = curr.x + (v1x / len1) * r;
    const sy = curr.y + (v1y / len1) * r;
    const ex = curr.x + (v2x / len2) * r;
    const ey = curr.y + (v2y / len2) * r;
    segs.push(
      `L ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`
    );
  }
  const last = points[points.length - 1]!;
  segs.push(`L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`);
  return segs.join(" ");
}

/**
 * Computes a clean outer-port corridor-routed edge between two DOM bounding boxes:
 * - Same-row adjacent workers use a crisp straight horizontal line.
 * - Hub <-> Worker edges bend cleanly inside the empty upper corridor above cluster cards.
 * - Cross-column worker jumps route through the reserved empty bottom bus below cluster cards.
 * - Narrow stacked side-pane deep drops skirt along the outer right margin gutter.
 */
export function computePortRoutedEdge(
  fromBox: NodeBox,
  toBox: NodeBox,
  opts?: {
    fromIsHub?: boolean;
    toIsHub?: boolean;
    laneOffset?: number;
    containerWidth?: number;
    upperCorridorY?: number;
    lowerBusY?: number;
  }
): RoutedEdgeGeometry {
  const lane = opts?.laneOffset ?? 0;
  const fCx = fromBox.left + fromBox.width / 2;
  const fCy = fromBox.top + fromBox.height / 2;
  const tCx = toBox.left + toBox.width / 2;
  const tCy = toBox.top + toBox.height / 2;
  const dx = tCx - fCx;
  const dy = tCy - fCy;
  const containerW = opts?.containerWidth ?? 0;
  const isNarrowStack = containerW > 0 && containerW < 460;

  const isLongHorizontalJump =
    !opts?.fromIsHub &&
    !opts?.toIsHub &&
    Math.abs(dy) < 70 &&
    Math.abs(dx) > 220;

  const isDeepNarrowDrop =
    isNarrowStack &&
    Boolean(opts?.fromIsHub || opts?.toIsHub) &&
    Math.abs(dy) > 165;

  let fromSide: PortSide;
  let toSide: PortSide;

  if (isLongHorizontalJump) {
    fromSide = "bottom";
    toSide = "bottom";
  } else if (isDeepNarrowDrop) {
    const workerCx = opts?.fromIsHub ? tCx : fCx;
    const nearSide: PortSide = workerCx < containerW / 2 ? "left" : "right";
    fromSide = nearSide;
    toSide = nearSide;
  } else if (opts?.fromIsHub) {
    fromSide = "bottom";
    toSide = "top";
  } else if (opts?.toIsHub) {
    fromSide = "top";
    toSide = "bottom";
  } else if (Math.abs(dy) >= Math.max(36, Math.abs(dx) * 0.45)) {
    fromSide = dy >= 0 ? "bottom" : "top";
    toSide = dy >= 0 ? "top" : "bottom";
  } else {
    fromSide = dx >= 0 ? "right" : "left";
    toSide = dx >= 0 ? "left" : "right";
  }

  const p1 = getPortPoint(fromBox, fromSide, lane);
  const p2 = getPortPoint(toBox, toSide, lane);

  // 1. Cross-column worker jump -> clean rounded elbow strictly inside reserved lower bus!
  if (fromSide === "bottom" && toSide === "bottom") {
    const busY =
      opts?.lowerBusY !== undefined
        ? opts.lowerBusY + lane * 0.6
        : Math.max(p1.y, p2.y) + 34 + lane * 0.6;
    const pts = [
      p1,
      { x: p1.x, y: busY },
      { x: p2.x, y: busY },
      p2,
    ];
    return {
      d: buildRoundedPolyline(pts, 12),
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
      midX: (p1.x + p2.x) / 2,
      midY: busY,
      fromSide,
      toSide,
      usesBottomBus: true,
    };
  }

  // 2. Narrow stacked side-pane deep drop -> skirt cleanly along nearer outer left/right gutter!
  if (
    (fromSide === "right" && toSide === "right") ||
    (fromSide === "left" && toSide === "left")
  ) {
    const gutterX =
      fromSide === "left"
        ? Math.min(p1.x, p2.x, 8) - 2
        : Math.max(p1.x, p2.x, containerW - 7) - 1;
    const pts = [
      p1,
      { x: gutterX, y: p1.y },
      { x: gutterX, y: p2.y },
      p2,
    ];
    return {
      d: buildRoundedPolyline(pts, 12),
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
      midX: gutterX,
      midY: (p1.y + p2.y) / 2,
      fromSide,
      toSide,
      usesBottomBus: false,
    };
  }

  // 3. Same-row adjacent workers -> crisp straight horizontal line (zero arbitrary bend!)
  if (
    (fromSide === "right" && toSide === "left") ||
    (fromSide === "left" && toSide === "right")
  ) {
    if (Math.abs(p1.y - p2.y) <= 8) {
      const avgY = (p1.y + p2.y) / 2;
      return {
        d: `M ${p1.x.toFixed(1)} ${avgY.toFixed(1)} L ${p2.x.toFixed(1)} ${avgY.toFixed(1)}`,
        x1: p1.x,
        y1: avgY,
        x2: p2.x,
        y2: avgY,
        midX: (p1.x + p2.x) / 2,
        midY: avgY,
        fromSide,
        toSide,
        usesBottomBus: false,
      };
    }
    const midX = (p1.x + p2.x) / 2;
    const pts = [p1, { x: midX, y: p1.y }, { x: midX, y: p2.y }, p2];
    return {
      d: buildRoundedPolyline(pts, 9),
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
      midX,
      midY: (p1.y + p2.y) / 2,
      fromSide,
      toSide,
      usesBottomBus: false,
    };
  }

  // 4. Vertical Hub <-> Worker or upper/lower row -> bend horizontally inside empty upper corridor!
  if (Math.abs(p1.x - p2.x) <= 6) {
    // Directly vertically aligned: draw a clean straight vertical line!
    const avgX = (p1.x + p2.x) / 2;
    return {
      d: `M ${avgX.toFixed(1)} ${p1.y.toFixed(1)} L ${avgX.toFixed(1)} ${p2.y.toFixed(1)}`,
      x1: avgX,
      y1: p1.y,
      x2: avgX,
      y2: p2.y,
      midX: avgX,
      midY: (p1.y + p2.y) / 2,
      fromSide,
      toSide,
      usesBottomBus: false,
    };
  }

  const minY = Math.min(p1.y, p2.y);
  const maxY = Math.max(p1.y, p2.y);
  const defaultCorridorY =
    opts?.fromIsHub || opts?.toIsHub
      ? minY + Math.min(18, (maxY - minY) * 0.28)
      : (p1.y + p2.y) / 2;
  const corridorY =
    opts?.upperCorridorY !== undefined &&
    opts.upperCorridorY > minY + 4 &&
    opts.upperCorridorY < maxY - 4
      ? opts.upperCorridorY
      : defaultCorridorY;

  const pts = [
    p1,
    { x: p1.x, y: corridorY },
    { x: p2.x, y: corridorY },
    p2,
  ];
  return {
    d: buildRoundedPolyline(pts, 10),
    x1: p1.x,
    y1: p1.y,
    x2: p2.x,
    y2: p2.y,
    midX: (p1.x + p2.x) / 2,
    midY: corridorY,
    fromSide,
    toSide,
    usesBottomBus: false,
  };
}

/**
 * Computes a rational Mentions radial graph edge path:
 * - Straight line (`M ... L ...`) whenever the edge is unidirectional and unobstructed.
 * - Gentle symmetric curve ONLY when a reverse edge also exists (`hasReverse`) or when
 *   an intermediate node sits directly on the straight segment.
 */
export function computeMentionEdgePath(
  from: MentionNodePoint,
  to: MentionNodePoint,
  opts: {
    hasReverse: boolean;
    obstacles: readonly MentionNodePoint[];
  }
): MentionEdgeGeometry {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  // Unit perpendicular vector (left of directed segment A -> B)
  const nx = -uy;
  const ny = ux;

  // Check whether any other node blocks the straight line-of-sight between `from` and `to`.
  let blockingObstacle: { node: MentionNodePoint; signedDist: number; absDist: number } | null =
    null;
  for (const ob of opts.obstacles) {
    if (ob.name === from.name || ob.name === to.name) continue;
    const vx = ob.x - from.x;
    const vy = ob.y - from.y;
    const proj = vx * ux + vy * uy;
    if (proj <= from.r + 6 || proj >= len - to.r - 6) continue;
    const signedDist = vx * nx + vy * ny;
    const absDist = Math.abs(signedDist);
    const clearance = ob.r + 16;
    if (absDist < clearance) {
      if (!blockingObstacle || absDist < blockingObstacle.absDist) {
        blockingObstacle = { node: ob, signedDist, absDist };
      }
    }
  }

  // Case 1: Unidirectional + clear line-of-sight -> PURE STRAIGHT LINE!
  if (!opts.hasReverse && !blockingObstacle) {
    const startX = from.x + ux * (from.r + 2);
    const startY = from.y + uy * (from.r + 2);
    const endX = to.x - ux * (to.r + 5);
    const endY = to.y - uy * (to.r + 5);
    return {
      d: `M ${startX.toFixed(1)} ${startY.toFixed(1)} L ${endX.toFixed(1)} ${endY.toFixed(1)}`,
      isStraight: true,
      midX: (startX + endX) / 2,
      midY: (startY + endY) / 2,
    };
  }

  // Compute clean curve bend offset along `(nx, ny)`
  let bend: number;
  if (blockingObstacle) {
    const needed = blockingObstacle.node.r + 28 - blockingObstacle.absDist;
    // Curve AWAY from the blocking obstacle; canonicalize tie-break if dead-center
    const isCanonical = from.name < to.name;
    const awaySign =
      blockingObstacle.absDist < 1e-6
        ? isCanonical
          ? -1
          : 1
        : blockingObstacle.signedDist >= 0
          ? -1
          : 1;
    if (opts.hasReverse) {
      // Keep BOTH directions on the clear side of the obstacle, cleanly separated by 14px!
      bend = awaySign * (Math.max(26, needed) + (isCanonical ? 14 : 0));
    } else {
      bend = awaySign * Math.max(26, needed);
    }
  } else {
    // Unobstructed bidirectional pair: symmetric +14px along each direction's left normal
    bend = 14;
  }

  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;
  const cx = mx + nx * bend;
  const cy = my + ny * bend;

  // Compute accurate boundary start/end tangents toward the control point so arrowheads align crisply
  const sdx = cx - from.x;
  const sdy = cy - from.y;
  const slen = Math.hypot(sdx, sdy) || 1;
  const startX = from.x + (sdx / slen) * (from.r + 2);
  const startY = from.y + (sdy / slen) * (from.r + 2);

  const edx = to.x - cx;
  const edy = to.y - cy;
  const elen = Math.hypot(edx, edy) || 1;
  const endX = to.x - (edx / elen) * (to.r + 5);
  const endY = to.y - (edy / elen) * (to.r + 5);

  const midX = 0.25 * startX + 0.5 * cx + 0.25 * endX;
  const midY = 0.25 * startY + 0.5 * cy + 0.25 * endY;

  return {
    d: `M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`,
    isStraight: false,
    midX,
    midY,
  };
}

function cleanSnippet(text: string): string {
  return (text.split("\n")[0] ?? "")
    .replace(/^(@#?[a-z0-9_-]+[\s,:–—-]*)+/i, "")
    .replace(/^\[(done|checkpoint|stall|quota)\]\s*/i, "")
    .trim();
}

/** Resolves explicit target member names from a message's mentions list. */
export function resolveMessageTargets(
  msg: LegionBoardMessage,
  knownMembers: ReadonlySet<string>,
  expandAll: boolean
): Array<{ target: string; viaAll: boolean }> {
  const out: Array<{ target: string; viaAll: boolean }> = [];
  const seen = new Set<string>();

  for (const mention of msg.mentions) {
    if (mention === "all") {
      if (expandAll) {
        for (const name of knownMembers) {
          if (name !== msg.author && !seen.has(name)) {
            seen.add(name);
            out.push({ target: name, viaAll: true });
          }
        }
      }
      continue;
    }
    if (knownMembers.has(mention) && mention !== msg.author && !seen.has(mention)) {
      seen.add(mention);
      out.push({ target: mention, viaAll: false });
    } else {
      for (const name of knownMembers) {
        if (name !== msg.author && name.startsWith(`${mention}-`) && !seen.has(name)) {
          seen.add(name);
          out.push({ target: name, viaAll: false });
        }
      }
    }
  }
  return out;
}

/** Aggregates directed handoffs across messages for topology + interactive piece spotlighting. */
export function aggregateHandoffs(
  messages: readonly LegionBoardMessage[],
  knownMembers: ReadonlySet<string>,
  expandAll: boolean
): HandoffSummary[] {
  const map = new Map<string, HandoffSummary>();
  for (const msg of messages) {
    if (!knownMembers.has(msg.author)) continue;
    const targets = resolveMessageTargets(msg, knownMembers, expandAll);
    const snippet = cleanSnippet(msg.text) || msg.text.split("\n")[0] || "";
    for (const { target, viaAll } of targets) {
      const key = `${msg.author}->${target}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
        existing.latestSeq = msg.seq;
        existing.latestText = snippet;
        existing.viaAll = existing.viaAll && viaAll;
      } else {
        map.set(key, {
          from: msg.author,
          to: target,
          count: 1,
          latestSeq: msg.seq,
          latestText: snippet,
          viaAll,
        });
      }
    }
  }
  return [...map.values()];
}

/** Builds a concise, human-readable handoff trail for either a spotlighted piece or the active message. */
export function buildHandoffTrail(
  messages: readonly LegionBoardMessage[],
  knownMembers: ReadonlySet<string>,
  focusMember: string | null,
  expandAll: boolean,
  maxItems = 5
): HandoffEventItem[] {
  const items: HandoffEventItem[] = [];
  for (let i = messages.length - 1; i >= 0 && items.length < maxItems; i -= 1) {
    const msg = messages[i]!;
    if (!knownMembers.has(msg.author)) continue;
    const targets = resolveMessageTargets(msg, knownMembers, expandAll);
    const snippet = cleanSnippet(msg.text) || msg.text.split("\n")[0] || "";

    if (focusMember) {
      if (msg.author === focusMember) {
        const direct = targets.filter((t) => !t.viaAll);
        const targetLabel =
          direct.length > 0
            ? direct.map((t) => t.target).join(", ")
            : msg.mentions.includes("all")
              ? "all"
              : "";
        if (targetLabel) {
          items.push({
            seq: msg.seq,
            from: msg.author,
            to: targetLabel,
            text: snippet,
            channel: msg.channel,
            direction: "out",
          });
        }
      } else if (targets.some((t) => t.target === focusMember)) {
        items.push({
          seq: msg.seq,
          from: msg.author,
          to: focusMember,
          text: snippet,
          channel: msg.channel,
          direction: "in",
        });
      }
    } else if (targets.length > 0) {
      const direct = targets.filter((t) => !t.viaAll);
      const targetLabel =
        direct.length > 0
          ? direct.map((t) => t.target).join(", ")
          : "all";
      items.push({
        seq: msg.seq,
        from: msg.author,
        to: targetLabel,
        text: snippet,
        channel: msg.channel,
        direction: "active",
      });
    }
  }
  return items;
}
