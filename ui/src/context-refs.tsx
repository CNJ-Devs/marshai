import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import type { DashboardClient } from "./client";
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
  // Avoid rewriting host context on every poll for a long-running alert.
  const age = stall.ageMs >= 60_000 ? `${Math.floor(stall.ageMs / 60_000)}m` : formatDurationMs(stall.ageMs);
  const badge = live ? age : "resolved";
  const subject = stall.member ? `Stall @${stall.member}` : "Stall";
  return {
    label, badge,
    text: `${subject} (${badge} · ${stall.kind}) — ${JSON.stringify(stall.recommendedAction)}\n${legion}`,
  };
}

export const LegionRefContext = createContext<{
  keys: ReadonlySet<string>;
  toggle: (ref: LegionRef) => void;
} | null>(null);

function canReference(event: React.MouseEvent) {
  return !event.defaultPrevented && !window.getSelection()?.toString() &&
    event.target instanceof Element && !event.target.closest("input, textarea, select, [contenteditable], a");
}

export function useRefControls() {
  const context = useContext(LegionRefContext);
  return (ref: LegionRef) => {
    if (!context) return {};
    const active = context.keys.has(refKey(ref));
    const label = refLabel(ref);
    const toggle = (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      context.toggle(ref);
    };
    return {
      events: {
        onMouseDown(event: React.MouseEvent) {
          if (event.button === 2 && canReference(event)) event.preventDefault();
        },
        onContextMenu(event: React.MouseEvent) {
          if (canReference(event)) toggle(event);
        },
      },
      button: (
        <button
          type="button"
          className="icon-btn ref-pin"
          title={`${active ? "Remove" : "Add"} ${label} ${active ? "from" : "to"} Commander chat context (or right-click)`}
          aria-label={`${active ? "Remove" : "Reference"} ${label}`}
          aria-pressed={active}
          onMouseDown={(event) => event.preventDefault()}
          onClick={toggle}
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

export function useSyncRefs(client: DashboardClient, blocks: string[]) {
  const enabled = client.capabilities.canUpdateModelContext && blocks.length > 0;
  // Polls rebuild the array even when every host-visible block is unchanged.
  const contentKey = JSON.stringify(blocks);
  const [failed, setFailed] = useState(false);
  // A slow host must finish an earlier write before a clear or a newer selection can replace it.
  const pending = useRef(Promise.resolve(true));
  useEffect(() => {
    if (!enabled) return;
    return () => {
      pending.current = pending.current.then(() => client.syncAttachedContext([])).catch(() => false);
    };
  }, [client, enabled]);

  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    pending.current = pending.current
      .then(() => stale ? false : client.syncAttachedContext(blocks))
      .catch(() => false);
    void pending.current.then((ok) => {
      if (!stale) setFailed(!ok);
    });
    return () => { stale = true; };
  }, [client, enabled, contentKey]);
  return enabled && !failed;
}
