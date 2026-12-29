import React, { createContext, useContext } from "react";
import { AtSignIcon } from "./components/Icons";
import type { LegionBoardMessage, LegionMember, LegionOverview, LegionStallFinding } from "./types";
import { formatDurationMs } from "./utils";

export type LegionRef = LegionMember | LegionBoardMessage | LegionStallFinding;

export function refKey(ref: LegionRef): string {
  if ("role" in ref) return `member:${ref.name}`;
  if ("author" in ref) return `post:${ref.seq}`;
  return `stall:${ref.kind}:${ref.member ?? ""}:${ref.seq ?? ""}`;
}

function refLabel(ref: LegionRef): string {
  if ("role" in ref) return `@${ref.name}`;
  if ("author" in ref) return `#${ref.seq}`;
  return ["Stall", ref.member && `@${ref.member}`, ref.seq && `#${ref.seq}`].filter(Boolean).join(" ");
}

export function describeRef(ref: LegionRef, overview: LegionOverview) {
  const label = refLabel(ref);
  const legion = `Legion ${JSON.stringify(overview.legion.title)} (${overview.legion.legionId})`;
  if ("role" in ref) {
    if (ref.role === "coordinator" || ref.name === "coordinator") {
      return { label, badge: "Commander", text: `${label} (Commander) — ${legion}` };
    }
    const live = overview.members.find((m) => m.name === ref.name);
    const member = live ?? ref;
    const status = live?.status ?? "ended";
    const taskId = member.currentTaskId ?? member.lastTaskId ?? member.taskIds.at(-1);
    const executor = member.executor ?? member.adapter;
    const details = [
      member.model && `model=${member.model}`, taskId && `taskId=${taskId}`,
      member.worktreePath && `worktreePath=${JSON.stringify(member.worktreePath)}`,
    ].filter(Boolean).join(" · ");
    const heading = `${label} (${status}${executor ? ` · ${executor}` : ""}) — ${legion}`;
    const text = details ? `${heading}\n${details}` : heading;
    return { label, badge: status === "waiting" && taskId ? "done" : status, text };
  }
  if ("author" in ref) {
    const line = ref.text.trim().replace(/\s+/g, " ");
    const snippet = line.length > 180 ? `${line.slice(0, 179)}…` : line;
    return {
      label, badge: `@${ref.author}`,
      text: `${label} @${ref.author} (#${ref.channel}) — ${JSON.stringify(snippet)}\n${legion}`,
    };
  }
  const live = overview.stalls.find((st) => refKey(st) === refKey(ref));
  const stall = live ?? ref;
  const age = stall.ageMs >= 60_000 ? `${Math.floor(stall.ageMs / 60_000)}m` : formatDurationMs(stall.ageMs);
  const badge = live ? age : "resolved";
  const subject = stall.member ? `Stall @${stall.member}` : "Stall";
  return {
    label, badge,
    text: `${subject} (${badge} · ${stall.kind}) — ${JSON.stringify(stall.recommendedAction)}\n${legion}`,
  };
}

export const LegionRefContext = createContext<{
  attach: (ref: LegionRef, mode: "attach" | "copy") => void;
} | null>(null);

function canReference(event: React.MouseEvent) {
  if (event.defaultPrevented || window.getSelection()?.toString() || !(event.target instanceof Element)) {
    return false;
  }
  const control = event.target.closest("button, [role=button], input, textarea, select, [contenteditable], a, label");
  return !control || control === event.currentTarget || control.matches(".ref-tile > button:not(.ref-pin)");
}

export function useRefControls() {
  const context = useContext(LegionRefContext);
  return (ref: LegionRef) => {
    if (!context) return {};
    const label = refLabel(ref);
    const attach = (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      context.attach(ref, event.shiftKey ? "copy" : "attach");
    };
    return {
      events: {
        onMouseDown(event: React.MouseEvent) {
          if (event.button === 2 && canReference(event)) event.preventDefault();
        },
        onContextMenu(event: React.MouseEvent) {
          if (canReference(event)) attach(event);
        },
      },
      button: (
        <button
          type="button"
          className="icon-btn ref-pin"
          title={`Attach ${label} to Commander chat (right-click, or Shift+click to copy)`}
          aria-label={`Attach ${label} to chat`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={attach}
        >
          <AtSignIcon size={12} />
        </button>
      ),
    };
  };
}

export function RefTile({ member, ...props }: React.ComponentProps<"button"> & { member: LegionMember }) {
  const controls = useRefControls();
  const reference = controls(member);
  return (
    <div className="ref-tile" {...reference.events}>
      <button {...props} />
      {reference.button}
    </div>
  );
}
