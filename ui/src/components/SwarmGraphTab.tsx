import React, { useEffect, useMemo, useRef, useState } from "react";
import {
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

const STATUS_RING: Record<SwarmMember["status"], string> = {
  working: "#60a5fa",
  waiting: "#34d399",
  stopped: "#fbbf24",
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
  const discR = Math.max(17, Math.min(27, Math.min(cellW, cellH) * 0.34));

  const centerCol = Math.floor(cols / 2) - (cols % 2 === 0 ? 1 : 0);
  const coord = members.find((m) => m.role === "coordinator" || m.name === "coordinator");
  const workers = members.filter((m) => m !== coord);

  // Balanced tactical formation slots around the central command square.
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
    return {
      member,
      piece: resolveMemberPiece(member),
      col,
      row,
      x: padX + (col + 0.5) * cellW,
      y: padY + (row + 0.44) * cellH,
      r: member === coord ? discR + 3 : discR,
    };
  };

  const nodes: ChessNode[] = [];
  if (coord) {
    nodes.push(toNode(coord, cols === 8 ? 3 : centerCol, 2));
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
  // Calm outer frame fill
  ctx.fillStyle = isLight ? "#e9ecf3" : "#0e111a";
  ctx.fillRect(0, 0, width, height);

  // Alternating tonal chessboard squares (zero harsh gridlines)
  const sqLight = isLight ? "#f8f9fc" : "#181d2c";
  const sqDark = isLight ? "#eceff6" : "#121622";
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
  // Subtle tactical glow over center command zone
  const cx = padX + (cols * cellW) / 2;
  const cy = padY + (rows * cellH) / 2;
  const glow = ctx.createRadialGradient(cx, cy, 10, cx, cy, Math.max(cellW, cellH) * 2.4);
  glow.addColorStop(0, isLight ? "rgba(79,70,229,0.09)" : "rgba(129,140,248,0.13)");
  glow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(padX, padY, cols * cellW, rows * cellH);
  ctx.restore();

  // Subtle rank/file coordinates along board edges
  ctx.fillStyle = isLight ? "rgba(20,24,33,0.34)" : "rgba(237,240,247,0.28)";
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

  // Draw countermove arcs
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
    const arcLift = Math.min(34, Math.max(18, len * 0.16));
    const ctrlX = mx - (dy / len) * arcLift;
    const ctrlY = my + (dx / len) * arcLift;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.quadraticCurveTo(ctrlX, ctrlY, b.x, b.y);
    if (edge.viaAll) ctx.setLineDash([4, 5]);
    ctx.strokeStyle = isHighlighted
      ? "#818cf8"
      : isLight
        ? "rgba(79,70,229,0.22)"
        : "rgba(129,140,248,0.26)";
    ctx.lineWidth = isHighlighted ? 2.6 : Math.min(3.5, 1 + edge.count * 0.45);
    ctx.stroke();
    ctx.restore();

    if (isHighlighted) {
      const t = pulseT % 1;
      const sx = (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * ctrlX + t * t * b.x;
      const sy = (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * ctrlY + t * t * b.y;
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = "#e0e7ff";
      ctx.shadowColor = "#818cf8";
      ctx.shadowBlur = 10;
      ctx.fill();
      ctx.restore();

      // Target ripple ring
      const rippleR = b.r + 4 + ((pulseT * 1.4) % 1) * 14;
      ctx.save();
      ctx.beginPath();
      ctx.arc(b.x, b.y, rippleR, 0, Math.PI * 2);
      ctx.strokeStyle = "#818cf8";
      ctx.globalAlpha = Math.max(0, 0.55 * (1 - ((pulseT * 1.4) % 1)));
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.restore();
    }
  }

  // Draw Xiangqi / Chess circular piece tokens
  for (const node of nodes) {
    const isSender = activeMsg?.author === node.member.name;
    const isWorking = node.member.status === "working";
    const isKilled = node.member.status === "killed";
    const isKing = node.piece.kind === "king";
    const isHovered = hoveredName === node.member.name;

    ctx.save();
    if (isKilled) ctx.globalAlpha = 0.52;

    // Breathing active halo
    if (isWorking || isSender || isHovered) {
      const pulseR = node.r + 5 + Math.sin(pulseT * Math.PI * 2) * 2.5;
      ctx.beginPath();
      ctx.arc(node.x, node.y, pulseR, 0, Math.PI * 2);
      ctx.fillStyle = isSender
        ? "rgba(129,140,248,0.18)"
        : isWorking
          ? "rgba(96,165,250,0.16)"
          : "rgba(129,140,248,0.14)";
      ctx.fill();
    }

    // Soft token elevation shadow
    ctx.beginPath();
    ctx.arc(node.x, node.y + 2, node.r, 0, Math.PI * 2);
    ctx.fillStyle = isLight ? "rgba(15,23,42,0.12)" : "rgba(0,0,0,0.38)";
    ctx.fill();

    // Tactile circular disc
    ctx.beginPath();
    ctx.arc(node.x, node.y, node.r, 0, Math.PI * 2);
    ctx.fillStyle = isKing
      ? isLight
        ? "#e0e7ff"
        : "#252252"
      : isLight
        ? "#ffffff"
        : "#22283a";
    ctx.fill();

    // Inner engraved xiangqi ring
    ctx.beginPath();
    ctx.arc(node.x, node.y, node.r - 3.2, 0, Math.PI * 2);
    ctx.strokeStyle = isSender ? "#818cf8" : STATUS_RING[node.member.status];
    ctx.lineWidth = isSender || isKing ? 2 : 1.5;
    ctx.stroke();

    // Vector chess silhouette inside token
    const glyphColor = isKing
      ? isLight
        ? "#3730a3"
        : "#e0e7ff"
      : isLight
        ? "#1e293b"
        : node.piece.accent;
    drawChessPieceGlyph(ctx, node.piece.kind, node.x, node.y - 0.5, node.r * 0.78, glyphColor);

    // Corner xiangqi kanji rank badge (帅/后/车/马/象/兵)
    const badgeX = node.x + node.r * 0.68;
    const badgeY = node.y - node.r * 0.68;
    const badgeR = Math.max(7.5, node.r * 0.34);
    ctx.beginPath();
    ctx.arc(badgeX, badgeY, badgeR, 0, Math.PI * 2);
    ctx.fillStyle = isLight ? "#1e293b" : node.piece.accent;
    ctx.fill();
    ctx.fillStyle = isLight ? "#ffffff" : "#0b0e16";
    ctx.font = `700 ${Math.round(badgeR * 1.15)}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(node.piece.zhChar, badgeX, badgeY + 0.5);

    // Crisp name pill rendered BELOW the disc (zero overlap with borders!)
    const displayName =
      node.member.name.length > 14 ? `${node.member.name.slice(0, 13)}…` : node.member.name;
    ctx.font = `600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const pillW = Math.min(cellW - 4, ctx.measureText(displayName).width + 12);
    const pillH = 15;
    const pillY = node.y + node.r + 4;
    ctx.beginPath();
    ctx.roundRect(node.x - pillW / 2, pillY, pillW, pillH, 999);
    ctx.fillStyle = isLight ? "rgba(255,255,255,0.9)" : "rgba(12,14,20,0.88)";
    ctx.fill();
    ctx.fillStyle = isLight ? "#141821" : "#edf0f7";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(displayName, node.x, pillY + pillH / 2 + 0.3);

    ctx.restore();
  }
}

export const SwarmGraphTab: React.FC<SwarmGraphTabProps> = ({ members, messages, onToast }) => {
  const [graphMode, setGraphMode] = useState<"chess" | "mentions">("chess");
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
    if (graphMode !== "chess") return;
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      setPulseT(((now - start) / 1450) % 1000);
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
    if (graphMode !== "chess") return;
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
              className={graphMode === "chess" ? "active" : ""}
              onClick={() => setGraphMode("chess")}
            >
              Chess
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
            title="Export Chessboard replay as animated GIF"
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
        {graphMode === "chess" ? (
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
                  left: Math.min(svgWidth - 170, Math.max(8, hovered.clientX + 12)),
                  top: Math.max(8, hovered.clientY - 58),
                }}
              >
                <div className="mono strong xs">
                  @{hovered.node.member.name} · {hovered.node.piece.label} {hovered.node.piece.zhChar}
                </div>
                <div className="xs muted">
                  {hovered.node.member.status}
                  {hovered.node.member.executor ? ` · ${hovered.node.member.executor}` : ""}
                  {hovered.node.member.model ? ` (${hovered.node.member.model})` : ""}
                </div>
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
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--marsh-accent)" />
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
                  stroke="var(--marsh-accent)"
                  strokeOpacity={edge.viaAll ? 0.45 : 0.78}
                  strokeDasharray={edge.viaAll ? "5 5" : undefined}
                  strokeWidth={Math.min(4, 1.2 + edge.count * 0.5)}
                  markerEnd="url(#marsh-arrow)"
                />
              );
            })}
            {nodes.map((node) => {
              const selfCount = selfPosts.get(node.member.name) ?? 0;
              const bcast = allBroadcasts.get(node.member.name) ?? 0;
              return (
                <g key={node.member.name} transform={`translate(${node.x},${node.y})`}>
                  {selfCount > 0 && (
                    <circle
                      r={node.r + 6}
                      fill="none"
                      stroke="var(--marsh-border-strong)"
                      strokeDasharray="3 3"
                    />
                  )}
                  <circle
                    r={node.r}
                    fill="var(--marsh-surface)"
                    stroke={
                      node.piece.kind === "king"
                        ? "var(--marsh-accent)"
                        : STATUS_RING[node.member.status]
                    }
                    strokeWidth={2}
                  />
                  <text
                    textAnchor="middle"
                    y={4}
                    fill={node.piece.accent}
                    fontSize={13}
                    fontWeight={700}
                  >
                    {node.piece.zhChar}
                  </text>
                  <text
                    textAnchor="middle"
                    y={node.r + 12}
                    fill="var(--marsh-text-primary)"
                    fontSize={9.5}
                    fontWeight={600}
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                  >
                    {node.member.name.length > 13 ? `${node.member.name.slice(0, 12)}…` : node.member.name}
                  </text>
                  {bcast > 0 && (
                    <text
                      textAnchor="middle"
                      y={-node.r - 6}
                      fill="var(--marsh-accent)"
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
          <span className="chip xs subtle mono">#{activeMsg.seq}</span>
          <span className="mono xs strong">@{activeMsg.author}</span>
          <span className="chip xs subtle">#{activeMsg.channel}</span>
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
                <div className="strong">MarshAI Countermove Replay GIF</div>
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
              <img src={gifModal.url} alt="MarshAI Chessboard replay GIF" className="gif-preview-img" />
            </div>
            <div className="modal-foot">
              <span className="xs muted">Zero-dependency client-side GIF89a export</span>
              <span className="meta-spacer" />
              <a
                href={gifModal.url}
                download="marshai-chess-replay.gif"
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
