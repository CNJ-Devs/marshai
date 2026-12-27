import type { SwarmBoardMessage } from "./types";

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
  const maxX = Math.max(0, box.width * 0.32);
  const maxY = Math.max(0, box.height * 0.32);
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

/**
 * Computes a clean outer-port cubic Bezier route between two bounding boxes so
 * connectors NEVER start/end over text and arch cleanly around intermediate cards.
 */
export function computePortRoutedEdge(
  fromBox: NodeBox,
  toBox: NodeBox,
  opts?: {
    fromIsHub?: boolean;
    toIsHub?: boolean;
    laneOffset?: number;
    containerWidth?: number;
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

  // Long horizontal jumps across a middle cluster card: arch cleanly via bottom corridor!
  const isLongHorizontalJump =
    !opts?.fromIsHub &&
    !opts?.toIsHub &&
    Math.abs(dy) < 70 &&
    Math.abs(dx) > 220;

  // Deep vertical drop in stacked narrow side-pane: skirt cleanly along outer right gutter!
  const isDeepNarrowDrop =
    isNarrowStack &&
    opts?.fromIsHub &&
    dy > 165;

  let fromSide: PortSide;
  let toSide: PortSide;

  if (isLongHorizontalJump) {
    fromSide = "bottom";
    toSide = "bottom";
  } else if (isDeepNarrowDrop) {
    fromSide = "right";
    toSide = "right";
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

  let c1x = p1.x;
  let c1y = p1.y;
  let c2x = p2.x;
  let c2y = p2.y;

  if (fromSide === "bottom" && toSide === "bottom") {
    const archDrop = Math.min(72, Math.max(38, Math.abs(p2.x - p1.x) * 0.14)) + Math.abs(lane) * 0.6;
    const baseY = Math.max(p1.y, p2.y) + archDrop;
    c1x = p1.x + (p2.x - p1.x) * 0.16;
    c1y = baseY;
    c2x = p2.x - (p2.x - p1.x) * 0.16;
    c2y = baseY;
  } else if (fromSide === "right" && toSide === "right") {
    const gutterX = Math.max(p1.x, p2.x, containerW - 10) - 2;
    c1x = gutterX;
    c1y = p1.y + (p2.y - p1.y) * 0.22;
    c2x = gutterX;
    c2y = p2.y - (p2.y - p1.y) * 0.22;
  } else if (fromSide === "bottom" && toSide === "top") {
    const span = Math.max(28, Math.abs(p2.y - p1.y) * 0.52);
    c1y = p1.y + span;
    c2y = p2.y - span;
  } else if (fromSide === "top" && toSide === "bottom") {
    const span = Math.max(28, Math.abs(p1.y - p2.y) * 0.52);
    c1y = p1.y - span;
    c2y = p2.y + span;
  } else if (fromSide === "right" && toSide === "left") {
    const span = Math.max(24, Math.abs(p2.x - p1.x) * 0.45);
    c1x = p1.x + span;
    c2x = p2.x - span;
  } else if (fromSide === "left" && toSide === "right") {
    const span = Math.max(24, Math.abs(p1.x - p2.x) * 0.45);
    c1x = p1.x - span;
    c2x = p2.x + span;
  }

  // Midpoint on cubic Bezier at t = 0.5
  const midX = 0.125 * p1.x + 0.375 * c1x + 0.375 * c2x + 0.125 * p2.x;
  const midY = 0.125 * p1.y + 0.375 * c1y + 0.375 * c2y + 0.125 * p2.y;

  const d = `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;

  return {
    d,
    x1: p1.x,
    y1: p1.y,
    x2: p2.x,
    y2: p2.y,
    midX,
    midY,
    fromSide,
    toSide,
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
  msg: SwarmBoardMessage,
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
  messages: readonly SwarmBoardMessage[],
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
  messages: readonly SwarmBoardMessage[],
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
