import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type { DashboardTaskItem, HumanInterventionTier, LegionHumanIntervention } from "../types";
import { useLegionAction, type LegionActionProps } from "../useLegionAction";
import { copyText, isAllowedEditorUri, shortTaskId } from "../utils";
import { ChevronRightIcon, CopyIcon, ExternalIcon } from "./Icons";

const TIER_LABELS: Record<HumanInterventionTier, string> = {
  inline_reply: "Reply needed",
  lightweight_auth_trust: "Auth or trust",
  deep_takeover: "Human takeover",
};

interface BannerProps extends LegionActionProps {
  legionId?: string;
  finished?: boolean;
  interventions?: LegionHumanIntervention[];
  task?: DashboardTaskItem;
  expandedTaskId?: string | null;
  onExpand?: (taskId: string | null) => void;
}

type Intervention = Omit<LegionHumanIntervention, "member"> & { member?: string };

function taskIntervention(task: DashboardTaskItem): Intervention | undefined {
  const data = task.human_intervention;
  if (!data) return;
  return {
    taskId: task.task_id, status: "waiting_for_human", updatedAt: task.updated_at,
    tier: data.tier, reasonCode: data.reason_code, reason: data.reason,
    remediation: data.remediation, activeTakeover: data.active_takeover,
    cwd: task.cwd,
    worktreePath: task.worktree_path_verified === false ? undefined : task.worktree_path ?? undefined,
    editorUrl: task.worktree_path_verified === false ? undefined : data.editor_url,
  };
}

interface Target {
  legionId: string;
  member: string;
  finished: boolean;
  updatedAt: string;
  first: boolean;
  multiple: boolean;
}

function holdPosition(items: Intervention[], item: Intervention) {
  // The member action always releases the first active hold in the overview's order.
  const holds = items.filter((other) => other.member === item.member && other.activeTakeover);
  return { first: holds[0] === item, multiple: holds.length > 1 };
}

function isCheckoutLink(url: string, checkout: string) {
  if (!isAllowedEditorUri(url)) return false;
  try {
    const path = checkout.replaceAll("\\", "/");
    return decodeURIComponent(new URL(url).pathname) === (path.startsWith("/") ? path : `/${path}`);
  } catch {
    return false;
  }
}

// Task responses carry no member identity. Resolve it only on expansion, by exact active task ID.
async function findMissionTarget(client: DashboardClient, taskId: string, signal: AbortSignal): Promise<Target | null> {
  const list = await client.listLegions(100);
  if (!list.can_mutate_legions) return null;
  // Counts track member status. A CLI or historical hold can predate a roster update.
  const missions = list.legions.filter((item) => item.kind !== "wargame");
  const waiting = (item: typeof missions[number]) => item.waiting_for_human_count ?? item.counts.waitingForHuman ?? 0;
  let incomplete = false;
  for (const item of missions.sort((a, b) => waiting(b) - waiting(a))) {
    if (signal.aborted) return null;
    const overview = await client.getLegionOverview(item.legion_id).catch(() => null);
    if (!overview) {
      incomplete = true;
      continue;
    }
    const items = overview.humanInterventions ?? [];
    const match = items.find((entry) => entry.taskId === taskId && entry.activeTakeover);
    if (match && overview.legion.kind !== "wargame") {
      return {
        legionId: overview.legion.legionId, member: match.member, finished: overview.legion.status === "finished",
        updatedAt: match.updatedAt, ...holdPosition(items, match),
      };
    }
  }
  if (incomplete) throw new Error("Could not check all missions.");
  return null;
}

export function HumanInterventionBanner(props: BannerProps) {
  const [openTask, setOpenTask] = useState<string | null>(null);
  const bannerRef = useRef<HTMLElement>(null);
  const task = props.task && taskIntervention(props.task);
  const items = task ? [task] : props.interventions;
  const expanded = props.expandedTaskId === undefined ? openTask : props.expandedTaskId;
  const expand = props.onExpand ?? setOpenTask;
  // Resume in the roster can open a row outside the strip's own scroll window.
  useLayoutEffect(() => {
    const banner = bannerRef.current;
    const row = banner?.querySelector('[aria-expanded="true"]')?.parentElement;
    if (!banner || !row) return;
    const bounds = banner.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) banner.scrollTop += rect.top - bounds.top;
  }, [expanded]);
  if (!items?.length) return null;
  return (
    <section className="intervention-banner" aria-label="Human interventions" ref={bannerRef}>
      {items.map((item) => (
        <InterventionRow
          key={`${props.legionId}:${item.member}:${item.taskId}:${item.tier}:${item.member && item.activeTakeover ? item.updatedAt : ""}`}
          {...props}
          {...holdPosition(items, item)}
          item={item}
          open={expanded === item.taskId}
          onToggle={() => expand(expanded === item.taskId ? null : item.taskId)}
        />
      ))}
    </section>
  );
}

function InterventionRow(props: BannerProps & {
  item: Intervention;
  open: boolean;
  onToggle: () => void;
  multiple: boolean;
  first: boolean;
}) {
  const { item, legionId, canMutate, client, open, onToggle, onToast } = props;
  const { tier, taskId, member, remediation, reason, editorUrl } = item;
  const id = useId();
  const [draft, setDraft] = useState<{ updatedAt?: string; text: string }>();
  const [lookup, setLookup] = useState<Target | null | "checking" | "failed">("checking");
  const [attempt, setAttempt] = useState(0);
  const { run, busy } = useLegionAction(props);
  const resolveOwner = !legionId && canMutate && item.activeTakeover;
  useEffect(() => {
    if (!open || !resolveOwner) return;
    const controller = new AbortController();
    setLookup("checking");
    void findMissionTarget(client, taskId, controller.signal).then(
      (target) => { if (!controller.signal.aborted) setLookup(target); },
      () => { if (!controller.signal.aborted) setLookup("failed"); }
    );
    return () => controller.abort();
  }, [attempt, client, open, resolveOwner, taskId]);

  const owner = resolveOwner && typeof lookup === "object" ? lookup : null;
  const target = legionId && member ? { legionId, member, finished: props.finished, updatedAt: item.updatedAt } : owner;
  const multiple = owner?.multiple ?? props.multiple;
  const mutable = target && canMutate && item.activeTakeover && (owner?.first ?? props.first);
  const canContinue = mutable && !target.finished && !multiple;
  const text = draft && draft.updatedAt === target?.updatedAt ? draft.text : "";
  const checkout = item.worktreePath ?? item.cwd;
  const inline = tier === "inline_reply";
  const auth = tier === "lightweight_auth_trust";
  const deep = tier === "deep_takeover";
  const label = member ? `@${member}` : `Task ${shortTaskId(taskId)}`;
  const summary = reason || remediation.message;

  async function copy(value: string, what: string) {
    const ok = await copyText(value);
    onToast(ok ? `Copied ${what}` : "Copy failed", ok ? "success" : "error");
  }

  async function openCheckout() {
    if (client.capabilities.canOpenFileInPane && await client.openFileInPane(checkout).catch(() => false)) return;
    if (editorUrl && isCheckoutLink(editorUrl, checkout) && client.capabilities.canOpenExternalLink &&
        await client.openExternalLink(editorUrl).catch(() => false)) return;
    await copy(checkout, "checkout path");
  }

  function replyCommand() {
    const instruction = text.trim() || "Your reply";
    if (target && item.activeTakeover) {
      return `marshai_mission(${JSON.stringify({
        action: "resume_takeover", legion_id: target.legionId, name: target.member, instruction,
      })})`;
    }
    if (!item.activeTakeover) return `marshai_resume(${JSON.stringify({ task_id: taskId, prompt: instruction })})`;
    return `marshai takeover resume ${taskId} -- '${instruction.replaceAll("'", "'\\''")}'`;
  }

  async function resume(release: boolean) {
    if (!mutable || !target || (!release && (!canContinue || (inline && !text.trim())))) return;
    const ok = await run({
      action: "resume_takeover", legion_id: target.legionId, name: target.member,
      ...(release ? { continue_run: false } : text.trim() ? { instruction: text.trim() } : {}),
    }, `${release ? "Released" : "Resumed"} @${target.member}`, (overview) => {
      const holds = overview.humanInterventions?.filter((entry) => entry.member === target.member && entry.activeTakeover);
      const current = holds?.[0]?.taskId === taskId && holds[0].tier === tier &&
        holds[0].updatedAt === target.updatedAt && (release || holds.length === 1);
      if (!current && resolveOwner) {
        setDraft(undefined);
        setAttempt((value) => value + 1);
      }
      return current;
    });
    if (ok) setDraft(undefined);
  }

  return (
    <div className="intervention-item">
      <button
        type="button" className="intervention-trigger" aria-expanded={open} aria-controls={id}
        onClick={onToggle} title={`${taskId} · ${summary}`}
      >
        <span className="chip warn">{TIER_LABELS[tier]}</span>
        <strong className="mono truncate">{label}{member && multiple && ` · ${shortTaskId(taskId)}`}</strong>
        <span className="muted truncate">{summary}</span>
        <ChevronRightIcon size={12} className={`ov-chev ${open ? "open" : ""}`} />
      </button>
      {open && (
        <div className="intervention-drawer xs" id={id}>
          <div>{summary}</div>
          {reason && reason !== remediation.message && <div className="muted">{remediation.message}</div>}
          {auth && remediation.command && (
            <div className="inline-action-row">
              <code className="intervention-code mono">{remediation.command}</code>
              <button type="button" className="btn xs ghost" onClick={() => void copy(remediation.command!, "command")}>
                <CopyIcon size={11} /> Copy command
              </button>
            </div>
          )}
          {deep && (
            <div className="inline-action-row">
              <code className="intervention-code mono">{checkout}</code>
              <button type="button" className="btn xs ghost" onClick={() => void openCheckout()}>
                <ExternalIcon size={11} /> Open checkout
              </button>
            </div>
          )}
          {multiple && <span className="muted">Release the first outstanding takeover before continuing this member.</span>}
          {resolveOwner && lookup === "failed" ? (
            <div className="inline-action-row" role="status">
              Could not check mission membership.
              <button type="button" className="btn xs ghost" onClick={() => setAttempt((value) => value + 1)}>Retry</button>
            </div>
          ) : resolveOwner && lookup === "checking" ? (
            <span className="muted">Checking mission membership…</span>
          ) : (
            <div className="inline-action-row">
              {((inline && !multiple && (!mutable || canContinue)) || (deep && canContinue)) && (
                <input
                  className="input xs" type="text" value={text} disabled={busy}
                  placeholder={inline ? "Your reply" : "Handoff note (optional)"}
                  aria-label={`${inline ? "Reply" : "Handoff note"} for ${label}`}
                  onChange={(event) => setDraft({ updatedAt: target?.updatedAt, text: event.target.value })}
                />
              )}
              {canContinue && (
                <button type="button" className="btn xs primary" disabled={busy || (inline && !text.trim())} onClick={() => void resume(false)}>
                  {inline ? "Send & Resume" : auth ? "Done — Resume" : "Resume & Continue"}
                </button>
              )}
              {mutable ? (
                <button type="button" className="btn xs ghost" disabled={busy} onClick={() => void resume(true)}>
                  {deep ? "Release Lease" : "Release"}
                </button>
              ) : inline && !multiple ? (
                <button type="button" className="btn xs ghost" onClick={() => void copy(replyCommand(), "reply command")}>
                  <CopyIcon size={11} /> Copy reply command
                </button>
              ) : deep && remediation.command && !multiple ? (
                <button type="button" className="btn xs ghost" onClick={() => void copy(remediation.command!, "resume command")}>
                  <CopyIcon size={11} /> Copy resume command
                </button>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
