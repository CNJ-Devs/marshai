import React, { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChessPieceIcon,
  ChessPieceTile,
  drawChessPieceGlyph,
  resolveMemberPiece,
} from "../chess-pieces";
import { RefTile, useRefControls } from "../context-refs";
import { encodeGif89a } from "../gif-encoder";
import {
  aggregateHandoffs,
  buildHandoffTrail,
  computeMentionEdgePath,
  computePortRoutedEdge,
  resolveMessageTargets,
  type NodeBox,
} from "../graph-routing";
import type {
  LegionBoardMessage,
  LegionMember,
  LegionOverview,
  LegionViewGroup,
} from "../types";
import {
  canMarkWorkerWorkstreamDone,
  legionOutcomeChipClass,
  legionOutcomeLabel,
  truthfulProgressPercent,
} from "../utils";
import { DropdownSelect } from "./DropdownSelect";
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
import type { LiveTaskSummaryMap } from "./LegionView";

interface LegionGraphTabProps {
  overview: LegionOverview;
  members: LegionMember[];
  messages: LegionBoardMessage[];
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
  status: LegionViewGroup["status"];
  members: LegionMember[];
  doneN: number;
  totalN: number;
  canBeDone: boolean;
}

interface RenderedBeam {
  key: string;
  from: string;
  to: string;
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  midX: number;
  midY: number;
  tone: "king" | "worker" | "incoming" | "ambient";
  badgeLabel?: string;
  bidirectional?: boolean;
  animated: boolean;
}

const STATUS_DOT: Record<LegionMember["status"], string> = {
  working: "#38bdf8",
  waiting: "#34d399",
  waiting_for_human: "#fbbf24",
  stopped: "#fbbf24",
  killed: "#94a3b8",
};

function buildEdges(
  messages: readonly LegionBoardMessage[],
  members: readonly LegionMember[],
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

/** Offscreen port-routed Workstream Flow renderer for zero-dependency GIF89a export. */
function renderWorkstreamGifFrame(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  coordinator: LegionMember | null,
  clusters: readonly WorkstreamCluster[],
  activeMsg: LegionBoardMessage | null,
  pulseT: number,
  isLight: boolean
): void {
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = isLight ? "#eef1f6" : "#080b11";
  ctx.fillRect(0, 0, w, h);

  const pad = 16;
  const hubH = 52;
  const hubW = Math.min(260, w - pad * 2);
  const hubX = (w - hubW) / 2;
  const hubY = pad;

  const pieceTopPort = new Map<string, { x: number; y: number }>();
  const pieceBotPort = new Map<string, { x: number; y: number }>();

  // Command Hub (King)
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(hubX, hubY, hubW, hubH, 10);
  ctx.fillStyle = isLight ? "#1b1724" : "#15121d";
  ctx.fill();
  ctx.strokeStyle = isLight ? "#9a6708" : "#f0c46b";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const kingCx = hubX + 26;
  const kingCy = hubY + hubH / 2;
  drawChessPieceGlyph(ctx, "king", kingCx, kingCy, 16, "#fce4a8");
  if (coordinator) {
    pieceTopPort.set(coordinator.name, { x: hubX + hubW / 2, y: hubY });
    pieceBotPort.set(coordinator.name, { x: hubX + hubW / 2, y: hubY + hubH });
  }

  ctx.fillStyle = "#fce4a8";
  ctx.font = `700 12px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(`@${coordinator?.name ?? "coordinator"}`, hubX + 50, hubY + 19);
  ctx.fillStyle = "rgba(252,228,168,0.82)";
  ctx.font = `500 10px -apple-system, BlinkMacSystemFont, sans-serif`;
  ctx.fillText("Commander · Handoff Flow", hubX + 50, hubY + 35);
  ctx.restore();

  // Workstream clusters grid
  const cols = Math.min(3, Math.max(1, clusters.length));
  const gap = 12;
  const gridY = hubY + hubH + 34;
  const availH = h - gridY - 38;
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
    ctx.fillStyle = isLight ? "#ffffff" : "#111622";
    ctx.fill();
    ctx.strokeStyle =
      cl.status === "done"
        ? isLight
          ? "rgba(4,120,87,0.35)"
          : "rgba(52,211,153,0.45)"
        : cl.status === "active"
          ? isLight
            ? "rgba(2,132,199,0.4)"
            : "rgba(56,189,248,0.45)"
          : isLight
            ? "rgba(15,23,42,0.12)"
            : "rgba(148,163,184,0.18)";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    const pct = cl.totalN > 0 ? Math.min(1, cl.doneN / cl.totalN) : 0;
    ctx.fillStyle = isLight ? "#e4e9f2" : "#1f293d";
    ctx.beginPath();
    ctx.roundRect(x + 10, y + 28, cardW - 20, 4, 2);
    ctx.fill();
    if (pct > 0) {
      ctx.fillStyle = cl.status === "done" ? "#10b981" : "#38bdf8";
      ctx.beginPath();
      ctx.roundRect(x + 10, y + 28, (cardW - 20) * pct, 4, 2);
      ctx.fill();
    }

    ctx.fillStyle = isLight ? "#0f172a" : "#f4f7fc";
    ctx.font = `600 11px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const maxTitleW = Math.max(48, cardW - 48);
    let title = cl.label;
    while (title.length > 4 && ctx.measureText(title).width > maxTitleW) {
      title = `${title.slice(0, -2).trimEnd()}…`;
    }
    ctx.fillText(title, x + 10, y + 16);

    ctx.fillStyle = isLight ? "#526077" : "#93a3bd";
    ctx.font = `600 10px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = "right";
    ctx.fillText(`${cl.doneN}/${cl.totalN}`, x + cardW - 10, y + 16);

    const mCount = Math.max(1, cl.members.length);
    const stepX = (cardW - 20) / mCount;
    const py = y + 72;
    cl.members.forEach((m, mi) => {
      const px = x + 10 + stepX * (mi + 0.5);
      pieceTopPort.set(m.name, { x: px, y: py - 17 });
      pieceBotPort.set(m.name, { x: px, y: py + 17 });
      const piece = resolveMemberPiece(m);
      const isHot = activeMsg?.author === m.name || activeMsg?.mentions.includes(m.name);

      ctx.beginPath();
      ctx.arc(px, py, 16, 0, Math.PI * 2);
      ctx.fillStyle = isHot
        ? isLight
          ? "#e0f2fe"
          : "#1d354f"
        : isLight
          ? "#eef2f8"
          : "#1a2233";
      ctx.fill();
      ctx.strokeStyle = isHot ? "#38bdf8" : STATUS_DOT[m.status];
      ctx.lineWidth = isHot ? 1.8 : 1.1;
      ctx.stroke();

      drawChessPieceGlyph(ctx, piece.kind, px, py, 13, isLight ? "#0f172a" : "#f1f5f9");

      ctx.fillStyle = isLight ? "#1e293b" : "#dce5f4";
      ctx.font = `600 9px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.textAlign = "center";
      const nm = m.name.length > 10 ? `${m.name.slice(0, 9)}…` : m.name;
      ctx.fillText(nm, px, py + 26);
    });

    ctx.restore();
  });

  // Port-anchored cubic Bezier beam for active message (reusing resolveMessageTargets!)
  if (activeMsg) {
    const isFromKing = activeMsg.author === coordinator?.name;
    const a = isFromKing ? pieceBotPort.get(activeMsg.author) : pieceTopPort.get(activeMsg.author);
    const knownPortNames = new Set(pieceTopPort.keys());
    const targets = resolveMessageTargets(activeMsg, knownPortNames, true).map((t) => t.target);
    if (a) {
      for (const tn of targets) {
        const b = tn === coordinator?.name ? pieceBotPort.get(tn) : pieceTopPort.get(tn);
        if (!b) continue;
        const span = Math.max(24, Math.abs(b.y - a.y) * 0.5);
        const c1y = isFromKing ? a.y + span : a.y - span;
        const c2y = tn === coordinator?.name ? b.y + span : b.y - span;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.bezierCurveTo(a.x, c1y, b.x, c2y, b.x, b.y);
        ctx.strokeStyle = isFromKing ? (isLight ? "#9a6708" : "#f0c46b") : (isLight ? "#0284c7" : "#38bdf8");
        ctx.lineWidth = 2.2;
        ctx.stroke();

        const t = pulseT % 1;
        const mt = 1 - t;
        const sx =
          mt * mt * mt * a.x +
          3 * mt * mt * t * a.x +
          3 * mt * t * t * b.x +
          t * t * t * b.x;
        const sy =
          mt * mt * mt * a.y +
          3 * mt * mt * t * c1y +
          3 * mt * t * t * c2y +
          t * t * t * b.y;
        ctx.beginPath();
        ctx.arc(sx, sy, 4, 0, Math.PI * 2);
        ctx.fillStyle = isFromKing ? "#fef3c7" : "#bae6fd";
        ctx.fill();
        ctx.restore();
      }
    }

    ctx.fillStyle = isLight ? "#334155" : "#c1cde0";
    ctx.font = `600 10px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const line = `#${activeMsg.seq} @${activeMsg.author}: ${(activeMsg.text.split("\n")[0] ?? "").slice(0, 62)}`;
    ctx.fillText(line, pad, h - 16);
  }
}

export const LegionGraphTab: React.FC<LegionGraphTabProps> = ({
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
  const [showAmbientTrails, setShowAmbientTrails] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const [isLive, setIsLive] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [cursorIdx, setCursorIdx] = useState(() => Math.max(0, messages.length - 1));
  const [selectedClusterId, setSelectedClusterId] = useState<string | null>(null);

  // Interactive spotlight focus (hover or pinned click on any piece or Commander)
  const [hoveredMember, setHoveredMember] = useState<string | null>(null);
  const [pinnedMember, setPinnedMember] = useState<string | null>(null);
  const refControls = useRefControls();

  const [exporting, setExporting] = useState(false);
  const [gifModal, setGifModal] = useState<{ url: string; bytes: number; frames: number } | null>(null);

  const mapBoxRef = useRef<HTMLDivElement | null>(null);
  const clusterGridRef = useRef<HTMLDivElement | null>(null);
  const nodeElRefs = useRef<Record<string, HTMLElement | null>>({});
  const [beams, setBeams] = useState<RenderedBeam[]>([]);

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

  const gifCloseBtnRef = useRef<HTMLButtonElement>(null);
  const gifOpen = Boolean(gifModal);

  useEffect(() => {
    if (!gifOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    gifCloseBtnRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        setGifModal(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      const validOpener =
        opener &&
        opener !== document.body &&
        opener !== document.documentElement &&
        opener.isConnected &&
        !opener.hasAttribute("disabled") &&
        !opener.closest("[inert]");
      if (validOpener) opener.focus();
    };
  }, [gifOpen]);

  useEffect(() => {
    return () => {
      if (gifModal?.url) URL.revokeObjectURL(gifModal.url);
    };
  }, [gifModal]);

  useEffect(() => {
    if (!pinnedMember) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setPinnedMember(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pinnedMember]);

  const visibleMembers = useMemo(
    () =>
      hideInactive
        ? members.filter((m) => m.status !== "killed" && m.status !== "stopped")
        : members,
    [hideInactive, members]
  );

  const memberByName = useMemo(() => new Map(visibleMembers.map((m) => [m.name, m])), [visibleMembers]);
  const knownNames = useMemo(() => new Set(visibleMembers.map((m) => m.name)), [visibleMembers]);
  const coordinator = useMemo(
    () => visibleMembers.find((m) => m.role === "coordinator" || m.name === "coordinator") ?? null,
    [visibleMembers]
  );

  const focusMember = useMemo(() => {
    const candidate = hoveredMember ?? pinnedMember;
    return candidate && knownNames.has(candidate) ? candidate : null;
  }, [hoveredMember, knownNames, pinnedMember]);
  const traced = pinnedMember && pinnedMember === focusMember ? memberByName.get(pinnedMember) : null;
  const handoffPin = traced && refControls(traced);

  const slicedMessages = useMemo(
    () => (isLive ? messages : messages.slice(0, Math.min(messages.length, cursorIdx + 1))),
    [cursorIdx, isLive, messages]
  );
  const activeMsg = slicedMessages.length > 0 ? slicedMessages[slicedMessages.length - 1]! : null;

  const aggregatedHandoffs = useMemo(
    () => aggregateHandoffs(slicedMessages, knownNames, expandAll),
    [expandAll, knownNames, slicedMessages]
  );

  const spotlightNeighbors = useMemo(() => {
    if (!focusMember) return null;
    const set = new Set<string>([focusMember]);
    for (const h of aggregatedHandoffs) {
      if (h.from === focusMember) set.add(h.to);
      if (h.to === focusMember) set.add(h.from);
    }
    return set;
  }, [aggregatedHandoffs, focusMember]);

  const handoffTrail = useMemo(
    () => buildHandoffTrail(slicedMessages, knownNames, focusMember, expandAll, 4),
    [expandAll, focusMember, knownNames, slicedMessages]
  );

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

  const finished = overview.legion?.status === "finished";
  const allowWorkerDone = canMarkWorkerWorkstreamDone(overview.legion, overview.plan);

  const clusters = useMemo<WorkstreamCluster[]>(() => {
    const workers = visibleMembers.filter((m) => m !== coordinator);
    const groups: LegionViewGroup[] =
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
              const status: LegionViewGroup["status"] = sts.some((s) => s === "working")
                ? "active"
                : sts.every((s) => s === "waiting" || s === "killed")
                  ? "done"
                  : sts.some((s) => s === "stopped" || s === "waiting_for_human")
                    ? "blocked"
                    : "pending";
              return { id: prefix, label: prefix, members: names, status };
            });
          })();

    const placed = new Set<string>();
    const out: WorkstreamCluster[] = groups.map((g) => {
      const ms = g.members
        .map((n) => memberByName.get(n))
        .filter((x): x is LegionMember => Boolean(x));
      ms.forEach((m) => placed.add(m.name));
      const steps = (overview.plan?.steps ?? []).filter((s) => s.owner && g.members.includes(s.owner));
      const totalN = steps.length > 0 ? steps.length : Math.max(1, ms.length);
      const doneN =
        steps.length > 0
          ? steps.filter((s) => s.status === "done" || s.status === "skipped").length
          : ms.filter((m) => m.status === "waiting" && m.taskIds.length > 0).length;
      const canBeDone = steps.length > 0 || allowWorkerDone;
      const status: LegionViewGroup["status"] = finished
        ? canBeDone && totalN > 0 && doneN >= totalN
          ? "done"
          : "pending"
        : g.status;
      return { id: g.id, label: g.label, status, members: ms, doneN, totalN, canBeDone };
    });

    const rest = workers.filter((w) => !placed.has(w.name));
    if (rest.length > 0) {
      const doneN = rest.filter((w) => w.status === "waiting" && w.taskIds.length > 0).length;
      const totalN = rest.length;
      out.push({
        id: "_other",
        label: "Other",
        status: finished
          ? allowWorkerDone && doneN >= totalN
            ? "done"
            : "pending"
          : rest.some((w) => w.status === "working")
            ? "active"
            : doneN >= totalN
              ? "done"
              : "pending",
        members: rest,
        doneN,
        totalN,
        canBeDone: allowWorkerDone,
      });
    }
    return out;
  }, [allowWorkerDone, coordinator, finished, memberByName, overview.plan, overview.view, visibleMembers]);

  const selectedCluster = useMemo(
    () => clusters.find((c) => c.id === selectedClusterId) ?? null,
    [clusters, selectedClusterId]
  );

  const computeBeams = useEffectEvent(() => {
    const box = mapBoxRef.current;
    if (!box) return;
    const br = box.getBoundingClientRect();

    const boxOf = (name: string): NodeBox | null => {
      const el = nodeElRefs.current[name];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: r.left - br.left,
        top: r.top - br.top,
        width: r.width,
        height: r.height,
      };
    };

    const gridRect = clusterGridRef.current?.getBoundingClientRect();
    const hubBox = coordinator ? boxOf(coordinator.name) : null;
    // Empty horizontal corridor strictly between Commander Hub bottom and Cluster Grid top
    const upperCorridorY =
      hubBox && gridRect
        ? (hubBox.top + hubBox.height + (gridRect.top - br.top)) / 2
        : undefined;
    // Empty lower bus strictly between Cluster Grid bottom and Handoffs card top
    const lowerBusY = gridRect ? gridRect.bottom - br.top + 18 : undefined;

    const next: RenderedBeam[] = [];

    if (focusMember) {
      // Spotlight mode: collapse opposing bidirectional pairs into ONE clean dual-arrow edge (zero line stacking!)
      const related = aggregatedHandoffs.filter(
        (h) => h.from === focusMember || h.to === focusMember
      );
      const pairMap = new Map<
        string,
        {
          peer: string;
          outCount: number;
          inCount: number;
        }
      >();
      for (const h of related) {
        const peer = h.from === focusMember ? h.to : h.from;
        const entry = pairMap.get(peer) ?? { peer, outCount: 0, inCount: 0 };
        if (h.from === focusMember) entry.outCount += h.count;
        else entry.inCount += h.count;
        pairMap.set(peer, entry);
      }

      const pairs = [...pairMap.values()];
      pairs.forEach((p, idx) => {
        const isBidirectional = p.outCount > 0 && p.inCount > 0;
        const fromName = p.outCount > 0 ? focusMember : p.peer;
        const toName = p.outCount > 0 ? p.peer : focusMember;
        const fromBox = boxOf(fromName);
        const toBox = boxOf(toName);
        if (!fromBox || !toBox) return;
        const lane = pairs.length > 1 ? (idx - (pairs.length - 1) / 2) * 5 : 0;
        const geom = computePortRoutedEdge(fromBox, toBox, {
          fromIsHub: fromName === coordinator?.name,
          toIsHub: toName === coordinator?.name,
          laneOffset: lane,
          containerWidth: br.width,
          upperCorridorY,
          lowerBusY,
        });
        const tone: RenderedBeam["tone"] = isBidirectional
          ? fromName === coordinator?.name || toName === coordinator?.name
            ? "king"
            : "worker"
          : toName === focusMember
            ? "incoming"
            : fromName === coordinator?.name
              ? "king"
              : "worker";
        const badgeLabel = isBidirectional
          ? `${p.outCount}⇄${p.inCount}`
          : Math.max(p.outCount, p.inCount) > 1
            ? `×${Math.max(p.outCount, p.inCount)}`
            : undefined;
        next.push({
          key: `spot-${fromName}-${toName}`,
          from: fromName,
          to: toName,
          ...geom,
          tone,
          badgeLabel,
          bidirectional: isBidirectional,
          animated: true,
        });
      });
      setBeams(next);
      return;
    }

    // Default live/replay mode: optional subtle ambient topology trails + bold active message beam(s)
    const activePairs = new Set<string>();
    const activeTargets = activeMsg
      ? resolveMessageTargets(activeMsg, knownNames, expandAll)
      : [];

    if (activeMsg) {
      activeTargets.forEach(({ target }) => {
        activePairs.add(`${activeMsg.author}->${target}`);
      });
    }

    if (showAmbientTrails) {
      for (const h of aggregatedHandoffs) {
        if (h.viaAll) continue;
        if (activePairs.has(`${h.from}->${h.to}`)) continue;
        const fromBox = boxOf(h.from);
        const toBox = boxOf(h.to);
        if (!fromBox || !toBox) continue;
        const geom = computePortRoutedEdge(fromBox, toBox, {
          fromIsHub: h.from === coordinator?.name,
          toIsHub: h.to === coordinator?.name,
          containerWidth: br.width,
          upperCorridorY,
          lowerBusY,
        });
        next.push({
          key: `amb-${h.from}-${h.to}`,
          from: h.from,
          to: h.to,
          ...geom,
          tone: "ambient",
          animated: false,
        });
      }
    }

    if (activeMsg && activeTargets.length > 0) {
      const fromBox = boxOf(activeMsg.author);
      if (fromBox) {
        activeTargets.forEach(({ target }, idx) => {
          const toBox = boxOf(target);
          if (!toBox) return;
          const lane =
            activeTargets.length > 1 ? (idx - (activeTargets.length - 1) / 2) * 6 : 0;
          const geom = computePortRoutedEdge(fromBox, toBox, {
            fromIsHub: activeMsg.author === coordinator?.name,
            toIsHub: target === coordinator?.name,
            laneOffset: lane,
            containerWidth: br.width,
            upperCorridorY,
            lowerBusY,
          });
          const summary = aggregatedHandoffs.find(
            (h) => h.from === activeMsg.author && h.to === target
          );
          next.push({
            key: `act-${activeMsg.seq}-${activeMsg.author}-${target}`,
            from: activeMsg.author,
            to: target,
            ...geom,
            tone: activeMsg.author === coordinator?.name ? "king" : "worker",
            badgeLabel: summary && summary.count > 1 ? `×${summary.count}` : undefined,
            animated: true,
          });
        });
      }
    }

    setBeams(next);
  });

  useLayoutEffect(() => {
    if (graphMode === "map") computeBeams();
  }, [activeMsg, aggregatedHandoffs, clusters, expandAll, focusMember, graphMode, showAmbientTrails, visibleMembers]);

  // Re-observing on every focus change would trigger a second measurement even at the same size.
  useLayoutEffect(() => {
    const el = mapBoxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => computeBeams());
    ro.observe(el);
    return () => ro.disconnect();
  }, [graphMode]);

  // Mentions graph layout (compact radial with hover spotlight)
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
    const out: Array<{ member: LegionMember; x: number; y: number; r: number; isKing: boolean }> = [];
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

  const jumpToSeq = (seq: number) => {
    const idx = messages.findIndex((m) => m.seq === seq);
    if (idx < 0) return;
    setIsLive(false);
    setPlaying(false);
    setCursorIdx(idx);
  };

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

  const hasPlanSteps = Boolean(overview.plan && overview.plan.steps.length > 0);
  const totalSteps = hasPlanSteps
    ? overview.plan!.steps.length
    : Math.max(1, visibleMembers.length - (coordinator ? 1 : 0));
  const doneSteps = hasPlanSteps
    ? overview.plan!.steps.filter((s) => s.status === "done" || s.status === "skipped").length
    : overview.counts.doneCount;

  const togglePinMember = (name: string) => {
    setPinnedMember((prev) => (prev === name ? null : name));
  };

  return (
    <div className="legion-graph-pane">
      {/* Compact 2-row replay toolbar */}
      <div className="graph-player">
        <div className="legion-col graph-player-inner">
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
                Flow Map
              </button>
              <button
                type="button"
                className={graphMode === "mentions" ? "active" : ""}
                onClick={() => setGraphMode("mentions")}
              >
                Mentions
              </button>
            </div>

            <DropdownSelect
              className="xs compact-select"
              value={String(speed)}
              onChange={(next) => setSpeed(Number(next))}
              ariaLabel="Replay speed"
              options={["0.5", "1", "2", "4"].map((rate) => ({ value: rate, label: `${rate}×` }))}
            />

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
              title="Export Flow Map replay as animated GIF"
            >
              <DownloadIcon size={12} /> {exporting ? "…" : "GIF"}
            </button>
          </div>

          <div className={`collapse-wrap ${showOptions ? "open" : ""}`} inert={!showOptions}>
            <div className="collapse-inner">
              <div className="player-options-row">
                <label className="inline-toggle xs">
                  <input
                    type="checkbox"
                    checked={showAmbientTrails}
                    onChange={(e) => setShowAmbientTrails(e.target.checked)}
                  />
                  <span>Show trails</span>
                </label>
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

      {/* Port-Anchored Interactive Flow Topology */}
      <div className="graph-stage-scroll">
        <div className="legion-col">
          {/* Concise semantic legend so connector colors & interactions are instantly clear */}
          <div className="flow-legend xs">
            <span className="flow-legend-item">
              <i className="leg-swatch is-king" /> Dispatch
            </span>
            <span className="flow-legend-item">
              <i className="leg-swatch is-worker" /> Handoff
            </span>
            <span className="flow-legend-item">
              <i className="leg-swatch is-in" /> Incoming
            </span>
            <span
              className="flow-legend-hint truncate"
              title={focusMember ? `@${focusMember}` : undefined}
            >
              {focusMember ? `Tracing @${focusMember}` : "Hover or click piece to trace"}
            </span>
          </div>

          <div key={graphMode} className="tab-transition-panel">
            {graphMode === "map" ? (
              <div className="ws-map-wrap" ref={mapBoxRef}>
                {/* A rounded viewBox would rescale ports measured in fractional CSS pixels. */}
                <svg className="ws-beam-svg" aria-hidden="true">
                  <defs>
                    <marker
                      id="beam-arr-king"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="5.5"
                      markerHeight="5.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="var(--marsh-king)" />
                    </marker>
                    <marker
                      id="beam-arr-worker"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="5.5"
                      markerHeight="5.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="var(--marsh-accent)" />
                    </marker>
                    <marker
                      id="beam-arr-incoming"
                      viewBox="0 0 10 10"
                      refX="8"
                      refY="5"
                      markerWidth="5.5"
                      markerHeight="5.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="var(--marsh-ok)" />
                    </marker>
                  </defs>
                  {beams.map((b) => {
                    const markerId =
                      b.tone === "king"
                        ? "url(#beam-arr-king)"
                        : b.tone === "incoming"
                          ? "url(#beam-arr-incoming)"
                          : b.tone === "worker"
                            ? "url(#beam-arr-worker)"
                            : undefined;
                    const badgeW = b.badgeLabel ? Math.max(22, b.badgeLabel.length * 7 + 10) : 22;
                    return (
                      <g key={b.key}>
                        <path
                          d={b.d}
                          className={`ws-beam-path tone-${b.tone}`}
                          markerStart={b.bidirectional ? markerId : undefined}
                          markerEnd={markerId}
                        />
                        {b.tone !== "ambient" && !b.bidirectional && (
                          <circle cx={b.x1} cy={b.y1} r="2.6" className={`ws-beam-port tone-${b.tone}`} />
                        )}
                        {b.animated && (
                          <circle r="3" className={`ws-beam-orb tone-${b.tone}`}>
                            <animateMotion
                              dur="1.5s"
                              repeatCount="indefinite"
                              path={b.d}
                              calcMode="spline"
                              keyTimes="0;1"
                              keySplines="0.3 0 0.2 1"
                            />
                          </circle>
                        )}
                        {b.badgeLabel && b.tone !== "ambient" && (
                          <g transform={`translate(${b.midX.toFixed(1)}, ${b.midY.toFixed(1)})`}>
                            <rect
                              x={-badgeW / 2}
                              y="-8"
                              width={badgeW}
                              height="16"
                              rx="8"
                              className={`ws-beam-badge-bg tone-${b.tone}`}
                            />
                            <text
                              textAnchor="middle"
                              dominantBaseline="central"
                              className="ws-beam-badge-txt"
                            >
                              {b.badgeLabel}
                            </text>
                          </g>
                        )}
                      </g>
                    );
                  })}
                </svg>

                {/* Central Command Hub (King) */}
                {coordinator && (
                  <div className="ws-hub-row">
                    <RefTile
                      member={coordinator}
                      type="button"
                      ref={(el) => {
                        nodeElRefs.current[coordinator.name] = el;
                      }}
                      className={`ws-hub-card ${activeMsg?.author === coordinator.name ? "is-hot" : ""} ${focusMember === coordinator.name ? "is-spotlight" : ""} ${spotlightNeighbors && !spotlightNeighbors.has(coordinator.name) ? "is-dimmed" : ""}`}
                      onMouseEnter={() => setHoveredMember(coordinator.name)}
                      onMouseLeave={() => setHoveredMember(null)}
                      onClick={() => togglePinMember(coordinator.name)}
                      onDoubleClick={() => onJumpToMember(coordinator.name)}
                      title="Click to trace Commander dispatches · Double-click to open Members"
                    >
                      <ChessPieceTile
                        member={{
                          ...coordinator,
                          status: !finished && overview.counts.working > 0 ? "working" : coordinator.status,
                        }}
                        size="md"
                        showStatusDot={false}
                      />
                      <div className="ws-hub-body">
                        <div className="ws-hub-top">
                          <span className="team-lead-name mono">@{coordinator.name}</span>
                          <span className="lead-role-tag">Commander</span>
                          {finished && overview.legion && (
                            <span className={legionOutcomeChipClass(overview.legion.status, overview.legion.outcome)}>
                              {legionOutcomeLabel(overview.legion.status, overview.legion.outcome)}
                            </span>
                          )}
                        </div>
                        <div className="xs muted mono">
                          {hasPlanSteps
                            ? `${doneSteps} of ${totalSteps} done`
                            : finished && typeof overview.progressPct === "number"
                              ? `${overview.progressPct}%`
                              : `${doneSteps} of ${totalSteps} done`}
                          {!finished && ` · ${overview.counts.working} working`}
                        </div>
                      </div>
                    </RefTile>
                  </div>
                )}

                {/* High-Density Workstream Territory Grid */}
                <div className="ws-cluster-grid" ref={clusterGridRef}>
                  {clusters.map((cl) => {
                    const isSel = selectedClusterId === cl.id;
                    const pct =
                      finished && !cl.canBeDone
                        ? 0
                        : truthfulProgressPercent(cl.doneN, cl.totalN);
                    const hasActive = cl.members.some((m) => m.status === "working");
                    const hasStopped = cl.members.some((m) => m.status === "stopped" || m.status === "waiting_for_human");
                    const tone = finished
                      ? cl.canBeDone && cl.totalN > 0 && cl.doneN >= cl.totalN
                        ? "done"
                        : "pending"
                      : hasStopped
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
                          if (e.target !== e.currentTarget) return;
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
                            const isSpot = focusMember === m.name;
                            const isDim = Boolean(
                              spotlightNeighbors && !spotlightNeighbors.has(m.name)
                            );
                            return (
                              <RefTile
                                key={m.name}
                                member={m}
                                type="button"
                                ref={(el) => {
                                  nodeElRefs.current[m.name] = el;
                                }}
                                className={`ws-piece-btn status-${m.status} ${isHot ? "is-hot" : ""} ${isSpot ? "is-spotlight" : ""} ${isDim ? "is-dimmed" : ""} ${isUnborn ? "is-unborn" : ""}`}
                                onMouseEnter={() => setHoveredMember(m.name)}
                                onMouseLeave={() => setHoveredMember(null)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  togglePinMember(m.name);
                                }}
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
                                  onJumpToMember(m.name);
                                }}
                                aria-pressed={pinnedMember === m.name}
                                title={`Click to trace @${m.name} handoffs · Double-click to inspect`}
                              >
                                <ChessPieceTile member={m} size="md" />
                                <span className="ws-piece-name mono">{m.name}</span>
                              </RefTile>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="ws-handoff-strip">
                  <div className="ws-handoff-head xs" {...handoffPin?.events}>
                    <span
                      className="strong truncate"
                      title={focusMember ? `@${focusMember}` : undefined}
                    >
                      {focusMember ? `Handoffs · @${focusMember}` : "Recent Handoffs"}
                    </span>
                    {handoffPin?.button}
                    {focusMember && (
                      <button
                        type="button"
                        className="link-btn"
                        aria-label={`Inspect @${focusMember}`}
                        onClick={() => onJumpToMember(focusMember)}
                      >
                        Inspect →
                      </button>
                    )}
                    {pinnedMember && (
                      <button
                        type="button"
                        className="link-btn muted"
                        onClick={() => setPinnedMember(null)}
                        title="Clear the handoff trace"
                      >
                        Clear pin
                      </button>
                    )}
                  </div>
                  <div className="ws-handoff-list">
                    {handoffTrail.length === 0 && (
                      <span className="ws-handoff-empty xs muted">
                        {focusMember ? "No handoffs for this member." : "No handoffs yet."}
                      </span>
                    )}
                    {handoffTrail.map((item) => (
                      <button
                        key={`${item.seq}-${item.from}-${item.to}`}
                        type="button"
                        className={`ws-handoff-row dir-${item.direction} ${activeMsg?.seq === item.seq ? "is-current" : ""}`}
                        onClick={() => jumpToSeq(item.seq)}
                        title="Click to jump replay to this handoff"
                      >
                        <span className="mono muted xs">#{item.seq}</span>
                        <span
                          className="ws-handoff-route mono xs truncate"
                          title={`@${item.from} → @${item.to}`}
                        >
                          @{item.from} → @{item.to}
                        </span>
                        <span className="ws-handoff-msg xs truncate">{item.text}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Selected Workstream Detail Card */}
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
                                    {m.executor && (
                                      <span className="deck-exec-pill mono">{m.executor}</span>
                                    )}
                                    <span className={`member-status-label status-${m.status}`}>
                                      {m.status.replaceAll("_", " ")}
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
              /* Compact Radial Mentions Graph with Interactive Hover Spotlight */
              <div className="mentions-wrap">
                <svg
                  viewBox={`0 0 ${mentionNodes.w} ${mentionNodes.h}`}
                  className="mentions-svg compact-mentions"
                  role="group"
                  aria-label="Legion mention graph"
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
                    const hasReverse = edges.some(
                      (other) => other.from === edge.to && other.to === edge.from
                    );
                    const isFocusEdge =
                      focusMember !== null &&
                      (edge.from === focusMember || edge.to === focusMember);
                    const isHot =
                      isFocusEdge ||
                      (activeMsg?.author === edge.from &&
                        (activeMsg.mentions.includes(edge.to) ||
                          (edge.viaAll && activeMsg.mentions.includes("all"))));
                    const isDim = focusMember !== null && !isFocusEdge;
                    const geom = computeMentionEdgePath(
                      { name: a.member.name, x: a.x, y: a.y, r: a.r },
                      { name: b.member.name, x: b.x, y: b.y, r: b.r },
                      {
                        hasReverse,
                        obstacles: mentionNodes.nodes.map((n) => ({
                          name: n.member.name,
                          x: n.x,
                          y: n.y,
                          r: n.r,
                        })),
                      }
                    );
                    const strokeColor =
                      isFocusEdge && edge.to === focusMember
                        ? "var(--marsh-ok)"
                        : isHot
                          ? a.isKing
                            ? "var(--marsh-king)"
                            : "var(--marsh-accent)"
                          : "var(--marsh-text-muted)";
                    return (
                      <g key={`${edge.from}-${edge.to}-${edge.viaAll ? "a" : "d"}`}>
                        <path
                          d={geom.d}
                          fill="none"
                          stroke={strokeColor}
                          strokeOpacity={isDim ? 0.1 : isHot ? 0.94 : edge.viaAll ? 0.25 : 0.48}
                          strokeDasharray={edge.viaAll ? "4 5" : undefined}
                          strokeWidth={isHot ? 2.2 : Math.min(2.6, 1 + edge.count * 0.35)}
                          markerEnd="url(#marsh-arrow)"
                        />
                        {isHot && !isDim && (
                          <circle r="3" fill={a.isKing ? "#fce4a8" : "#bae6fd"} className="ws-beam-orb">
                            <animateMotion dur="1.35s" repeatCount="indefinite" path={geom.d} />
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
                    const isDim = Boolean(
                      spotlightNeighbors && !spotlightNeighbors.has(node.member.name)
                    );
                    const labelAbove = !node.isKing && node.y < mentionNodes.h / 2 - 24;
                    return (
                      <g
                        key={node.member.name}
                        {...refControls(node.member).events}
                        role="button"
                        tabIndex={0}
                        aria-label={`Trace handoffs for @${node.member.name}`}
                        aria-pressed={pinnedMember === node.member.name}
                        transform={`translate(${node.x},${node.y})`}
                        style={{ cursor: "pointer", opacity: isDim ? 0.3 : 1, transition: "opacity 0.16s ease" }}
                        onMouseEnter={() => setHoveredMember(node.member.name)}
                        onMouseLeave={() => setHoveredMember(null)}
                        onClick={() => togglePinMember(node.member.name)}
                        onDoubleClick={() => onJumpToMember(node.member.name)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            togglePinMember(node.member.name);
                          }
                        }}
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
                          fill={node.isKing ? "#171420" : "var(--marsh-surface-2)"}
                          stroke={
                            focusMember === node.member.name
                              ? "var(--marsh-accent)"
                              : node.isKing
                                ? "var(--marsh-king)"
                                : "var(--marsh-border-strong)"
                          }
                          strokeWidth={focusMember === node.member.name || node.isKing ? 2.2 : 1.3}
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
                          y={labelAbove ? -node.r - 8 : node.r + 13}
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
                            y={labelAbove ? -node.r - 20 : -node.r - 6}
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
                  {mentionNodes.nodes.map(({ member, x, y, r }) => (
                    <foreignObject key={member.name} x={x + r + 1} y={y - 10} width={20} height={20}>
                      {refControls(member).button}
                    </foreignObject>
                  ))}
                </svg>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Caption */}
      {activeMsg ? (
        <div className="replay-caption">
          <div className="legion-col replay-caption-inner">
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
      ) : (
        <div className="replay-caption">
          <div className="legion-col replay-caption-inner">
            <span className="xs muted">
              No board handoffs yet — message paths and replay timeline will appear as members collaborate.
            </span>
          </div>
        </div>
      )}

      {/* GIF Preview Modal */}
      {gifModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Exported GIF"
          onClick={(e) => {
            if (e.target === e.currentTarget) setGifModal(null);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              setGifModal(null);
            }
          }}
        >
          <div className="modal-card">
            <div className="modal-head">
              <div>
                <div className="strong">MarshAI Legion Replay GIF</div>
                <div className="xs muted mono">
                  {gifModal.frames} frames · {Math.round(gifModal.bytes / 1024)} KB · GIF89a
                </div>
              </div>
              <button
                ref={gifCloseBtnRef}
                type="button"
                className="icon-btn ghost xs"
                onClick={() => setGifModal(null)}
                aria-label="Close"
              >
                <CloseIcon size={14} />
              </button>
            </div>
            <div className="modal-body center">
              <img src={gifModal.url} alt="MarshAI Legion replay GIF" className="gif-preview-img" />
            </div>
            <div className="modal-foot">
              <span className="xs muted">Zero-dependency client-side GIF89a export</span>
              <span className="meta-spacer" />
              <a
                href={gifModal.url}
                download="marshai-legion-replay.gif"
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
