import React from "react";
import type { LegionMemberStatus } from "./types";

export type ChessPieceKind = "king" | "queen" | "rook" | "knight" | "bishop" | "pawn";

export interface ChessPieceMeta {
  kind: ChessPieceKind;
  isKing: boolean;
  /** Quiet tonal hue (degrees) for subtle surface washes — never neon. */
  hue: number;
}

const PIECE_META: Record<ChessPieceKind, ChessPieceMeta> = {
  king: { kind: "king", isKing: true, hue: 42 },
  queen: { kind: "queen", isKing: false, hue: 256 },
  rook: { kind: "rook", isKing: false, hue: 214 },
  knight: { kind: "knight", isKing: false, hue: 196 },
  bishop: { kind: "bishop", isKing: false, hue: 158 },
  pawn: { kind: "pawn", isKing: false, hue: 222 },
};

const BISHOP_TOKENS = new Set([
  "review",
  "reviewer",
  "audit",
  "auditor",
  "verify",
  "verifier",
  "qa",
  "test",
  "tester",
  "tests",
  "sec",
  "security",
  "guard",
  "check",
  "checker",
  "monitor",
  "lint",
  "readonly",
]);

const QUEEN_TOKENS = new Set([
  "arch",
  "architect",
  "architecture",
  "plan",
  "planner",
  "spec",
  "design",
  "designer",
  "lead",
  "strategy",
  "strategist",
  "synth",
  "synthesizer",
  "overview",
]);

const KNIGHT_TOKENS = new Set([
  "ui",
  "ux",
  "front",
  "frontend",
  "visual",
  "explore",
  "explorer",
  "research",
  "researcher",
  "proto",
  "prototype",
  "perf",
  "demo",
  "graph",
  "canvas",
  "arena",
  "board",
  "css",
  "layout",
  "console",
]);

const ROOK_TOKENS = new Set([
  "cod",
  "code",
  "coder",
  "impl",
  "implement",
  "build",
  "builder",
  "back",
  "backend",
  "api",
  "core",
  "infra",
  "db",
  "engine",
  "server",
  "refactor",
  "fix",
  "migrate",
  "migration",
  "parser",
  "runtime",
]);

function tokenize(text: string | undefined): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchResponsibility(tokens: readonly string[]): ChessPieceKind | null {
  if (tokens.some((t) => BISHOP_TOKENS.has(t))) return "bishop";
  if (tokens.some((t) => QUEEN_TOKENS.has(t))) return "queen";
  if (tokens.some((t) => KNIGHT_TOKENS.has(t))) return "knight";
  if (tokens.some((t) => ROOK_TOKENS.has(t))) return "rook";
  return null;
}

/**
 * Maps a legion member cleanly by responsibility (never by CLI brand):
 * - King: exclusively the coordinator (command & routing)
 * - Bishop: review, audit, verification, QA, monitor, or read-only inspection
 * - Queen: architecture, planning, spec, design, narrator
 * - Knight: UI, visual craft, exploration, research, prototyping
 * - Rook: core engineering, backend, API, build, refactoring
 * - Pawn: general frontline / sharded / ad-hoc worker
 */
export function resolveMemberPiece(member: {
  name: string;
  role?: string;
  brief?: string;
  sandbox?: string;
  executor?: string;
}): ChessPieceMeta {
  const name = member.name.toLowerCase();
  const role = (member.role ?? "").toLowerCase();
  const sandbox = (member.sandbox ?? "").toLowerCase();

  if (role === "coordinator" || name === "coordinator") {
    return PIECE_META.king;
  }
  if (role === "monitor" || sandbox === "read-only") {
    return PIECE_META.bishop;
  }
  if (role === "narrator") {
    return PIECE_META.queen;
  }

  // Stage 1: match explicit job name tokens (highest signal)
  const fromName = matchResponsibility(tokenize(member.name));
  if (fromName) return PIECE_META[fromName];

  // Stage 2: read-only executor profile hint
  if (tokenize(member.executor).includes("readonly")) {
    return PIECE_META.bishop;
  }

  // Stage 3: fallback to brief intent if worker name is generic
  const fromBrief = matchResponsibility(tokenize(member.brief));
  if (fromBrief) return PIECE_META[fromBrief];

  return PIECE_META.pawn;
}

interface ChessPieceIconProps {
  kind: ChessPieceKind;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}

/** Sculptural minimalist Staunton-inspired vector silhouettes for all 6 chess pieces. */
export const ChessPieceIcon: React.FC<ChessPieceIconProps> = ({
  kind,
  size = 16,
  className,
  style,
}) => {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      style={style}
      aria-hidden="true"
    >
      {kind === "king" && (
        <>
          {/* Regal cross finial */}
          <path d="M11.1 1.5h1.8v2.2h2.2v1.7h-2.2v1.8h-1.8V5.4H8.9V3.7h2.2V1.5z" />
          {/* Crown lobes & tapered waist */}
          <path d="M12 7.2c3.5 0 5.8 2 5.8 4.7 0 1.8-.9 3.2-2.2 4.1l.7 2H7.7l.7-2c-1.3-.9-2.2-2.3-2.2-4.1 0-2.7 2.3-4.7 5.8-4.7z" />
          {/* Dual-tier royal pedestal */}
          <rect x="6.2" y="18.3" width="11.6" height="1.6" rx="0.8" />
          <rect x="4.8" y="20.4" width="14.4" height="2.1" rx="1" />
        </>
      )}
      {kind === "queen" && (
        <>
          <circle cx="4.6" cy="7.2" r="1.45" />
          <circle cx="8.4" cy="5.4" r="1.45" />
          <circle cx="12" cy="4.4" r="1.65" />
          <circle cx="15.6" cy="5.4" r="1.45" />
          <circle cx="19.4" cy="7.2" r="1.45" />
          <path d="M5.2 9.1 8.1 13.4 9.1 7.6 12 12.6 14.9 7.6 15.9 13.4 18.8 9.1 17 18.2H7L5.2 9.1z" />
          <rect x="5.8" y="19.3" width="12.4" height="2.6" rx="1.2" />
        </>
      )}
      {kind === "rook" && (
        <>
          <path d="M6.2 3.2h2.6v2.7h1.9V3.2h2.6v2.7h1.9V3.2h2.6v5.2l-1.9 1.9V18H8.1v-7.7L6.2 8.4V3.2z" />
          <rect x="5.6" y="19.3" width="12.8" height="2.6" rx="1.2" />
        </>
      )}
      {kind === "knight" && (
        <>
          <path d="M15.8 3.6c2.1 1.7 3 4.5 3 8.1 0 2.7-.8 4.9-2.1 6.5H7.2c.4-1.9 1.4-3.5 2.9-4.6.9-.7 1-1.9.1-2.5-.7-.5-1.7-.2-2.4.4L6 10c1-2.2 2.4-4.2 4.9-5.3l2.6-1.1.8-1.4 1.5 1.4z" />
          <rect x="5.6" y="19.3" width="12.8" height="2.6" rx="1.2" />
        </>
      )}
      {kind === "bishop" && (
        <>
          <circle cx="12" cy="3.8" r="1.6" />
          <path d="M12 6c3.2 2 5 5.1 5 8.1 0 1.7-.7 3.2-2 4.1H9c-1.3-.9-2-2.4-2-4.1 0-3 1.8-6.1 5-8.1zm1.2 3.3-2.2 2.9 1.2.9 2.2-2.9-1.2-.9z" />
          <rect x="5.8" y="19.3" width="12.4" height="2.6" rx="1.2" />
        </>
      )}
      {kind === "pawn" && (
        <>
          <circle cx="12" cy="7.2" r="3.4" />
          <rect x="8.8" y="11" width="6.4" height="1.5" rx="0.75" />
          <path d="M9.4 12.9h5.2c1.2 1.3 1.9 3.1 2.1 5.3H7.3c.2-2.2.9-4 2.1-5.3z" />
          <rect x="5.8" y="19.3" width="12.4" height="2.6" rx="1.2" />
        </>
      )}
    </svg>
  );
};

interface ChessPieceTileProps {
  member: {
    name: string;
    role?: string;
    brief?: string;
    sandbox?: string;
    executor?: string;
    status?: LegionMemberStatus;
  };
  size?: "xs" | "sm" | "md" | "lg";
  showStatusDot?: boolean;
  /** Animate working pieces with a gentle living levitation & glow. */
  animate?: boolean;
  className?: string;
}

/**
 * Quiet tonal piece avatar tile inspired by tactical piece tiles:
 * - King gets an unmistakable dark-etched command square with warm champagne-gold crown silhouette.
 * - Workers get quiet subtly-tinted tonal tiles with monochrome sculptural silhouettes and optional status dot.
 * - Active (`working`) pieces gently levitate so running work is immediately recognizable at a glance.
 */
export const ChessPieceTile: React.FC<ChessPieceTileProps> = ({
  member,
  size = "md",
  showStatusDot = true,
  animate = true,
  className = "",
}) => {
  const piece = resolveMemberPiece(member);
  const iconSize = size === "lg" ? 23 : size === "md" ? 19 : size === "sm" ? 14 : 11;
  const status = member.status;
  const showDot = showStatusDot && (status === "working" || status === "stopped" || status === "waiting_for_human");
  const isAlive = animate && status === "working";

  return (
    <span
      className={`piece-tile size-${size} ${piece.isKing ? "is-king" : "is-worker"} ${status ? `status-${status}` : ""} ${isAlive ? "is-alive" : ""} ${className}`}
      style={{ ["--piece-hue" as string]: String(piece.hue) }}
      aria-hidden="true"
    >
      <span className="piece-glyph-wrap">
        <ChessPieceIcon kind={piece.kind} size={iconSize} />
      </span>
      {showDot && (
        <span className={`tile-status-dot status-${status} ${status === "working" ? "pulse" : ""}`} />
      )}
    </span>
  );
};

/** Draws a crisp vector chess piece silhouette onto a Canvas 2D context (sharp at 2x DPR & GIF89a). */
export function drawChessPieceGlyph(
  ctx: CanvasRenderingContext2D,
  kind: ChessPieceKind,
  cx: number,
  cy: number,
  radius: number,
  color: string
): void {
  const s = (radius * 1.44) / 24;
  ctx.save();
  ctx.translate(cx - 12 * s, cy - 12 * s);
  ctx.scale(s, s);
  ctx.fillStyle = color;

  const base = () => {
    ctx.beginPath();
    ctx.roundRect(5.8, 19.3, 12.4, 2.6, 1.2);
    ctx.fill();
  };

  if (kind === "king") {
    // Regal cross finial
    ctx.beginPath();
    ctx.rect(11.1, 1.5, 1.8, 5.7);
    ctx.rect(8.9, 3.7, 6.2, 1.7);
    ctx.fill();
    // Crown lobes & waist
    ctx.beginPath();
    ctx.moveTo(12, 7.2);
    ctx.bezierCurveTo(15.5, 7.2, 17.8, 9.2, 17.8, 11.9);
    ctx.bezierCurveTo(17.8, 13.7, 16.9, 15.1, 15.6, 16.0);
    ctx.lineTo(16.3, 18.0);
    ctx.lineTo(7.7, 18.0);
    ctx.lineTo(8.4, 16.0);
    ctx.bezierCurveTo(7.1, 15.1, 6.2, 13.7, 6.2, 11.9);
    ctx.bezierCurveTo(6.2, 9.2, 8.5, 7.2, 12, 7.2);
    ctx.closePath();
    ctx.fill();
    // Dual-tier royal pedestal
    ctx.beginPath();
    ctx.roundRect(6.2, 18.3, 11.6, 1.6, 0.8);
    ctx.roundRect(4.8, 20.4, 14.4, 2.1, 1.0);
    ctx.fill();
  } else if (kind === "queen") {
    for (const [px, py, pr] of [
      [4.6, 7.2, 1.45],
      [8.4, 5.4, 1.45],
      [12, 4.4, 1.65],
      [15.6, 5.4, 1.45],
      [19.4, 7.2, 1.45],
    ] as const) {
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.moveTo(5.2, 9.1);
    ctx.lineTo(8.1, 13.4);
    ctx.lineTo(9.1, 7.6);
    ctx.lineTo(12, 12.6);
    ctx.lineTo(14.9, 7.6);
    ctx.lineTo(15.9, 13.4);
    ctx.lineTo(18.8, 9.1);
    ctx.lineTo(17, 18.2);
    ctx.lineTo(7, 18.2);
    ctx.closePath();
    ctx.fill();
    base();
  } else if (kind === "rook") {
    ctx.beginPath();
    ctx.moveTo(6.2, 3.2);
    ctx.lineTo(8.8, 3.2);
    ctx.lineTo(8.8, 5.9);
    ctx.lineTo(10.7, 5.9);
    ctx.lineTo(10.7, 3.2);
    ctx.lineTo(13.3, 3.2);
    ctx.lineTo(13.3, 5.9);
    ctx.lineTo(15.2, 5.9);
    ctx.lineTo(15.2, 3.2);
    ctx.lineTo(17.8, 3.2);
    ctx.lineTo(17.8, 8.4);
    ctx.lineTo(15.9, 10.3);
    ctx.lineTo(15.9, 18.0);
    ctx.lineTo(8.1, 18.0);
    ctx.lineTo(8.1, 10.3);
    ctx.lineTo(6.2, 8.4);
    ctx.closePath();
    ctx.fill();
    base();
  } else if (kind === "knight") {
    ctx.beginPath();
    ctx.moveTo(15.8, 3.6);
    ctx.bezierCurveTo(17.9, 5.3, 18.8, 8.1, 18.8, 11.7);
    ctx.bezierCurveTo(18.8, 14.4, 18.0, 16.6, 16.7, 18.2);
    ctx.lineTo(7.2, 18.2);
    ctx.bezierCurveTo(7.6, 16.3, 8.6, 14.7, 10.1, 13.6);
    ctx.bezierCurveTo(11.0, 12.9, 11.1, 11.7, 10.2, 11.1);
    ctx.lineTo(7.8, 11.5);
    ctx.lineTo(6.0, 10.0);
    ctx.bezierCurveTo(7.0, 7.8, 8.4, 5.8, 10.9, 4.7);
    ctx.lineTo(13.5, 3.6);
    ctx.lineTo(14.3, 2.2);
    ctx.closePath();
    ctx.fill();
    base();
  } else if (kind === "bishop") {
    ctx.beginPath();
    ctx.arc(12, 3.8, 1.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(12, 6.0);
    ctx.bezierCurveTo(15.2, 8.0, 17, 11.1, 17, 14.1);
    ctx.bezierCurveTo(17, 15.8, 16.3, 17.3, 15.0, 18.2);
    ctx.lineTo(9.0, 18.2);
    ctx.bezierCurveTo(7.7, 17.3, 7, 15.8, 7, 14.1);
    ctx.bezierCurveTo(7, 11.1, 8.8, 8.0, 12, 6.0);
    ctx.closePath();
    ctx.fill();
    base();
  } else {
    ctx.beginPath();
    ctx.arc(12, 7.2, 3.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(8.8, 11, 6.4, 1.5, 0.75);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(9.4, 12.9);
    ctx.lineTo(14.6, 12.9);
    ctx.bezierCurveTo(15.8, 14.2, 16.5, 16.0, 16.7, 18.2);
    ctx.lineTo(7.3, 18.2);
    ctx.bezierCurveTo(7.5, 16.0, 8.2, 14.2, 9.4, 12.9);
    ctx.closePath();
    ctx.fill();
    base();
  }

  ctx.restore();
}
