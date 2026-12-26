import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChessPieceIcon,
  ChessPieceTile,
  drawChessPieceGlyph,
  resolveMemberPiece,
} from "../chess-pieces";
import { encodeGif89a } from "../gif-encoder";
import type {
  SwarmBoardMessage,
  SwarmMember,
  SwarmOverview,
  SwarmViewGroup,
} from "../types";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  DownloadIcon,
  PauseIcon,
  PlayIcon,
  SkipStartIcon,
  TerminalIcon,
} from "./Icons";
import type { LiveTaskSummaryMap } from "./SwarmView";

interface SwarmGraphTabProps {
  overview: SwarmOverview;
  members: SwarmMember[];
  messages: SwarmBoardMessage[];
  liveByTaskId: LiveTaskSummaryMap;
  onJumpToMember: (name: string) => void;
  onJumpToTask: (taskId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

interface MentionEdge {
  from: string;
  to: string;
  count: number;
  viaAll: boolean;
}

interface WorkstreamCluster {
  id: string;
  label: string;
  status: SwarmViewGroup["status"];
  members: SwarmMember[];
  doneN: number;
  totalN: number;
}

interface BeamLine {
  key: string;
  d: string;
  fromKing: boolean;
  x2: number;
  y2: number;
}

const STATUS_DOT: Record<SwarmMember["status"], string> = {
  working: "#60a5fa",
  waiting: "#34d399",
  stopped: "#e5a93c",
  killed: "#64748b",
};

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
        for (const m of members) addEdge(msg.author, m.name, true);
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

/** Offscreen high-density Workstream Map renderer for zero-dependency GIF89a export. */
function renderWorkstreamGifFrame(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  coordinator: SwarmMember | null,
  clusters: readonly WorkstreamCluster[],
  activeMsg: SwarmBoardMessage | null,
  pulseT: number,
  isLight: boolean
): void {
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = isLight ? "#f1f3f7" : "#0c0e14";
  ctx.fillRect(0, 0, w, h);

  const pad = 16;
  const hubH = 54;
  const hubW = Math.min(260, w - pad * 2);
  const hubX = (w - hubW) / 2;
  const hubY = pad;

  const piecePos = new Map<string, { x: number; y: number }>();

  // Command Hub (King)
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(hubX, hubY, hubW, hubH, 10);
  ctx.fillStyle = isLight ? "#1b1922" : "#181620";
  ctx.fill();
  ctx.strokeStyle = "#e5c07b";
  ctx.lineWidth = 1.4;
  ctx.stroke();

  const kingCx = hubX + 28;
  const kingCy = hubY + hubH / 2;
  drawChessPieceGlyph(ctx, "king", kingCx, kingCy, 16, "#f5deb3");
  if (coordinator) piecePos.set(coordinator.name, { x: hubX + hubW / 2, y: hubY + hubH });

  ctx.fillStyle = "#f5deb3";
  ctx.font = `700 12px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(`@${coordinator?.name ?? "coordinator"}`, hubX + 52, hubY + 20);
  ctx.fillStyle = "rgba(245,222,179,0.72)";
  ctx.font = `500 10px -apple-system, BlinkMacSystemFont, sans-serif`;
  ctx.fillText("Commander · Swarm Topology", hubX + 52, hubY + 37);
  ctx.restore();

  // Workstream clusters grid
  const cols = Math.min(3, Math.max(1, clusters.length));
  const gap = 12;
  const gridY = hubY + hubH + 34;
  const availH = h - gridY - 40;
  const rows = Math.max(1, Math.ceil(clusters.length / cols));
  const cardW = (w - pad * 2 - gap * (cols - 1)) / cols;
  const cardH = Math.min(148, (availH - gap * (rows - 1)) / rows);

  clusters.forEach((cl, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = pad + col * (cardW + gap);
    const y = gridY + row * (cardH + gap);

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, cardW, cardH, 10);
    ctx.fillStyle = isLight ? "#ffffff" : "#141824";
    ctx.fill();
    ctx.strokeStyle =
      cl.status === "done"
        ? "rgba(52,211,153,0.45)"
        : cl.status === "active"
          ? "rgba(96,165,250,0.45)"
          : "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Progress bar at top
    const pct = cl.totalN > 0 ? Math.min(1, cl.doneN / cl.totalN) : 0;
    ctx.fillStyle = isLight ? "#e5e9f2" : "#22283a";
    ctx.beginPath();
    ctx.roundRect(x + 10, y + 28, cardW - 20, 4, 2);
    ctx.fill();
    if (pct > 0) {
      ctx.fillStyle = cl.status === "done" ? "#34d399" : "#60a5fa";
      ctx.beginPath();
      ctx.roundRect(x + 10, y + 28, (cardW - 20) * pct, 4, 2);
      ctx.fill();
    }

    ctx.fillStyle = isLight ? "#141821" : "#edf0f7";
    ctx.font = `600 11px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const maxTitleW = Math.max(48, cardW - 48);
    let title = cl.label;
    while (title.length > 4 && ctx.measureText(title).width > maxTitleW) {
      title = `${title.slice(0, -2).trimEnd()}…`;
    }
    ctx.fillText(title, x + 10, y + 16);

    ctx.fillStyle = isLight ? "#6e788d" : "#8b95ad";
    ctx.font = `600 10px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = "right";
    ctx.fillText(`${cl.doneN}/${cl.totalN}`, x + cardW - 10, y + 16);

    // Members inside cluster
    const mCount = Math.max(1, cl.members.length);
    const stepX = (cardW - 20) / mCount;
    const py = y + 72;
    cl.members.forEach((m, mi) => {
      const px = x + 10 + stepX * (mi + 0.5);
      piecePos.set(m.name, { x: px, y: py });
      const piece = resolveMemberPiece(m);
      const isHot = activeMsg?.author === m.name || activeMsg?.mentions.includes(m.name);

      ctx.beginPath();
      ctx.arc(px, py, 16, 0, Math.PI * 2);
      ctx.fillStyle = isHot
        ? isLight
          ? "#e0e7ff"
          : "#252e47"
        : isLight
          ? "#f1f4fa"
          : "#1c2233";
      ctx.fill();
      ctx.strokeStyle = isHot ? "#60a5fa" : STATUS_DOT[m.status];
      ctx.lineWidth = isHot ? 1.8 : 1.0;
      ctx.stroke();

      drawChessPieceGlyph(ctx, piece.kind, px, py, 13, isLight ? "#1e293b" : "#e2e8f4");

      ctx.fillStyle = isLight ? "#334155" : "#cbd5e1";
      ctx.font = `600 9px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.textAlign = "center";
      const nm = m.name.length > 10 ? `${m.name.slice(0, 9)}…` : m.name;
      ctx.fillText(nm, px, py + 26);
    });

    ctx.restore();
  });

  // Animated active message arc
  if (activeMsg) {
    const a = piecePos.get(activeMsg.author);
    const targets = activeMsg.mentions.filter((t) => t !== "all" && piecePos.has(t));
    if (a) {
      for (const tn of targets) {
        const b = piecePos.get(tn);
        if (!b) continue;
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2 - 18;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(mx, my, b.x, b.y);
        ctx.strokeStyle = activeMsg.author === coordinator?.name ? "#e5c07b" : "#60a5fa";
        ctx.lineWidth = 2;
        ctx.stroke();
        const t = pulseT % 1;
        const sx = (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * mx + t * t * b.x;
        const sy = (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * my + t * t * b.y;
        ctx.beginPath();
        ctx.arc(sx, sy, 3.8, 0, Math.PI * 2);
        ctx.fillStyle = "#fef3c7";
        ctx.fill();
        ctx.restore();
      }
    }

    // Bottom caption strip
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = `600 10px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const line = `#${activeMsg.seq} @${activeMsg.author}: ${(activeMsg.text.split("\n")[0] ?? "").slice(0, 64)}`;
    ctx.fillText(line, pad, h - 16);
  }
}

export const SwarmGraphTab: React.FC<SwarmGraphTabProps> = ({
  overview,
  members,
  messages,
  liveByTaskId,
  onJumpToMember,
  onJumpToTask,
  onToast,
}) => {
  const [graphMode, setGraphMode] = useState<"map" | "mentions">("map");
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(true);
  const [showOptions, setShowOptions] = useState(false);
  const [isLive, setIsLive] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [cursorIdx, setCursorIdx] = useState(() => Math.max(0, messages.length - 1));
  const [selectedClusterId, setSelectedClusterId] = useState<string | null>(null);

  const [exporting, setExporting] = useState(false);
  const [gifModal, setGifModal] = useState<{ url: string; bytes: number; frames: number } | null>(null);

  const mapBoxRef = useRef<HTMLDivElement | null>(null);
  const nodeElRefs = useRef<Record<string, HTMLElement | null>>({});
  const [mapSize, setMapSize] = useState({ width: 640, height: 320 });
  const [beams, setBeams] = useState<BeamLine[]>([]);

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

  const memberByName = useMemo(() => new Map(visibleMembers.map((m) => [m.name, m])), [visibleMembers]);
  const coordinator = useMemo(
    () => visibleMembers.find((m) => m.role === "coordinator" || m.name === "coordinator") ?? null,
    [visibleMembers]
  );

  const slicedMessages = useMemo(
    () => (isLive ? messages : messages.slice(0, Math.min(messages.length, cursorIdx + 1))),
    [cursorIdx, isLive, messages]
  );
  const activeMsg = slicedMessages.length > 0 ? slicedMessages[slicedMessages.length - 1]! : null;

  // Which members have already participated by the current replay cursor
  const bornMembers = useMemo(() => {
    if (isLive) return new Set(visibleMembers.map((m) => m.name));
    const set = new Set<string>();
    if (coordinator) set.add(coordinator.name);
    for (const msg of slicedMessages) {
      set.add(msg.author);
      for (const t of msg.mentions) {
        if (memberByName.has(t)) set.add(t);
      }
    }
    return set;
  }, [coordinator, isLive, memberByName, slicedMessages, visibleMembers]);

  const clusters = useMemo<WorkstreamCluster[]>(() => {
    const workers = visibleMembers.filter((m) => m !== coordinator);
    const groups: SwarmViewGroup[] =
      overview.view && overview.view.groups.length > 0
        ? overview.view.groups
        : (() => {
            const buckets = new Map<string, string[]>();
            for (const w of workers) {
              const prefix = w.name.replace(/-\d+$/, "");
              const list = buckets.get(prefix) ?? [];
              list.push(w.name);
              buckets.set(prefix, list);
            }
            return [...buckets.entries()].map(([prefix, names]) => {
              const sts = names.map((n) => memberByName.get(n)?.status);
              const status: SwarmViewGroup["status"] = sts.some((s) => s === "working")
                ? "active"
                : sts.every((s) => s === "waiting" || s === "killed")
                  ? "done"
                  : sts.some((s) => s === "stopped")
                    ? "blocked"
                    : "pending";
              return { id: prefix, label: prefix, members: names, status };
            });
          })();

    const placed = new Set<string>();
    const out: WorkstreamCluster[] = groups.map((g) => {
      const ms = g.members
        .map((n) => memberByName.get(n))
        .filter((x): x is SwarmMember => Boolean(x));
      ms.forEach((m) => placed.add(m.name));
      const steps = (overview.plan?.steps ?? []).filter((s) => s.owner && g.members.includes(s.owner));
      const totalN = steps.length > 0 ? steps.length : Math.max(1, ms.length);
      const doneN =
        steps.length > 0
          ? steps.filter((s) => s.status === "done" || s.status === "skipped").length
          : ms.filter((m) => m.status === "waiting" && m.taskIds.length > 0).length;
      return { id: g.id, label: g.label, status: g.status, members: ms, doneN, totalN };
    });

    const rest = workers.filter((w) => !placed.has(w.name));
    if (rest.length > 0) {
      out.push({
        id: "_other",
        label: "Other",
        status: rest.some((w) => w.status === "working") ? "active" : "done",
        members: rest,
        doneN: rest.filter((w) => w.status === "waiting").length,
        totalN: rest.length,
      });
    }
    return out;
  }, [coordinator, memberByName, overview.plan, overview.view, visibleMembers]);

  const selectedCluster = useMemo(
    () => clusters.find((c) => c.id === selectedClusterId) ?? null,
    [clusters, selectedClusterId]
  );

  // Measure DOM piece positions to draw crisp animated SVG message beams across the Workstream Map
  const computeBeams = () => {
    const box = mapBoxRef.current;
    if (!box) return;
    const br = box.getBoundingClientRect();
    setMapSize({ width: Math.max(200, Math.round(br.width)), height: Math.max(160, Math.round(br.height)) });

    if (!activeMsg) {
      setBeams([]);
      return;
    }
    const fromEl = nodeElRefs.current[activeMsg.author];
    if (!fromEl) {
      setBeams([]);
      return;
    }
    const fr = fromEl.getBoundingClientRect();
    const x1 = fr.left - br.left + fr.width / 2;
    const y1 = fr.top - br.top + fr.height / 2;

    const targetNames = activeMsg.mentions.includes("all") && expandAll
      ? visibleMembers.map((m) => m.name).filter((n) => n !== activeMsg.author)
      : activeMsg.mentions.filter((t) => t !== "all" && t !== activeMsg.author);

    const next: BeamLine[] = [];
    for (const tn of targetNames) {
      const toEl = nodeElRefs.current[tn];
      if (!toEl) continue;
      const tr = toEl.getBoundingClientRect();
      const x2 = tr.left - br.left + tr.width / 2;
      const y2 = tr.top - br.top + tr.height / 2;
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 - Math.min(26, Math.hypot(x2 - x1, y2 - y1) * 0.14);
      next.push({
        key: `${activeMsg.seq}-${activeMsg.author}-${tn}`,
        d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`,
        fromKing: activeMsg.author === coordinator?.name,
        x2,
        y2,
      });
    }
    setBeams(next);
  };

  useLayoutEffect(() => {
    if (graphMode !== "map") return;
    computeBeams();
    const el = mapBoxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => computeBeams());
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeMsg, clusters, expandAll, graphMode, visibleMembers]);

  // Mentions graph layout (compact radial, zero dead margin)
  const { edges, selfPosts, allBroadcasts } = useMemo(
    () => buildEdges(slicedMessages, visibleMembers, expandAll),
    [expandAll, slicedMessages, visibleMembers]
  );

  const mentionNodes = useMemo(() => {
    const w = 520;
    const h = 300;
    const cx = w / 2;
    const cy = h / 2;
    const rx = 185;
    const ry = 104;
    const workers = visibleMembers.filter((m) => m !== coordinator);
    const out: Array<{ member: SwarmMember; x: number; y: number; r: number; isKing: boolean }> = [];
    if (coordinator) {
      out.push({ member: coordinator, x: cx, y: cy, r: 24, isKing: true });
    }
    workers.forEach((m, i) => {
      const ang = -Math.PI / 2 + (i * Math.PI * 2) / Math.max(1, workers.length);
      out.push({
        member: m,
        x: cx + Math.cos(ang) * rx,
        y: cy + Math.sin(ang) * ry,
        r: 18,
        isKing: false,
      });
    });
    return { w, h, nodes: out };
  }, [coordinator, visibleMembers]);

  const mentionByName = useMemo(
    () => new Map(mentionNodes.nodes.map((n) => [n.member.name, n])),
    [mentionNodes.nodes]
  );

  const lastPostByAuthor = useMemo(() => {
    const map = new Map<string, string>();
    for (const msg of messages) {
      const firstLine = (msg.text.split("\n")[0] ?? "")
        .replace(/^(@#?[a-z0-9_-]+[\s,:–—-]*)+/i, "")
        .replace(/^\[(done|checkpoint|stall|quota)\]\s*/i, "")
        .replace(/`([^`]+)`/g, "$1")
        .trim();
      if (firstLine) map.set(msg.author, firstLine);
    }
    return map;
  }, [messages]);

  const handleExportGif = () => {
    if (exporting || messages.length === 0) return;
    setExporting(true);
    try {
      const w = 560;
      const h = 320;
      const off = document.createElement("canvas");
      off.width = w;
      off.height = h;
      const ctx = off.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D context unavailable.");
      const isLight = document.documentElement.dataset.theme === "light";

      const sampleCount = Math.min(18, messages.length);
      const frames: Array<{ rgba: Uint8ClampedArray; delayCs: number }> = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const msgIdx = Math.round((i * (messages.length - 1)) / Math.max(1, sampleCount - 1));
        const subMsg = messages[msgIdx] ?? null;
        renderWorkstreamGifFrame(ctx, w, h, coordinator, clusters, subMsg, (i * 0.28) % 1, isLight);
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

  const totalSteps = overview.plan?.steps.length ?? Math.max(1, visibleMembers.length - 1);
  const doneSteps = overview.plan
    ? overview.plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length
    : overview.counts.doneCount;

  return (
    <div className="swarm-graph-pane">
      {/* Compact 2-row replay toolbar */}
      <div className="graph-player">
        <div className="swarm-col graph-player-inner">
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
                className={graphMode === "map" ? "active" : ""}
                onClick={() => setGraphMode("map")}
              >
                Map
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
              title="Export Workstream Map replay as animated GIF"
            >
              <DownloadIcon size={12} /> {exporting ? "…" : "GIF"}
            </button>
          </div>

          <div className={`collapse-wrap ${showOptions ? "open" : ""}`}>
            <div className="collapse-inner">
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
            </div>
          </div>
        </div>
      </div>

      {/* High-Density Topology Stage (ZERO empty decorative chessboard!) */}
      <div className="graph-stage-scroll">
        <div className="swarm-col">
          <div key={graphMode} className="tab-transition-panel">
            {graphMode === "map" ? (
              <div className="ws-map-wrap" ref={mapBoxRef}>
                {/* Animated SVG Message Beam Overlay */}
                <svg
                  className="ws-beam-svg"
                  viewBox={`0 0 ${mapSize.width} ${mapSize.height}`}
                  aria-hidden="true"
                >
                  {beams.map((b) => (
                    <g key={b.key}>
                      <path
                        d={b.d}
                        className={`ws-beam-path ${b.fromKing ? "from-king" : ""}`}
                      />
                      <circle r="3" className={`ws-beam-orb ${b.fromKing ? "from-king" : ""}`}>
                        <animateMotion
                          dur="1.4s"
                          repeatCount="indefinite"
                          path={b.d}
                          calcMode="spline"
                          keyTimes="0;1"
                          keySplines="0.3 0 0.2 1"
                        />
                      </circle>
                      <circle cx={b.x2} cy={b.y2} r="3" className={`ws-beam-tip ${b.fromKing ? "from-king" : ""}`} />
                    </g>
                  ))}
                </svg>

                {/* Central Command Hub (King) */}
                {coordinator && (
                  <div className="ws-hub-row">
                    <button
                      type="button"
                      ref={(el) => {
                        nodeElRefs.current[coordinator.name] = el;
                      }}
                      className={`ws-hub-card ${activeMsg?.author === coordinator.name ? "is-hot" : ""}`}
                      onClick={() => onJumpToMember(coordinator.name)}
                    >
                      <ChessPieceTile
                        member={{
                          ...coordinator,
                          status: overview.counts.working > 0 ? "working" : coordinator.status,
                        }}
                        size="md"
                        showStatusDot={false}
                      />
                      <div className="ws-hub-body">
                        <div className="ws-hub-top">
                          <span className="team-lead-name mono">@{coordinator.name}</span>
                          <span className="lead-role-tag">Commander</span>
                        </div>
                        <div className="xs muted mono">
                          {doneSteps} of {totalSteps} done · {overview.counts.working} working
                        </div>
                      </div>
                    </button>
                  </div>
                )}

                {/* High-Density Workstream Territory Grid */}
                <div className="ws-cluster-grid">
                  {clusters.map((cl) => {
                    const isSel = selectedClusterId === cl.id;
                    const pct = cl.totalN > 0 ? Math.min(100, Math.round((cl.doneN / cl.totalN) * 100)) : 0;
                    const hasActive = cl.members.some((m) => m.status === "working");
                    const hasStopped = cl.members.some((m) => m.status === "stopped");
                    const tone = hasStopped
                      ? "blocked"
                      : hasActive
                        ? "active"
                        : cl.status === "done"
                          ? "done"
                          : "pending";
                    return (
                      <div
                        key={cl.id}
                        role="button"
                        tabIndex={0}
                        className={`ws-cluster status-${tone} ${isSel ? "selected" : ""}`}
                        onClick={() => setSelectedClusterId((prev) => (prev === cl.id ? null : cl.id))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedClusterId((prev) => (prev === cl.id ? null : cl.id));
                          }
                        }}
                      >
                        <div className="ws-cluster-head">
                          <span className={`ov-thd status-${tone}`} />
                          <span className="ws-cluster-title truncate">{cl.label}</span>
                          <span className="mono muted xs">
                            {cl.doneN}/{cl.totalN}
                          </span>
                        </div>

                        <div className="ws-cluster-bar" aria-hidden="true">
                          <i className={`status-${tone}`} style={{ width: `${pct}%` }} />
                        </div>

                        <div className="ws-cluster-pieces">
                          {cl.members.map((m) => {
                            const isHot =
                              activeMsg?.author === m.name ||
                              activeMsg?.mentions.includes(m.name);
                            const isUnborn = !bornMembers.has(m.name);
                            return (
                              <button
                                key={m.name}
                                type="button"
                                ref={(el) => {
                                  nodeElRefs.current[m.name] = el;
                                }}
                                className={`ws-piece-btn status-${m.status} ${isHot ? "is-hot" : ""} ${isUnborn ? "is-unborn" : ""}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onJumpToMember(m.name);
                                }}
                                title={`@${m.name} · ${m.status}${m.brief ? ` — ${m.brief}` : ""}`}
                              >
                                <ChessPieceTile member={m} size="md" />
                                <span className="ws-piece-name mono">{m.name}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Selected Workstream Detail Card (Swarm .hv-card parity!) */}
                <div className={`collapse-wrap ${selectedCluster ? "open" : ""}`}>
                  <div className="collapse-inner">
                    {selectedCluster && (
                      <div className="ws-detail-card">
                        <div className="ws-detail-head">
                          <span className="strong sm">{selectedCluster.label}</span>
                          <span className="mono muted xs">
                            {selectedCluster.doneN} of {selectedCluster.totalN} done
                          </span>
                          <span className="meta-spacer" />
                          <button
                            type="button"
                            className="icon-btn ghost xs"
                            onClick={() => setSelectedClusterId(null)}
                            aria-label="Close detail"
                          >
                            <CloseIcon size={12} />
                          </button>
                        </div>
                        <div className="ws-detail-list">
                          {selectedCluster.members.map((m) => {
                            const tid = m.currentTaskId ?? m.lastTaskId;
                            const act =
                              (tid && m.status === "working" ? liveByTaskId[tid]?.headline : undefined) ||
                              lastPostByAuthor.get(m.name) ||
                              m.brief ||
                              "";
                            return (
                              <div key={m.name} className="ws-detail-row">
                                <ChessPieceTile member={m} size="sm" />
                                <div className="ws-detail-body">
                                  <div className="ws-detail-top">
                                    <button
                                      type="button"
                                      className="link-btn mono xs strong"
                                      onClick={() => onJumpToMember(m.name)}
                                    >
                                      @{m.name}
                                    </button>
                                    <span className={`member-status-label status-${m.status}`}>
                                      {m.status}
                                    </span>
                                    <span className="meta-spacer" />
                                    {tid && (
                                      <button
                                        type="button"
                                        className="link-btn xs muted inline-flex-gap"
                                        onClick={() => onJumpToTask(tid)}
                                      >
                                        <TerminalIcon size={10} /> Log
                                      </button>
                                    )}
                                  </div>
                                  {act && (
                                    <div
                                      className={`xs truncate ${m.status === "working" ? "live-shimmer-text" : "muted"}`}
                                    >
                                      {act}
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              /* Compact Radial Mentions Graph */
              <div className="mentions-wrap">
                <svg
                  viewBox={`0 0 ${mentionNodes.w} ${mentionNodes.h}`}
                  className="mentions-svg compact-mentions"
                  role="img"
                  aria-label="Swarm mention graph"
                >
                  <defs>
                    <marker
                      id="marsh-arrow"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="5.5"
                      markerHeight="5.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--marsh-text-muted)" />
                    </marker>
                  </defs>
                  {edges.map((edge) => {
                    const a = mentionByName.get(edge.from);
                    const b = mentionByName.get(edge.to);
                    if (!a || !b) return null;
                    const isHot =
                      activeMsg?.author === edge.from &&
                      (activeMsg.mentions.includes(edge.to) ||
                        (edge.viaAll && activeMsg.mentions.includes("all")));
                    const mx = (a.x + b.x) / 2;
                    const my = (a.y + b.y) / 2;
                    const dx = b.x - a.x;
                    const dy = b.y - a.y;
                    const len = Math.hypot(dx, dy) || 1;
                    const cx = mx - (dy / len) * 20;
                    const cy = my + (dx / len) * 20;
                    const endX = b.x - (dx / len) * (b.r + 4);
                    const endY = b.y - (dy / len) * (b.r + 4);
                    const pathD = `M ${a.x} ${a.y} Q ${cx} ${cy} ${endX} ${endY}`;
                    return (
                      <g key={`${edge.from}-${edge.to}-${edge.viaAll ? "a" : "d"}`}>
                        <path
                          d={pathD}
                          fill="none"
                          stroke={
                            isHot
                              ? a.isKing
                                ? "var(--marsh-king)"
                                : "var(--marsh-info)"
                              : "var(--marsh-text-muted)"
                          }
                          strokeOpacity={isHot ? 0.9 : edge.viaAll ? 0.25 : 0.45}
                          strokeDasharray={edge.viaAll ? "4 5" : undefined}
                          strokeWidth={isHot ? 2.2 : Math.min(2.8, 1 + edge.count * 0.35)}
                          markerEnd="url(#marsh-arrow)"
                        />
                        {isHot && (
                          <circle r="3" fill={a.isKing ? "#f5deb3" : "#93c5fd"}>
                            <animateMotion dur="1.3s" repeatCount="indefinite" path={pathD} />
                          </circle>
                        )}
                      </g>
                    );
                  })}
                  {mentionNodes.nodes.map((node) => {
                    const selfCount = selfPosts.get(node.member.name) ?? 0;
                    const bcast = allBroadcasts.get(node.member.name) ?? 0;
                    const piece = resolveMemberPiece(node.member);
                    const iconBox = Math.round(node.r * 1.15);
                    return (
                      <g
                        key={node.member.name}
                        transform={`translate(${node.x},${node.y})`}
                        style={{ cursor: "pointer" }}
                        onClick={() => onJumpToMember(node.member.name)}
                      >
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
                          fill={node.isKing ? "#181620" : "var(--marsh-surface-2)"}
                          stroke={node.isKing ? "var(--marsh-king)" : "var(--marsh-border-strong)"}
                          strokeWidth={node.isKing ? 2 : 1.2}
                        />
                        <g
                          transform={`translate(${-iconBox / 2}, ${-iconBox / 2})`}
                          style={{
                            color: node.isKing
                              ? "var(--marsh-king-bright)"
                              : "var(--marsh-text-primary)",
                          }}
                        >
                          <ChessPieceIcon kind={piece.kind} size={iconBox} />
                        </g>
                        {!node.isKing && (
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
                          fill={node.isKing ? "var(--marsh-king)" : "var(--marsh-text-primary)"}
                          fontSize={node.isKing ? 10 : 9.5}
                          fontWeight={node.isKing ? 700 : 600}
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          {node.member.name.length > 13
                            ? `${node.member.name.slice(0, 12)}…`
                            : node.member.name}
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
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Caption */}
      {activeMsg && (
        <div className="replay-caption">
          <div className="swarm-col replay-caption-inner">
            <span className="mono muted xs">#{activeMsg.seq}</span>
            <span className="mono xs strong">@{activeMsg.author}</span>
            <span className="xs muted mono">#{activeMsg.channel}</span>
            <span className="xs truncate">{activeMsg.text.split("\n")[0]}</span>
            <span className="meta-spacer" />
            <span className="mono muted xs">
              {slicedMessages.length}/{messages.length}
            </span>
          </div>
        </div>
      )}

      {/* GIF Preview Modal */}
      {gifModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Exported GIF">
          <div className="modal-card">
            <div className="modal-head">
              <div>
                <div className="strong">MarshAI Swarm Replay GIF</div>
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
              <img src={gifModal.url} alt="MarshAI Swarm replay GIF" className="gif-preview-img" />
            </div>
            <div className="modal-foot">
              <span className="xs muted">Zero-dependency client-side GIF89a export</span>
              <span className="meta-spacer" />
              <a
                href={gifModal.url}
                download="marshai-swarm-replay.gif"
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
