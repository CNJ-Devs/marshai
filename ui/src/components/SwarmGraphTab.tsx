import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChessPieceIcon,
  drawChessPieceGlyph,
  resolveMemberPiece,
  type ChessPieceMeta,
} from "../chess-pieces";
import { encodeGif89a } from "../gif-encoder";
import type { SwarmBoardMessage, SwarmMember } from "../types";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  DownloadIcon,
  PauseIcon,
  PlayIcon,
  SkipStartIcon,
} from "./Icons";

interface SwarmGraphTabProps {
  members: SwarmMember[];
  messages: SwarmBoardMessage[];
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

interface ChessNode {
  member: SwarmMember;
  piece: ChessPieceMeta;
  col: number;
  row: number;
  x: number;
  y: number;
  r: number;
}

interface MentionEdge {
  from: string;
  to: string;
  count: number;
  viaAll: boolean;
}

const STATUS_DOT: Record<SwarmMember["status"], string> = {
  working: "#60a5fa",
  waiting: "#34d399",
  stopped: "#e5a93c",
  killed: "#64748b",
};

const FILE_LABELS = ["a", "b", "c", "d", "e", "f", "g", "h"];

function layoutChessPieces(
  members: readonly SwarmMember[],
  width: number,
  height: number
): { nodes: ChessNode[]; cols: number; rows: number; padX: number; padY: number; cellW: number; cellH: number } {
  const cols = width < 480 ? 6 : 8;
  const rows = 5;
  const padX = width < 480 ? 18 : 26;
  const padY = 20;
  const boardW = width - padX * 2;
  const boardH = height - padY * 2;
  const cellW = boardW / cols;
  const cellH = boardH / rows;
  const discR = Math.max(16, Math.min(24, Math.min(cellW, cellH) * 0.31));

  const centerCol = cols === 8 ? 3 : Math.floor(cols / 2) - 1;
  const coord = members.find((m) => m.role === "coordinator" || m.name === "coordinator");
  const workers = members.filter((m) => m !== coord);

  const wideSlots: Array<[number, number]> = [
    [1, 1], [6, 1],
    [1, 3], [6, 3],
    [3, 0], [4, 4],
    [2, 2], [5, 2],
    [0, 2], [7, 2],
    [2, 0], [5, 0],
    [2, 4], [5, 4],
    [0, 0], [7, 4],
  ];
  const narrowSlots: Array<[number, number]> = [
    [1, 1], [4, 1],
    [1, 3], [4, 3],
    [2, 0], [3, 4],
    [0, 2], [5, 2],
    [3, 0], [2, 4],
    [0, 0], [5, 4],
    [4, 0], [1, 4],
  ];
  const slots = (cols === 6 ? narrowSlots : wideSlots).filter(
    ([c, r]) => !(coord && c === centerCol && r === 2)
  );

  const used = new Set<string>();
  const toNode = (member: SwarmMember, col: number, row: number): ChessNode => {
    used.add(`${col},${row}`);
    const piece = resolveMemberPiece(member);
    return {
      member,
      piece,
      col,
      row,
      x: padX + (col + 0.5) * cellW,
      y: padY + (row + 0.43) * cellH,
      // Give the King noticeably larger, unmistakable royal presence
      r: piece.isKing ? discR + 6 : discR,
    };
  };

  const nodes: ChessNode[] = [];
  if (coord) {
    nodes.push(toNode(coord, centerCol, 2));
  }

  workers.forEach((w, i) => {
    let slot = slots[i];
    if (!slot || used.has(`${slot[0]},${slot[1]}`)) {
      outer: for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          if (!used.has(`${c},${r}`)) {
            slot = [c, r];
            break outer;
          }
        }
      }
    }
    if (slot) {
      nodes.push(toNode(w, slot[0], slot[1]));
    }
  });

  return { nodes, cols, rows, padX, padY, cellW, cellH };
}

function buildEdges(
  messages: readonly SwarmBoardMessage[],
  members: readonly SwarmMember[],
  expandAll: boolean
): { edges: MentionEdge[]; selfPosts: Map<string, number>; allBroadcasts: Map<string, number> } {
  const edgeMap = new Map<string, MentionEdge>();
  const selfPosts = new Map<string, number>();
  const allBroadcasts = new Map<string, number>();
  const names = new Set(members.map((m) => m.name));

  const addEdge = (from: string, to: string, viaAll: boolean) => {
    if (from === to || !names.has(from) || !names.has(to)) return;
    const key = `${from}->${to}:${viaAll ? "all" : "dir"}`;
    const existing = edgeMap.get(key);
    if (existing) existing.count += 1;
    else edgeMap.set(key, { from, to, count: 1, viaAll });
  };

  for (const msg of messages) {
    const hasAll = msg.mentions.includes("all");
    if (hasAll) {
      allBroadcasts.set(msg.author, (allBroadcasts.get(msg.author) ?? 0) + 1);
      if (expandAll) {
        for (const m of members) {
          addEdge(msg.author, m.name, true);
        }
      }
    }
    let directed = 0;
    for (const target of msg.mentions) {
      if (target === "all") continue;
      if (names.has(target)) {
        addEdge(msg.author, target, false);
        directed += 1;
      } else {
        for (const m of members) {
          if (m.name.startsWith(`${target}-`)) {
            addEdge(msg.author, m.name, false);
            directed += 1;
          }
        }
      }
    }
    if (directed === 0 && !hasAll) {
      selfPosts.set(msg.author, (selfPosts.get(msg.author) ?? 0) + 1);
    }
  }

  return { edges: [...edgeMap.values()], selfPosts, allBroadcasts };
}

function renderChessboardFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  layout: ReturnType<typeof layoutChessPieces>,
  edges: readonly MentionEdge[],
  activeMsg: SwarmBoardMessage | null,
  pulseT: number,
  isLight: boolean,
  hoveredName: string | null
): void {
  const { nodes, cols, rows, padX, padY, cellW, cellH } = layout;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = isLight ? "#eaeef5" : "#0b0d14";
  ctx.fillRect(0, 0, width, height);

  // Quiet alternating obsidian/ivory tonal squares (zero gridlines)
  const sqLight = isLight ? "#f8f9fc" : "#161a26";
  const sqDark = isLight ? "#edf0f7" : "#11141e";
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(padX, padY, cols * cellW, rows * cellH, 10);
  ctx.clip();
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      ctx.fillStyle = (r + c) % 2 === 0 ? sqLight : sqDark;
      ctx.fillRect(padX + c * cellW, padY + r * cellH, cellW + 0.5, cellH + 0.5);
    }
  }

  // Dedicated subtle royal golden command spotlight strictly under the King's square
  const kingNode = nodes.find((n) => n.piece.isKing);
  if (kingNode) {
    const kGrad = ctx.createRadialGradient(
      kingNode.x,
      kingNode.y,
      6,
      kingNode.x,
      kingNode.y,
      Math.max(cellW, cellH) * 1.45
    );
    kGrad.addColorStop(0, isLight ? "rgba(180,128,36,0.16)" : "rgba(229,192,123,0.16)");
    kGrad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = kGrad;
    ctx.fillRect(padX, padY, cols * cellW, rows * cellH);
  }
  ctx.restore();

  // Whisper-quiet algebraic board coordinates along the frame margin
  ctx.fillStyle = isLight ? "rgba(20,24,33,0.28)" : "rgba(237,240,247,0.22)";
  ctx.font = `500 9px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let c = 0; c < cols; c += 1) {
    ctx.fillText(FILE_LABELS[c] ?? "", padX + (c + 0.5) * cellW, height - padY / 2 + 1);
  }
  for (let r = 0; r < rows; r += 1) {
    ctx.fillText(String(rows - r), padX / 2, padY + (r + 0.5) * cellH);
  }

  const byName = new Map(nodes.map((n) => [n.member.name, n]));

  // Subtle countermove arcs
  for (const edge of edges) {
    const a = byName.get(edge.from);
    const b = byName.get(edge.to);
    if (!a || !b) continue;
    const isHighlighted =
      activeMsg &&
      activeMsg.author === edge.from &&
      (activeMsg.mentions.includes(edge.to) || (edge.viaAll && activeMsg.mentions.includes("all")));

    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const arcLift = Math.min(34, Math.max(16, len * 0.16));
    const ctrlX = mx - (dy / len) * arcLift;
    const ctrlY = my + (dx / len) * arcLift;

    const fromKing = a.piece.isKing;
    const activeStroke = fromKing
      ? isLight
        ? "#b47d1e"
        : "#e5c07b"
      : isLight
        ? "#4f46e5"
        : "#93c5fd";

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.quadraticCurveTo(ctrlX, ctrlY, b.x, b.y);
    if (edge.viaAll) ctx.setLineDash([4, 5]);
    ctx.strokeStyle = isHighlighted
      ? activeStroke
      : isLight
        ? "rgba(30,41,59,0.16)"
        : "rgba(226,232,244,0.16)";
    ctx.lineWidth = isHighlighted ? 2.2 : Math.min(2.6, 0.9 + edge.count * 0.35);
    ctx.stroke();
    ctx.restore();

    if (isHighlighted) {
      const t = pulseT % 1;
      const sx = (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * ctrlX + t * t * b.x;
      const sy = (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * ctrlY + t * t * b.y;
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, 4, 0, Math.PI * 2);
      ctx.fillStyle = fromKing ? "#fef3c7" : "#eff6ff";
      ctx.shadowColor = activeStroke;
      ctx.shadowBlur = 9;
      ctx.fill();
      ctx.restore();

      const rippleR = b.r + 3 + ((pulseT * 1.4) % 1) * 13;
      ctx.save();
      ctx.beginPath();
      ctx.arc(b.x, b.y, rippleR, 0, Math.PI * 2);
      ctx.strokeStyle = activeStroke;
      ctx.globalAlpha = Math.max(0, 0.48 * (1 - ((pulseT * 1.4) % 1)));
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();
    }
  }

  // Sculptural chess tokens (unmistakable royal King + calm monochrome worker medallions)
  for (const node of nodes) {
    const isSender = activeMsg?.author === node.member.name;
    const isWorking = node.member.status === "working";
    const isKilled = node.member.status === "killed";
    const isKing = node.piece.isKing;
    const isHovered = hoveredName === node.member.name;

    ctx.save();
    if (isKilled) ctx.globalAlpha = 0.46;

    // Gentle living aura for working pieces, active sender, or King command presence
    if (isWorking || isSender || isHovered || isKing) {
      const pulseR =
        node.r + (isKing ? 5.5 : 4.5) + Math.sin(pulseT * Math.PI * 2) * (isWorking || isSender ? 2.2 : 0.9);
      ctx.beginPath();
      ctx.arc(node.x, node.y, pulseR, 0, Math.PI * 2);
      ctx.fillStyle = isKing
        ? isLight
          ? "rgba(180,125,30,0.14)"
          : "rgba(229,192,123,0.14)"
        : isWorking
          ? "rgba(96,165,250,0.15)"
          : "rgba(148,163,184,0.12)";
      ctx.fill();
    }

    // Soft elevation drop shadow
    ctx.beginPath();
    ctx.arc(node.x, node.y + 2.2, node.r, 0, Math.PI * 2);
    ctx.fillStyle = isLight ? "rgba(15,23,42,0.12)" : "rgba(0,0,0,0.44)";
    ctx.fill();

    // Base medallion disc
    ctx.beginPath();
    ctx.arc(node.x, node.y, node.r, 0, Math.PI * 2);
    if (isKing) {
      ctx.fillStyle = isLight ? "#1b1922" : "#181620";
    } else {
      ctx.fillStyle = isLight ? "#ffffff" : "#1e2332";
    }
    ctx.fill();

    // Royal double gold rim for King; quiet architectural hairline for workers
    if (isKing) {
      ctx.beginPath();
      ctx.arc(node.x, node.y, node.r - 0.9, 0, Math.PI * 2);
      ctx.strokeStyle = isLight ? "#c6922c" : "#e5c07b";
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(node.x, node.y, node.r - 4.2, 0, Math.PI * 2);
      ctx.strokeStyle = isLight ? "rgba(229,192,123,0.38)" : "rgba(229,192,123,0.34)";
      ctx.lineWidth = 0.9;
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(node.x, node.y, node.r - 1.2, 0, Math.PI * 2);
      ctx.strokeStyle = isSender
        ? isLight
          ? "#4f46e5"
          : "#93c5fd"
        : isWorking
          ? "rgba(96,165,250,0.58)"
          : isLight
            ? "rgba(15,23,42,0.12)"
            : "rgba(255,255,255,0.10)";
      ctx.lineWidth = isSender || isWorking ? 1.6 : 1.1;
      ctx.stroke();
    }

    // Pure vector silhouette — zero kanji stamps!
    const glyphColor = isKing
      ? "#f3d595"
      : isLight
        ? "#1e293b"
        : "#e2e8f4";
    drawChessPieceGlyph(
      ctx,
      node.piece.kind,
      node.x,
      node.y - 0.5,
      node.r * (isKing ? 0.80 : 0.78),
      glyphColor
    );

    // Quiet semantic status dot at top-right edge (working / stopped / waiting)
    if (!isKing || isWorking) {
      const dotX = node.x + node.r * 0.72;
      const dotY = node.y - node.r * 0.72;
      ctx.beginPath();
      ctx.arc(dotX, dotY, 4.4, 0, Math.PI * 2);
      ctx.fillStyle = isLight ? "#f8f9fc" : "#11141e";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(dotX, dotY, 3.0, 0, Math.PI * 2);
      ctx.fillStyle = STATUS_DOT[node.member.status];
      ctx.fill();
    }

    // Clean translucent job name pill beneath medallion
    const displayName =
      node.member.name.length > 14 ? `${node.member.name.slice(0, 13)}…` : node.member.name;
    ctx.font = `${isKing ? 700 : 600} ${isKing ? 10 : 9.5}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const pillW = Math.min(cellW - 4, ctx.measureText(displayName).width + 12);
    const pillH = 15;
    const pillY = node.y + node.r + 4;
    ctx.beginPath();
    ctx.roundRect(node.x - pillW / 2, pillY, pillW, pillH, 999);
    ctx.fillStyle = isKing
      ? isLight
        ? "rgba(27,25,34,0.92)"
        : "rgba(28,24,18,0.92)"
      : isLight
        ? "rgba(255,255,255,0.92)"
        : "rgba(11,13,20,0.86)";
    ctx.fill();
    ctx.fillStyle = isKing
      ? "#f3d595"
      : isLight
        ? "#141821"
        : "#e2e8f4";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(displayName, node.x, pillY + pillH / 2 + 0.3);

    ctx.restore();
  }
}

export const SwarmGraphTab: React.FC<SwarmGraphTabProps> = ({ members, messages, onToast }) => {
  const [graphMode, setGraphMode] = useState<"tactical" | "mentions">("tactical");
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(true);
  const [showOptions, setShowOptions] = useState(false);
  const [isLive, setIsLive] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [cursorIdx, setCursorIdx] = useState(() => Math.max(0, messages.length - 1));
  const [pulseT, setPulseT] = useState(0);
  const [hovered, setHovered] = useState<{ node: ChessNode; clientX: number; clientY: number } | null>(null);

  const [exporting, setExporting] = useState(false);
  const [gifModal, setGifModal] = useState<{ url: string; bytes: number; frames: number } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 680, height: 380 });

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width < 120) return;
      const w = Math.max(320, Math.min(820, Math.round(rect.width - 16)));
      const h = Math.max(290, Math.min(460, Math.round(w < 500 ? w * 0.84 : (w * 5) / 8.5)));
      setCanvasSize((prev) =>
        Math.abs(prev.width - w) > 8 || Math.abs(prev.height - h) > 8 ? { width: w, height: h } : prev
      );
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (isLive) setCursorIdx(Math.max(0, messages.length - 1));
  }, [isLive, messages.length]);

  useEffect(() => {
    if (!playing) return;
    const intervalMs = Math.max(180, Math.round(900 / speed));
    const t = window.setInterval(() => {
      setCursorIdx((prev) => {
        if (prev >= messages.length - 1) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, intervalMs);
    return () => window.clearInterval(t);
  }, [messages.length, playing, speed]);

  useEffect(() => {
    if (graphMode !== "tactical") return;
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      setPulseT(((now - start) / 1600) % 1000);
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [graphMode]);

  useEffect(() => {
    return () => {
      if (gifModal?.url) URL.revokeObjectURL(gifModal.url);
    };
  }, [gifModal]);

  const visibleMembers = useMemo(
    () =>
      hideInactive
        ? members.filter((m) => m.status !== "killed" && m.status !== "stopped")
        : members,
    [hideInactive, members]
  );

  const slicedMessages = useMemo(
    () => (isLive ? messages : messages.slice(0, Math.min(messages.length, cursorIdx + 1))),
    [cursorIdx, isLive, messages]
  );

  const activeMsg = slicedMessages.length > 0 ? slicedMessages[slicedMessages.length - 1]! : null;

  const { edges, selfPosts, allBroadcasts } = useMemo(
    () => buildEdges(slicedMessages, visibleMembers, expandAll),
    [expandAll, slicedMessages, visibleMembers]
  );

  const svgWidth = canvasSize.width;
  const svgHeight = canvasSize.height;
  const layout = useMemo(
    () => layoutChessPieces(visibleMembers, svgWidth, svgHeight),
    [svgHeight, svgWidth, visibleMembers]
  );
  const nodes = layout.nodes;

  useEffect(() => {
    if (graphMode !== "tactical") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(svgWidth * dpr) || canvas.height !== Math.round(svgHeight * dpr)) {
      canvas.width = Math.round(svgWidth * dpr);
      canvas.height = Math.round(svgHeight * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const isLight = document.documentElement.dataset.theme === "light";
    renderChessboardFrame(
      ctx,
      svgWidth,
      svgHeight,
      layout,
      edges,
      activeMsg,
      pulseT,
      isLight,
      hovered?.node.member.name ?? null
    );
  }, [activeMsg, edges, graphMode, hovered?.node.member.name, layout, pulseT, svgHeight, svgWidth]);

  const handleCanvasMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const hit = nodes.find((n) => Math.hypot(mx - n.x, my - n.y) <= n.r + 6);
    if (hit) {
      setHovered({ node: hit, clientX: mx, clientY: my });
    } else if (hovered) {
      setHovered(null);
    }
  };

  const handleExportGif = () => {
    if (exporting || messages.length === 0) return;
    setExporting(true);
    try {
      const w = 560;
      const h = 330;
      const off = document.createElement("canvas");
      off.width = w;
      off.height = h;
      const ctx = off.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D context unavailable.");
      const offLayout = layoutChessPieces(visibleMembers, w, h);
      const isLight = document.documentElement.dataset.theme === "light";

      const sampleCount = Math.min(18, messages.length);
      const frames: Array<{ rgba: Uint8ClampedArray; delayCs: number }> = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const msgIdx = Math.round((i * (messages.length - 1)) / Math.max(1, sampleCount - 1));
        const subMsgs = messages.slice(0, msgIdx + 1);
        const subEdges = buildEdges(subMsgs, visibleMembers, expandAll).edges;
        renderChessboardFrame(
          ctx,
          w,
          h,
          offLayout,
          subEdges,
          subMsgs[subMsgs.length - 1] ?? null,
          (i * 0.25) % 1,
          isLight,
          null
        );
        const img = ctx.getImageData(0, 0, w, h);
        frames.push({ rgba: img.data, delayCs: 45 });
      }
      const bytes = encodeGif89a(frames, w, h);
      const blob = new Blob(
        [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
        { type: "image/gif" }
      );
      const url = URL.createObjectURL(blob);
      setGifModal({ url, bytes: bytes.byteLength, frames: frames.length });
      onToast(`Exported GIF (${Math.round(bytes.byteLength / 1024)} KB)`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setExporting(false);
    }
  };

  const nodeByName = useMemo(() => new Map(nodes.map((n) => [n.member.name, n])), [nodes]);

  return (
    <div className="swarm-graph-pane">
      {/* Narrow-first 2-row replay toolbar */}
      <div className="graph-player">
        <div className="player-row">
          <div className="btn-group">
            <button
              type="button"
              className="icon-btn ghost xs"
              title="Jump to start"
              onClick={() => {
                setIsLive(false);
                setPlaying(false);
                setCursorIdx(0);
              }}
            >
              <SkipStartIcon size={12} />
            </button>
            <button
              type="button"
              className="icon-btn ghost xs"
              title="Previous message"
              onClick={() => {
                setIsLive(false);
                setPlaying(false);
                setCursorIdx((p) => Math.max(0, p - 1));
              }}
            >
              <ChevronLeftIcon size={12} />
            </button>
            <button
              type="button"
              className="icon-btn primary xs"
              title={playing ? "Pause replay" : "Play replay"}
              onClick={() => {
                if (messages.length === 0) return;
                if (!playing && (isLive || cursorIdx >= messages.length - 1)) {
                  setIsLive(false);
                  setCursorIdx(0);
                }
                setPlaying((p) => !p);
              }}
            >
              {playing ? <PauseIcon size={12} /> : <PlayIcon size={12} />}
            </button>
            <button
              type="button"
              className="icon-btn ghost xs"
              title="Next message"
              onClick={() => {
                setIsLive(false);
                setPlaying(false);
                setCursorIdx((p) => Math.min(Math.max(0, messages.length - 1), p + 1));
              }}
            >
              <ChevronRightIcon size={12} />
            </button>
          </div>

          <input
            type="range"
            className="replay-slider"
            min={0}
            max={Math.max(0, messages.length - 1)}
            value={isLive ? Math.max(0, messages.length - 1) : cursorIdx}
            onChange={(e) => {
              setIsLive(false);
              setPlaying(false);
              setCursorIdx(Number(e.target.value));
            }}
            aria-label="Replay position"
          />

          <button
            type="button"
            className={`filter-chip xs ${isLive ? "active is-running" : ""}`}
            onClick={() => {
              setPlaying(false);
              setIsLive(true);
              setCursorIdx(Math.max(0, messages.length - 1));
            }}
          >
            <span className={`status-dot ${isLive ? "pulse" : ""}`} /> Live
          </button>
        </div>

        <div className="player-row sub nowrap-row">
          <div className="segmented xs">
            <button
              type="button"
              className={graphMode === "tactical" ? "active" : ""}
              onClick={() => setGraphMode("tactical")}
            >
              Tactical
            </button>
            <button
              type="button"
              className={graphMode === "mentions" ? "active" : ""}
              onClick={() => setGraphMode("mentions")}
            >
              Mentions
            </button>
          </div>

          <select
            className="select xs compact-select"
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
            aria-label="Replay speed"
          >
            <option value={0.5}>0.5×</option>
            <option value={1}>1×</option>
            <option value={2}>2×</option>
            <option value={4}>4×</option>
          </select>

          <button
            type="button"
            className={`btn xs ghost ${showOptions ? "active" : ""}`}
            onClick={() => setShowOptions((s) => !s)}
          >
            Options
          </button>

          <span className="meta-spacer" />

          <button
            type="button"
            className="btn xs ghost"
            disabled={exporting || messages.length === 0}
            onClick={handleExportGif}
            title="Export replay as animated GIF"
          >
            <DownloadIcon size={12} /> {exporting ? "…" : "GIF"}
          </button>
        </div>

        {showOptions && (
          <div className="player-options-row">
            <label className="inline-toggle xs">
              <input
                type="checkbox"
                checked={hideInactive}
                onChange={(e) => setHideInactive(e.target.checked)}
              />
              <span>Hide inactive</span>
            </label>
            <label className="inline-toggle xs">
              <input
                type="checkbox"
                checked={expandAll}
                onChange={(e) => setExpandAll(e.target.checked)}
              />
              <span>Expand @all</span>
            </label>
          </div>
        )}
      </div>

      {/* Visualization Surface */}
      <div className="graph-stage" ref={stageRef}>
        {graphMode === "tactical" ? (
          <div className="chess-canvas-wrap">
            <canvas
              ref={canvasRef}
              width={svgWidth}
              height={svgHeight}
              style={{ width: `${svgWidth}px`, height: `${svgHeight}px` }}
              className="chess-canvas"
              onMouseMove={handleCanvasMove}
              onMouseLeave={() => setHovered(null)}
            />
            {hovered && (
              <div
                className="chess-tooltip"
                style={{
                  left: Math.min(svgWidth - 195, Math.max(8, hovered.clientX + 12)),
                  top: Math.max(8, hovered.clientY - 62),
                }}
              >
                <div className="mono strong xs">@{hovered.node.member.name}</div>
                <div className="xs muted">
                  {hovered.node.member.status}
                  {hovered.node.member.executor ? ` · ${hovered.node.member.executor}` : ""}
                  {hovered.node.member.model ? ` (${hovered.node.member.model})` : ""}
                </div>
                {hovered.node.member.brief && (
                  <div className="xs muted truncate" style={{ marginTop: 2 }}>
                    {hovered.node.member.brief}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            style={{ width: `${svgWidth}px`, height: `${svgHeight}px` }}
            className="mentions-svg"
            role="img"
            aria-label="Swarm mention graph"
          >
            <defs>
              <marker
                id="marsh-arrow"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--marsh-text-muted)" />
              </marker>
            </defs>
            {edges.map((edge) => {
              const a = nodeByName.get(edge.from);
              const b = nodeByName.get(edge.to);
              if (!a || !b) return null;
              const mx = (a.x + b.x) / 2;
              const my = (a.y + b.y) / 2;
              const dx = b.x - a.x;
              const dy = b.y - a.y;
              const len = Math.hypot(dx, dy) || 1;
              const cx = mx - (dy / len) * 24;
              const cy = my + (dx / len) * 24;
              const endX = b.x - (dx / len) * (b.r + 4);
              const endY = b.y - (dy / len) * (b.r + 4);
              return (
                <path
                  key={`${edge.from}-${edge.to}-${edge.viaAll ? "a" : "d"}`}
                  d={`M ${a.x} ${a.y} Q ${cx} ${cy} ${endX} ${endY}`}
                  fill="none"
                  stroke={a.piece.isKing ? "var(--marsh-king)" : "var(--marsh-text-muted)"}
                  strokeOpacity={edge.viaAll ? 0.34 : 0.65}
                  strokeDasharray={edge.viaAll ? "4 5" : undefined}
                  strokeWidth={Math.min(3.2, 1.1 + edge.count * 0.4)}
                  markerEnd="url(#marsh-arrow)"
                />
              );
            })}
            {nodes.map((node) => {
              const selfCount = selfPosts.get(node.member.name) ?? 0;
              const bcast = allBroadcasts.get(node.member.name) ?? 0;
              const isKing = node.piece.isKing;
              const iconBox = Math.round(node.r * 1.12);
              return (
                <g key={node.member.name} transform={`translate(${node.x},${node.y})`}>
                  {selfCount > 0 && (
                    <circle
                      r={node.r + 5}
                      fill="none"
                      stroke="var(--marsh-border-strong)"
                      strokeDasharray="3 3"
                    />
                  )}
                  <circle
                    r={node.r}
                    fill={isKing ? "#181620" : "var(--marsh-surface-2)"}
                    stroke={isKing ? "var(--marsh-king)" : "var(--marsh-border-strong)"}
                    strokeWidth={isKing ? 2 : 1.2}
                  />
                  <g
                    transform={`translate(${-iconBox / 2}, ${-iconBox / 2})`}
                    style={{
                      color: isKing ? "var(--marsh-king-bright)" : "var(--marsh-text-primary)",
                    }}
                  >
                    <ChessPieceIcon kind={node.piece.kind} size={iconBox} />
                  </g>
                  {!isKing && (
                    <circle
                      cx={node.r * 0.72}
                      cy={-node.r * 0.72}
                      r={3.2}
                      fill={STATUS_DOT[node.member.status]}
                      stroke="var(--marsh-surface)"
                      strokeWidth={1.5}
                    />
                  )}
                  <text
                    textAnchor="middle"
                    y={node.r + 13}
                    fill={isKing ? "var(--marsh-king)" : "var(--marsh-text-primary)"}
                    fontSize={isKing ? 10 : 9.5}
                    fontWeight={isKing ? 700 : 600}
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                  >
                    {node.member.name.length > 13 ? `${node.member.name.slice(0, 12)}…` : node.member.name}
                  </text>
                  {bcast > 0 && (
                    <text
                      textAnchor="middle"
                      y={-node.r - 6}
                      fill="var(--marsh-text-muted)"
                      fontSize={9}
                      fontWeight={600}
                    >
                      @all {bcast}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        )}
      </div>

      {/* Caption */}
      {activeMsg && (
        <div className="replay-caption">
          <span className="mono muted xs">#{activeMsg.seq}</span>
          <span className="mono xs strong">@{activeMsg.author}</span>
          <span className="xs muted mono">#{activeMsg.channel}</span>
          <span className="sm truncate">{activeMsg.text.split("\n")[0]}</span>
          <span className="meta-spacer" />
          <span className="mono muted xs">
            {slicedMessages.length}/{messages.length}
          </span>
        </div>
      )}

      {/* GIF Preview Modal */}
      {gifModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Exported GIF">
          <div className="modal-card">
            <div className="modal-head">
              <div>
                <div className="strong">MarshAI Arena Replay GIF</div>
                <div className="xs muted mono">
                  {gifModal.frames} frames · {Math.round(gifModal.bytes / 1024)} KB · GIF89a
                </div>
              </div>
              <button
                type="button"
                className="icon-btn ghost xs"
                onClick={() => setGifModal(null)}
                aria-label="Close"
              >
                <CloseIcon size={14} />
              </button>
            </div>
            <div className="modal-body center">
              <img src={gifModal.url} alt="MarshAI Arena replay GIF" className="gif-preview-img" />
            </div>
            <div className="modal-foot">
              <span className="xs muted">Zero-dependency client-side GIF89a export</span>
              <span className="meta-spacer" />
              <a
                href={gifModal.url}
                download="marshai-arena-replay.gif"
                className="btn xs primary"
              >
                <DownloadIcon size={12} /> Download GIF
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
