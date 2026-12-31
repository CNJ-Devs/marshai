import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import type { DashboardTaskItem, HumanInterventionTier, LegionHumanIntervention } from "../types";
import { useLegionAction, type LegionActionProps } from "../useLegionAction";
import { copyText, isAllowedEditorUri, shortTaskId } from "../utils";
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, CopyIcon, ExternalIcon } from "./Icons";

export const TIER_LABELS: Record<HumanInterventionTier, string> = {
  inline_reply: "Reply needed",
  lightweight_auth_trust: "Auth or trust",
  deep_takeover: "Human takeover",
};

export type Intervention = Omit<LegionHumanIntervention, "member"> & { member?: string };

interface MissionHold {
  legionId: string;
  finished: boolean;
  intervention: LegionHumanIntervention;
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

// Task responses carry no member identity. Resolve it only when the dialog opens, by exact active task ID.
async function findMissionHold(client: DashboardClient, taskId: string, signal: AbortSignal): Promise<MissionHold | null> {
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
        legionId: overview.legion.legionId, finished: overview.legion.status === "finished",
        intervention: match, ...holdPosition(items, match),
      };
    }
  }
  if (incomplete) throw new Error("Could not check all missions.");
  return null;
}

interface DecisionProps extends LegionActionProps {
  legionId?: string;
  finished?: boolean;
  task?: DashboardTaskItem;
  items: Intervention[];
  taskId: string | null;
  onSelect: (taskId: string | null) => void;
}

type ModalNotice = { id: number; message: string; tone: "info" | "success" | "error" };

const RETURN_FOCUS_SELECTORS = [
  ".decision-rail-card",
  ".intervention-trigger",
  ".deck-horizon-btn",
  ".sw-utab.active",
  ".detail-tabs .active",
  ".detail-tabs button",
];

function isFullyVisibleInRail(card: HTMLElement, track: HTMLElement): boolean {
  const trackRect = track.getBoundingClientRect();
  if (trackRect.width <= 0) return true;
  const rect = card.getBoundingClientRect();
  return rect.left >= trackRect.left && rect.right <= trackRect.right;
}

function revealRailCardIfClipped(card: HTMLElement): void {
  const track = card.closest<HTMLElement>(".decision-rail-track");
  if (!track || isFullyVisibleInRail(card, track)) return;
  card.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

function pickRailCard(cards: NodeListOf<HTMLElement>): HTMLElement | undefined {
  const track = cards[0]?.closest<HTMLElement>(".decision-rail-track");
  if (!track) return undefined;
  const trackRect = track.getBoundingClientRect();
  if (trackRect.width <= 0) return undefined;
  let best: HTMLElement | undefined;
  let bestOverlap = 0;
  for (const card of cards) {
    if (card.hasAttribute("disabled")) continue;
    const rect = card.getBoundingClientRect();
    if (rect.left >= trackRect.left && rect.right <= trackRect.right) return card;
    const overlap = Math.min(rect.right, trackRect.right) - Math.max(rect.left, trackRect.left);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = card;
    }
  }
  return best;
}

function focusFirstAvailable(scope: HTMLElement | null): void {
  if (scope && !scope.isConnected) return;
  const root: ParentNode = scope ?? document;
  for (const selector of RETURN_FOCUS_SELECTORS) {
    const matches = root.querySelectorAll<HTMLElement>(selector);
    const preferred = selector === ".decision-rail-card" ? pickRailCard(matches) : undefined;
    const ordered = preferred ? [preferred, ...[...matches].filter((el) => el !== preferred)] : [...matches];
    for (const match of ordered) {
      if (match.hasAttribute("disabled")) continue;
      match.focus({ preventScroll: true });
      if (document.activeElement === match) {
        if (selector === ".decision-rail-card") revealRailCardIfClipped(match);
        return;
      }
    }
  }
}

function holdKey(item: Intervention) {
  return JSON.stringify([item.taskId, item.updatedAt, item.member, item.tier, item.activeTakeover]);
}

export function HumanDecisionModal(props: DecisionProps) {
  const { canMutate, client, items, onSelect, onToast } = props;
  const open = props.taskId !== null;
  const openRef = useRef(open);
  openRef.current = open;
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [previousIndex, setPreviousIndex] = useState(0);
  const [notice, setNotice] = useState<ModalNotice | null>(null);
  const noticeId = useRef(0);
  function notify(message: string, tone: "info" | "success" | "error" = "info") {
    if (openRef.current) {
      noticeId.current += 1;
      setNotice({ id: noticeId.current, message, tone });
    }
    onToast(message, tone);
  }
  const selected = items.findIndex((entry) => entry.taskId === props.taskId);
  const index = selected < 0 ? Math.min(previousIndex, items.length - 1) : selected;
  const preview = items[index];
  const { taskId, tier: previewTier, reason: previewReason, reasonCode: previewCode } = preview;
  const position = holdPosition(items, preview);
  const [drafts, setDrafts] = useState(new Map<string, string>());
  useLayoutEffect(() => {
    if (!open) return;
    const element = dialog.current!;
    const trigger = document.activeElement;
    const scope = element.closest<HTMLElement>(".detail-pane, main");
    element.showModal();
    close.current?.focus({ preventScroll: true });
    const restoreFocus = () => {
      const validTrigger =
        trigger instanceof HTMLElement &&
        trigger !== document.body &&
        trigger !== document.documentElement &&
        trigger.isConnected &&
        !trigger.hasAttribute("disabled");
      if (validTrigger) {
        trigger.focus({ preventScroll: true });
        if (document.activeElement === trigger) {
          revealRailCardIfClipped(trigger);
          return;
        }
      }
      focusFirstAvailable(scope);
    };
    return () => {
      element.close();
      restoreFocus();
      // Sibling triggers later in the same commit can detach after this cleanup runs.
      queueMicrotask(() => {
        if (document.activeElement === document.body || document.activeElement === null) {
          restoreFocus();
        }
      });
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setNotice(null);
      return;
    }
    if (!notice) return;
    const timer = window.setTimeout(() => {
      setNotice((current) => current?.id === notice.id ? null : current);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [open, notice]);

  // Polls may reorder pending items. Only fall back to the old slot when the selected task disappears.
  useLayoutEffect(() => {
    if (!open) return;
    setPreviousIndex(index);
    if (selected < 0) onSelect(taskId);
  }, [index, selected, open, onSelect, taskId]);

  const [lookup, setLookup] = useState<MissionHold | null | "checking" | "failed">("checking");
  const [attempt, setAttempt] = useState(0);
  const { run, busy } = useLegionAction({ ...props, onToast: notify });
  const resolveOwner = open && !!props.task && canMutate && preview.activeTakeover;
  useEffect(() => {
    if (!resolveOwner) {
      setLookup("checking");
      return;
    }
    const controller = new AbortController();
    // A summary poll can catch up with a hold already on screen. Keep its input mounted.
    setLookup((previous) => previous && typeof previous === "object" ? previous : "checking");
    void findMissionHold(client, taskId, controller.signal).then(
      (target) => { if (!controller.signal.aborted) setLookup(target); },
      () => { if (!controller.signal.aborted) setLookup("failed"); }
    );
    return () => controller.abort();
  }, [attempt, client, preview.updatedAt, previewCode, previewReason, previewTier, resolveOwner, taskId]);

  // The task preview can predate a replacement hold. Show and act on the same mission record.
  const owner = resolveOwner && typeof lookup === "object" ? lookup : null;
  const checking = resolveOwner && (lookup === "checking" || lookup === "failed");
  const item = owner?.intervention ?? preview;
  const { tier, member, remediation, reason, updatedAt } = item;
  const legionId = owner?.legionId ?? props.legionId;
  const multiple = owner?.multiple ?? position.multiple;
  const mutable = !!legionId && !!member && canMutate && item.activeTakeover && (owner?.first ?? position.first);
  const canContinue = mutable && !(owner?.finished ?? props.finished) && !multiple;
  const key = holdKey(item);
  const text = drafts.get(key) ?? "";
  function updateDraft(value: string) {
    setDrafts((previous) => {
      const next = new Map(previous);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    });
  }
  useEffect(() => {
    // A task preview lacks the member and timestamp of its authoritative mission hold.
    if (props.task && (!open || checking)) return;
    const active = new Set((owner ? [owner.intervention] : items).map(holdKey));
    setDrafts((previous) => {
      if ([...previous.keys()].every((id) => active.has(id))) return previous;
      return new Map([...previous].filter(([id]) => active.has(id)));
    });
  }, [items, owner, props.task, open, checking]);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [key]);
  useLayoutEffect(() => {
    // A poll can remove the focused action without replacing the hold.
    if (open && dialog.current && !dialog.current.contains(document.activeElement)) {
      close.current?.focus({ preventScroll: true });
    }
  });

  // Keep drafts and the in-flight action guard alive across dismissals.
  if (!open) return null;

  const unverified = props.task?.worktree_path_verified === false;
  const checkout = unverified ? preview.cwd : item.worktreePath ?? item.cwd;
  const editorUrl = unverified ? undefined : item.editorUrl;
  const inline = tier === "inline_reply";
  const auth = tier === "lightweight_auth_trust";
  const deep = tier === "deep_takeover";
  const label = member ? `@${member}` : `Task ${shortTaskId(taskId)}`;
  const summary = reason || remediation.message;

  async function copy(value: string, what: string) {
    const ok = await copyText(value);
    notify(ok ? `Copied ${what}` : "Copy failed", ok ? "success" : "error");
  }

  async function openCheckout() {
    if (client.capabilities.canOpenFileInPane && await client.openFileInPane(checkout).catch(() => false)) return;
    if (editorUrl && isCheckoutLink(editorUrl, checkout) && client.capabilities.canOpenExternalLink &&
        await client.openExternalLink(editorUrl).catch(() => false)) return;
    await copy(checkout, "checkout path");
  }

  function replyCommand() {
    const instruction = text.trim() || "Your reply";
    if (legionId && member && item.activeTakeover) {
      return `marshai_mission(${JSON.stringify({
        action: "resume_takeover", legion_id: legionId, name: member, instruction,
      })})`;
    }
    if (!item.activeTakeover) return `marshai_resume(${JSON.stringify({ task_id: taskId, prompt: instruction })})`;
    return `marshai takeover resume ${taskId} -- '${instruction.replaceAll("'", "'\\''")}'`;
  }

  async function resume(release: boolean) {
    if (!mutable || !legionId || !member || (!release && (!canContinue || (inline && !text.trim())))) return;
    const ok = await run({
      action: "resume_takeover", legion_id: legionId, name: member,
      ...(release ? { continue_run: false } : text.trim() ? { instruction: text.trim() } : {}),
    }, `${release ? "Released" : "Resumed"} @${member}`, (overview) => {
      const holds = overview.humanInterventions?.filter((entry) => entry.member === member && entry.activeTakeover);
      const current = holds?.[0]?.taskId === taskId && holds[0].tier === tier &&
        holds[0].updatedAt === updatedAt && (release || holds.length === 1) &&
        (release || overview.legion.status !== "finished");
      if (!current && resolveOwner) {
        updateDraft("");
        setAttempt((value) => value + 1);
      }
      return current;
    });
    if (ok) updateDraft("");
  }

  return (
    <dialog
      ref={dialog} className="modal-card decision-modal" role="dialog" aria-modal="true"
      aria-label={`Decision for ${label}`}
      onClick={(event) => { if (event.target === event.currentTarget) onSelect(null); }}
      onCancel={(event) => { event.preventDefault(); onSelect(null); }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onSelect(null);
        }
      }}
    >
      <header className="modal-head decision-modal-head">
        <span className="chip warn">{TIER_LABELS[tier]}</span>
        <strong className="mono truncate xs" title={label}>{label}</strong>
        <span className="decision-page xs" aria-live="polite">{index + 1} / {items.length}</span>
        <button type="button" className="icon-btn xs ghost" aria-label="Previous decision"
          disabled={index === 0} onClick={() => onSelect(items[index - 1].taskId)}>
          <ChevronLeftIcon size={13} />
        </button>
        <button type="button" className="icon-btn xs ghost" aria-label="Next decision"
          disabled={index === items.length - 1} onClick={() => onSelect(items[index + 1].taskId)}>
          <ChevronRightIcon size={13} />
        </button>
        <button type="button" className="icon-btn xs ghost" aria-label="Close decisions" ref={close}
          onClick={() => onSelect(null)}>
          <CloseIcon size={14} />
        </button>
      </header>
      <div className="modal-body decision-modal-body sm" ref={body}>
        <strong>{summary}</strong>
        {reason && reason !== remediation.message && <div>{remediation.message}</div>}
        <div className="mono muted xs">Task {taskId}</div>
        {auth && remediation.command && (
          <div key={`auth:${key}`} className="inline-action-row">
            <code className="intervention-code mono">{remediation.command}</code>
            <button type="button" className="btn xs ghost" onClick={() => void copy(remediation.command!, "command")}>
              <CopyIcon size={11} /> Copy command
            </button>
          </div>
        )}
        {deep && (
          <div key={`deep:${key}`} className="inline-action-row">
            <code className="intervention-code mono">{checkout}</code>
            <button type="button" className="btn xs ghost" onClick={() => void openCheckout()}>
              <ExternalIcon size={11} /> Open checkout
            </button>
          </div>
        )}
        {multiple && <span className="muted">Release the first outstanding takeover before continuing this member.</span>}
        {resolveOwner && lookup === "failed" ? (
          <div key={`retry:${key}`} className="inline-action-row" role="status">
            Could not check mission membership.
            <button type="button" className="btn xs ghost" onClick={() => setAttempt((value) => value + 1)}>Retry</button>
          </div>
        ) : resolveOwner && lookup === "checking" && (
          <span className="muted" role="status">Checking mission membership…</span>
        )}
      </div>
      <div className="decision-modal-live" role="status" aria-live="polite" aria-atomic="true">
        {notice && notice.tone !== "error" && (
          <div key={notice.id} className={`decision-modal-notice tone-${notice.tone}`}>
            {notice.message}
          </div>
        )}
      </div>
      <div className="decision-modal-live" role="alert" aria-live="assertive" aria-atomic="true">
        {notice && notice.tone === "error" && (
          <div key={notice.id} className="decision-modal-notice tone-error">
            {notice.message}
          </div>
        )}
      </div>
      <footer className="modal-foot decision-modal-dock">
        {!checking && (
          <>
            {((inline && !multiple && (!mutable || canContinue)) || (deep && canContinue)) && (
              <input
                key={`input:${key}`} className="input xs" type="text" value={text} disabled={busy}
                placeholder={inline ? "Your reply" : "Handoff note (optional)"}
                aria-label={`${inline ? "Reply" : "Handoff note"} for ${label}`}
                onChange={(event) => updateDraft(event.target.value)}
              />
            )}
            <div key={`actions:${key}`} className="decision-modal-actions">
              {canContinue && (
                <button key="continue" type="button" className="btn xs primary" disabled={busy || (inline && !text.trim())} onClick={() => void resume(false)}>
                  {inline ? "Reply & Resume" : auth ? "Retry after sign-in/trust" : "Resume"}
                </button>
              )}
              {mutable ? (
                <button key="release" type="button" className="btn xs ghost" disabled={busy} onClick={() => void resume(true)}>
                  {deep ? "Release lease" : "Release"}
                </button>
              ) : inline && !multiple ? (
                <button key="copy-reply" type="button" className="btn xs ghost" onClick={() => void copy(replyCommand(), "reply command")}>
                  <CopyIcon size={11} /> Copy reply command
                </button>
              ) : deep && remediation.command && !multiple ? (
                <button key="copy-resume" type="button" className="btn xs ghost" onClick={() => void copy(remediation.command!, "resume command")}>
                  <CopyIcon size={11} /> Copy resume command
                </button>
              ) : null}
            </div>
          </>
        )}
      </footer>
    </dialog>
  );
}
