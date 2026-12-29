import React, { useEffect, useId, useState } from "react";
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
async function findMissionTarget(client: DashboardClient, taskId: string, signal: AbortSignal): Promise<Target | undefined> {
  const list = await client.listLegions(100);
  if (!list.can_mutate_legions) return;
  for (const item of list.legions) {
    if (signal.aborted) return;
    if (item.kind === "wargame" || !(item.waiting_for_human_count ?? item.counts.waitingForHuman)) continue;
    const overview = await client.getLegionOverview(item.legion_id).catch(() => null);
    if (!overview) continue;
    const active = overview.humanInterventions?.filter((entry) => entry.activeTakeover);
    const match = active?.find((entry) => entry.taskId === taskId);
    if (match && overview.legion.kind !== "wargame" && active?.filter((entry) => entry.member === match.member).length === 1) {
      return { legionId: overview.legion.legionId, member: match.member, finished: overview.legion.status === "finished" };
    }
  }
}

export function HumanInterventionBanner(props: BannerProps) {
  const [openTask, setOpenTask] = useState<string | null>(null);
  const task = props.task && taskIntervention(props.task);
  const items = task ? [task] : props.interventions;
  if (!items?.length) return null;
  const expanded = props.expandedTaskId === undefined ? openTask : props.expandedTaskId;
  const expand = props.onExpand ?? setOpenTask;
  return (
    <section className="intervention-banner" aria-label="Human interventions">
      {items.map((item) => {
        const holds = items.filter((other) => other.member === item.member && other.activeTakeover);
        return (
          <InterventionRow
            key={`${props.legionId}:${item.member}:${item.taskId}:${item.tier}`}
            {...props}
            item={item}
            open={expanded === item.taskId}
            onToggle={() => expand(expanded === item.taskId ? null : item.taskId)}
            multiple={holds.length > 1}
            first={holds[0] === item}
          />
        );
      })}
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
  const { item, legionId, canMutate, client, open, onToggle, onToast, multiple, first } = props;
  const { tier, taskId, member, remediation, reason, editorUrl } = item;
  const id = useId();
  const [text, setText] = useState("");
  const [owner, setOwner] = useState<Target | null>();
  const { run, busy } = useLegionAction(props);
  const resolveOwner = !legionId && canMutate && item.activeTakeover;
  useEffect(() => {
    if (!open || !resolveOwner) return;
    const controller = new AbortController();
    setOwner(undefined);
    void findMissionTarget(client, taskId, controller.signal).then(
      (target) => { if (!controller.signal.aborted) setOwner(target ?? null); },
      () => { if (!controller.signal.aborted) setOwner(null); }
    );
    return () => controller.abort();
  }, [client, open, resolveOwner, taskId]);

  const target = legionId && member ? { legionId, member, finished: props.finished } : owner;
  const mutable = target && canMutate && item.activeTakeover && first;
  const canContinue = mutable && !target.finished && !multiple;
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
      return holds?.[0]?.taskId === taskId && holds[0].tier === tier && (release || holds.length === 1);
    });
    if (ok) setText("");
  }

  return (
    <div className="intervention-item">
      <button
        type="button" className="intervention-trigger" aria-expanded={open} aria-controls={id}
        onClick={onToggle} title={`${taskId} · ${summary}`}
      >
        <span className="chip warn">{TIER_LABELS[tier]}</span>
        <strong className="mono truncate">{label}{multiple && ` · ${shortTaskId(taskId)}`}</strong>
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
          {resolveOwner && owner === undefined ? (
            <span className="muted">Checking mission membership…</span>
          ) : (
            <div className="inline-action-row">
              {((inline && !multiple && (!mutable || canContinue)) || (deep && canContinue)) && (
                <input
                  className="input xs" type="text" value={text} disabled={busy}
                  placeholder={inline ? "Your reply" : "Handoff note (optional)"}
                  aria-label={`${inline ? "Reply" : "Handoff note"} for ${label}`}
                  onChange={(event) => setText(event.target.value)}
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
