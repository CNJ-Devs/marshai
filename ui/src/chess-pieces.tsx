import React from "react";

export type ChessPieceKind = "king" | "queen" | "rook" | "knight" | "bishop" | "pawn";

export interface ChessPieceMeta {
  kind: ChessPieceKind;
  label: string;
  zhChar: string;
  accent: string;
}

const PIECE_META: Record<ChessPieceKind, ChessPieceMeta> = {
  king: { kind: "king", label: "King", zhChar: "帅", accent: "#818cf8" },
  queen: { kind: "queen", label: "Queen", zhChar: "后", accent: "#a78bfa" },
  rook: { kind: "rook", label: "Rook", zhChar: "车", accent: "#38bdf8" },
  knight: { kind: "knight", label: "Knight", zhChar: "马", accent: "#60a5fa" },
  bishop: { kind: "bishop", label: "Bishop", zhChar: "象", accent: "#34d399" },
  pawn: { kind: "pawn", label: "Pawn", zhChar: "兵", accent: "#fbbf24" },
};

/** Maps a swarm member deterministically to a chess / xiangqi piece rank. */
export function resolveMemberPiece(member: {
  name: string;
  role?: string;
  executor?: string;
  adapter?: string;
}): ChessPieceMeta {
  const name = member.name.toLowerCase();
  const role = (member.role ?? "").toLowerCase();
  const exec = (member.executor ?? "").toLowerCase();
  const adapter = (member.adapter ?? "").toLowerCase();
  const combined = `${name} ${exec}`;

  if (role === "coordinator" || name === "coordinator") {
    return PIECE_META.king;
  }
  if (role === "monitor" || /review|audit|readonly/.test(combined)) {
    return PIECE_META.bishop;
  }
  if (/arch|plan|spec/.test(name) || adapter === "claude") {
    return PIECE_META.queen;
  }
  if (role === "narrator" || /ui|hive|front|design|chess/.test(name) || adapter === "antigravity") {
    return PIECE_META.knight;
  }
  if (adapter === "codex" || /cod|impl|build|back|api/.test(name)) {
    return PIECE_META.rook;
  }
  return PIECE_META.pawn;
}

interface ChessPieceIconProps {
  kind: ChessPieceKind;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}

/** Crisp minimalist vector silhouette for all 6 chess pieces (zero OS emoji variance). */
export const ChessPieceIcon: React.FC<ChessPieceIconProps> = ({
  kind,
  size = 14,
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
          <path d="M11 2h2v3h3v2h-3v2.1c2.4.5 4.2 2.4 4.2 4.9 0 2-.9 3.6-2.2 4.5H9c-1.3-.9-2.2-2.5-2.2-4.5 0-2.5 1.8-4.4 4.2-4.9V7H8V5h3V2z" />
          <rect x="6" y="19.5" width="12" height="2.5" rx="1.2" />
        </>
      )}
      {kind === "queen" && (
        <>
          <circle cx="5" cy="7" r="1.8" />
          <circle cx="12" cy="5" r="2" />
          <circle cx="19" cy="7" r="1.8" />
          <path d="M5.2 9.2 8.2 13 12 7.5 15.8 13l3-3.8L17.2 18H6.8L5.2 9.2z" />
          <rect x="6" y="19.2" width="12" height="2.6" rx="1.2" />
        </>
      )}
      {kind === "rook" && (
        <>
          <path d="M6 3h3v3h1.5V3h3v3H15V3h3v5.5l-2 2V18H8v-7.5l-2-2V3z" />
          <rect x="5.5" y="19.2" width="13" height="2.6" rx="1.2" />
        </>
      )}
      {kind === "knight" && (
        <>
          <path d="M16.5 4.5c1.8 1.5 2.5 4 2.5 7.2 0 2.9-.8 5.2-2.2 6.8H7.2c.4-1.8 1.4-3.3 2.8-4.4.9-.7 1.1-1.9.3-2.6-.7-.6-1.8-.3-2.4.3l-1.7-1.6C7 8.4 8.2 6.3 10.6 5.2c1.1-.5 2.4-.8 3.6-.8l.7-1.4 1.6 1.5z" />
          <rect x="5.5" y="19.2" width="13" height="2.6" rx="1.2" />
        </>
      )}
      {kind === "bishop" && (
        <>
          <circle cx="12" cy="4.2" r="1.8" />
          <path d="M12 6.2c3.2 2 5 5.1 5 8.1 0 1.8-.8 3.3-2.1 4.2H9.1c-1.3-.9-2.1-2.4-2.1-4.2 0-3 1.8-6.1 5-8.1zm1 3.4-1.9 2.6 1.4 1 1.9-2.6-1.4-1z" />
          <rect x="6" y="19.2" width="12" height="2.6" rx="1.2" />
        </>
      )}
      {kind === "pawn" && (
        <>
          <circle cx="12" cy="7.5" r="3.5" />
          <path d="M9.6 11.4h4.8c1.4 1.4 2.2 3.8 2.4 7.1H7.2c.2-3.3 1-5.7 2.4-7.1z" />
          <rect x="5.8" y="19.2" width="12.4" height="2.6" rx="1.2" />
        </>
      )}
    </svg>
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
  const s = (radius * 1.38) / 24;
  ctx.save();
  ctx.translate(cx - 12 * s, cy - 12 * s);
  ctx.scale(s, s);
  ctx.fillStyle = color;

  const base = () => {
    ctx.beginPath();
    ctx.roundRect(5.8, 19.2, 12.4, 2.6, 1.2);
    ctx.fill();
  };

  if (kind === "king") {
    ctx.beginPath();
    ctx.rect(10.9, 2.2, 2.2, 6.2);
    ctx.rect(8.2, 4.4, 7.6, 2.2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(12, 8.6);
    ctx.bezierCurveTo(15.6, 8.6, 17.4, 11.1, 17.4, 14);
    ctx.bezierCurveTo(17.4, 16, 16.5, 17.5, 15.1, 18.4);
    ctx.lineTo(8.9, 18.4);
    ctx.bezierCurveTo(7.5, 17.5, 6.6, 16, 6.6, 14);
    ctx.bezierCurveTo(6.6, 11.1, 8.4, 8.6, 12, 8.6);
    ctx.closePath();
    ctx.fill();
    base();
  } else if (kind === "queen") {
    for (const [px, py, pr] of [
      [5, 7, 1.8],
      [12, 4.8, 2.0],
      [19, 7, 1.8],
    ] as const) {
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.moveTo(5.2, 9.2);
    ctx.lineTo(8.2, 13.0);
    ctx.lineTo(12, 7.5);
    ctx.lineTo(15.8, 13.0);
    ctx.lineTo(18.8, 9.2);
    ctx.lineTo(17.2, 18.2);
    ctx.lineTo(6.8, 18.2);
    ctx.closePath();
    ctx.fill();
    base();
  } else if (kind === "rook") {
    ctx.beginPath();
    ctx.moveTo(6, 3.2);
    ctx.lineTo(9, 3.2);
    ctx.lineTo(9, 6);
    ctx.lineTo(10.5, 6);
    ctx.lineTo(10.5, 3.2);
    ctx.lineTo(13.5, 3.2);
    ctx.lineTo(13.5, 6);
    ctx.lineTo(15, 6);
    ctx.lineTo(15, 3.2);
    ctx.lineTo(18, 3.2);
    ctx.lineTo(18, 8.6);
    ctx.lineTo(16, 10.6);
    ctx.lineTo(16, 18.2);
    ctx.lineTo(8, 18.2);
    ctx.lineTo(8, 10.6);
    ctx.lineTo(6, 8.6);
    ctx.closePath();
    ctx.fill();
    base();
  } else if (kind === "knight") {
    ctx.beginPath();
    ctx.moveTo(16.4, 4.4);
    ctx.bezierCurveTo(18.4, 6.0, 19.0, 8.7, 19.0, 11.7);
    ctx.bezierCurveTo(19.0, 14.6, 18.1, 16.8, 16.7, 18.4);
    ctx.lineTo(7.2, 18.4);
    ctx.bezierCurveTo(7.6, 16.4, 8.6, 14.9, 10.0, 13.8);
    ctx.bezierCurveTo(10.9, 13.1, 11.0, 11.9, 10.1, 11.2);
    ctx.lineTo(7.7, 11.6);
    ctx.lineTo(6.1, 9.9);
    ctx.bezierCurveTo(7.1, 7.9, 8.5, 6.1, 10.8, 5.1);
    ctx.lineTo(14.5, 3.1);
    ctx.closePath();
    ctx.fill();
    base();
  } else if (kind === "bishop") {
    ctx.beginPath();
    ctx.arc(12, 4.2, 1.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(12, 6.3);
    ctx.bezierCurveTo(15.2, 8.3, 17, 11.3, 17, 14.2);
    ctx.bezierCurveTo(17, 16.0, 16.2, 17.5, 14.9, 18.4);
    ctx.lineTo(9.1, 18.4);
    ctx.bezierCurveTo(7.8, 17.5, 7, 16.0, 7, 14.2);
    ctx.bezierCurveTo(7, 11.3, 8.8, 8.3, 12, 6.3);
    ctx.closePath();
    ctx.fill();
    base();
  } else {
    ctx.beginPath();
    ctx.arc(12, 7.5, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(9.6, 11.5);
    ctx.lineTo(14.4, 11.5);
    ctx.bezierCurveTo(15.8, 13.0, 16.6, 15.2, 16.8, 18.4);
    ctx.lineTo(7.2, 18.4);
    ctx.bezierCurveTo(7.4, 15.2, 8.2, 13.0, 9.6, 11.5);
    ctx.closePath();
    ctx.fill();
    base();
  }

  ctx.restore();
}
