import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { DashboardClient } from "../client";
import { describeRef, LegionRefContext, type LegionRef } from "../context-refs";
import type {
  DashboardLegionBoardResponse,
  DashboardLegionListItem,
  LegionOutcome,
  LegionOverview,
} from "../types";
import { useDashboardPolling } from "../useDashboardPolling";
import {
  copyText,
  formatRelativeAge,
  legionOutcomeChipClass,
  legionOutcomeDotColor,
  legionOutcomeLabel,
} from "../utils";
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  CrownIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  SearchIcon,
} from "./Icons";
import { CommanderReturnCapsule, type CommanderReturnProps } from "./CommanderReturnCapsule";
import { DropdownSelect } from "./DropdownSelect";
import { HumanDecisionModal } from "./HumanDecisionModal";
import { HumanInterventionBanner } from "./HumanInterventionBanner";
import { LegionBoardTab } from "./LegionBoardTab";
import { LegionGraphTab } from "./LegionGraphTab";
import { LegionMembersTab } from "./LegionMembersTab";
import { LegionOverviewTab } from "./LegionOverviewTab";
import { LegionRawTab } from "./LegionRawTab";

type LegionTab = "overview" | "board" | "members" | "graph" | "raw";

const LEGION_FILTERS = ["All", "Mission", "Wargame"] as const;
const FINISH_OUTCOMES: ReadonlyArray<{ value: LegionOutcome; label: string }> = [
  { value: "completed", label: "Completed" },
  { value: "partial", label: "Partial" },
  { value: "cancelled", label: "Cancelled" },
];
const STATUS_FILTERS = ["All", "Active", "Waiting for Human", "Has Stalls", "Finished"];
const SORT_ORDERS = ["Recently updated", "Needs attention first", "Progress", "Created time"];
const DEFAULT_FILTERS = { commander: "", status: "All", cwd: "", sort: SORT_ORDERS[0], group: false };
const LEGACY_COMMANDER = "Legacy / Unassigned";

function kindLabel(legion: DashboardLegionListItem) {
  return legion.kind === "wargame" ? "Wargame" : "Mission";
}

function commanderOf(item: DashboardLegionListItem) {
  const raw: unknown = "commander" in item ? item.commander : null;
  const data = (typeof raw === "object" && raw ? raw : { id: raw }) as Record<string, unknown>;
  const text = (...fields: unknown[]) => fields.find(
    (value): value is string => typeof value === "string" && !!value.trim()
  )?.trim();
  const id = text(data.id, data.session_id, data.sessionId, data.commander_id, data.commanderId);
  if (!id) return { key: "legacy", label: LEGACY_COMMANDER, current: false };
  return {
    key: `commander:${id}`,
    label: text(data.label, data.name, data.display_name, data.displayName) ?? id,
    current: data.is_current === true || data.isCurrent === true || data.is_current_session === true ||
      data.isCurrentSession === true || data.current === true,
  };
}

function waitingCount(item: DashboardLegionListItem) {
  return item.waiting_for_human_count ?? item.counts.waitingForHuman ?? 0;
}

function matchesStatus(item: DashboardLegionListItem, status: string) {
  switch (status) {
    case "Active": return item.status === "active";
    case "Finished": return item.status === "finished";
    case "Waiting for Human": return waitingCount(item) > 0;
    case "Has Stalls": return item.stalls_count > 0;
    default: return true;
  }
}

function compareLegions(a: DashboardLegionListItem, b: DashboardLegionListItem, sort: string) {
  const attention = (item: DashboardLegionListItem) => waitingCount(item) > 0 ? 2 : item.stalls_count > 0 ? 1 : 0;
  const time = (value: string) => Date.parse(value) || 0;
  const recent = time(b.updated_at) - time(a.updated_at);
  switch (sort) {
    case "Needs attention first": return attention(b) - attention(a) || recent;
    case "Progress": return b.progress_pct - a.progress_pct || recent;
    case "Created time": return time(b.created_at) - time(a.created_at) || recent;
    default: return recent;
  }
}

function matchesSearch(item: DashboardLegionListItem, query: string, names: string[]) {
  return [item.title, item.goal, item.legion_id, item.cwd, ...(item.active_members ?? []), ...names]
    .some((field) => field?.toLowerCase().includes(query));
}

type Roster = { item: DashboardLegionListItem; names: string[] | null; checkedAt: number };
const ROSTER_RETRY_MS = 30_000;

function useLegionList(
  client: DashboardClient,
  legions: DashboardLegionListItem[],
  overview: LegionOverview | null,
  filters: typeof DEFAULT_FILTERS,
  kindFilter: (typeof LEGION_FILTERS)[number],
  query: string
) {
  const { owners, commanders, current, workspaces } = useMemo(() => {
    const owners = new Map(legions.map((item) => [item, commanderOf(item)]));
    const commanders = new Map<string, string>();
    const current = new Set<string>();
    for (const { key, label, current: active } of owners.values()) {
      if (key !== "legacy") commanders.set(key, label);
      if (active) current.add(key);
    }
    const labels = [...commanders.values(), "All", "Current session", LEGACY_COMMANDER];
    for (const [key, label] of commanders) {
      if (labels.indexOf(label) !== labels.lastIndexOf(label)) {
        commanders.set(key, `${label} · ${key.slice("commander:".length)}`);
      }
    }
    const workspaces = [...new Set(legions.map((item) => item.cwd).filter(Boolean))].sort();
    return { owners, commanders, current, workspaces };
  }, [legions]);
  const candidates = useMemo(() => legions.filter((item) => {
    const owner = owners.get(item)!.key;
    return (kindFilter === "All" || kindLabel(item) === kindFilter) &&
      (!filters.cwd || filters.cwd === item.cwd) &&
      (!filters.commander || (filters.commander === "current" ? current.has(owner) : filters.commander === owner)) &&
      matchesStatus(item, filters.status);
  }).sort((a, b) => compareLegions(a, b, filters.sort)), [legions, kindFilter, filters, owners, current]);

  // Summaries omit inactive members. Resolve missing names after typing pauses,
  // keeping a single batch in flight across keystrokes and polling refreshes.
  const [index, setIndex] = useState({ client, busy: false, rosters: new Map<string, Roster>() });
  const { results, missing, incomplete } = useMemo(() => {
    const missing: DashboardLegionListItem[] = [];
    let incomplete = false;
    const results = candidates.filter((item) => {
      if (!query) return true;
      const selected = overview?.legion.legionId === item.legion_id;
      const entry = index.rosters.get(item.legion_id);
      const cached = index.client === client && entry && entry.item.updated_at === item.updated_at &&
        entry.item.counts.total === item.counts.total ? entry : undefined;
      const names = selected ? overview.members.map((member) => member.name) : cached?.names ?? [];
      if (matchesSearch(item, query, names)) return true;
      // Missions can have named coordinators omitted from both counts and active_members.
      const allCandidatesKnown = item.kind === "wargame" && item.counts.total === item.active_members?.length;
      if (!selected && !cached?.names && (!allCandidatesKnown || "coordinator".includes(query))) {
        if (entry?.names === null && Date.now() - entry.checkedAt < ROSTER_RETRY_MS) incomplete = true;
        else missing.push(item);
      }
      return false;
    });
    // Polling can change the newest rows faster than a roster read completes.
    const lastCheck = (item: DashboardLegionListItem) => index.rosters.get(item.legion_id)?.checkedAt ?? 0;
    missing.sort((a, b) => lastCheck(a) - lastCheck(b));
    return { results, missing, incomplete };
  }, [candidates, overview, query, index, client]);

  useEffect(() => {
    if (index.client !== client) {
      setIndex({ client, busy: false, rosters: new Map() });
      return;
    }
    if (!missing.length || index.busy) return;
    const timer = window.setTimeout(async () => {
      setIndex({ ...index, busy: true });
      const rosters = new Map(index.rosters);
      const visibleIds = new Set(legions.map((item) => item.legion_id));
      for (const id of rosters.keys()) {
        if (!visibleIds.has(id)) rosters.delete(id);
      }
      await Promise.all(missing.slice(0, 4).map(async (item) => {
        try {
          const detail = await client.getLegionOverview(item.legion_id);
          rosters.set(item.legion_id, { item, names: detail.members.map((member) => member.name), checkedAt: Date.now() });
        } catch {
          rosters.set(item.legion_id, { item, names: null, checkedAt: Date.now() });
        }
      }));
      setIndex((previous) => previous.client === client ? { client, busy: false, rosters } : previous);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [client, legions, missing, index]);

  const groups = new Map<string, DashboardLegionListItem[]>();
  for (const item of results) {
    const key = filters.group ? owners.get(item)!.key : "";
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return { results, searching: missing.length > 0, incomplete, commanders, current, workspaces, groups };
}

export type LiveTaskSummaryMap = Record<
  string,
  { headline?: string; liveness?: string; startedAt?: string }
>;

export interface FocusLegionRequest {
  legionId: string;
  nonce: number;
}

interface LegionViewProps {
  client: DashboardClient;
  focusRequest?: FocusLegionRequest | null;
  returnToCommander?: CommanderReturnProps;
  onLeaveCommander?: () => void;
  isNarrow: boolean;
  nowMs: number;
  liveByTaskId: LiveTaskSummaryMap;
  refreshTick?: number;
  onRefreshingChange?: (refreshing: boolean) => void;
  onJumpToTask: (taskId: string) => void;
  onLegionsMeta?: (activeCount: number, workingCount: number) => void;
  onLoadError?: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export const LegionView: React.FC<LegionViewProps> = ({
  client,
  focusRequest,
  returnToCommander,
  onLeaveCommander,
  isNarrow,
  nowMs,
  liveByTaskId,
  refreshTick = 0,
  onRefreshingChange,
  onJumpToTask,
  onLegionsMeta,
  onLoadError,
  onToast,
}) => {
  const [legions, setLegions] = useState<DashboardLegionListItem[]>([]);
  const [kindFilter, setKindFilter] = useState<(typeof LEGION_FILTERS)[number]>("All");
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [search, setSearch] = useState("");
  const [popover, setPopover] = useState<"search" | "filters" | null>(null);
  const popoverId = useId();
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLButtonElement>(null);
  const [canMutate, setCanMutate] = useState(client.capabilities.canMutateLegions);
  const [selectedId, setSelectedId] = useState<string | null>(focusRequest?.legionId ?? null);
  const showCommanderReturn = returnToCommander && selectedId === focusRequest?.legionId;
  useEffect(() => {
    if (returnToCommander && !showCommanderReturn) onLeaveCommander?.();
  }, [returnToCommander, showCommanderReturn, onLeaveCommander]);
  const [tab, setTab] = useState<LegionTab>("overview");
  const [overview, setOverview] = useState<LegionOverview | null>(null);
  const [board, setBoard] = useState<DashboardLegionBoardResponse | null>(null);
  const pendingAttach = useRef(Promise.resolve());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [boardChannel, setBoardChannel] = useState<string | undefined>(undefined);
  const [composerPrefill, setComposerPrefill] = useState<string | undefined>(undefined);
  const [highlightedMember, setHighlightedMember] = useState<string | null>(null);
  const [decisionModalTaskId, setDecisionModalTaskId] = useState<string | null>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [finishOutcome, setFinishOutcome] = useState<LegionOutcome>("completed");
  const [finishingId, setFinishingId] = useState<string | null>(null);
  const finishing = finishingId !== null && finishingId === selectedId;
  const finishBtnRef = useRef<HTMLButtonElement>(null);
  const finishPopoverRef = useRef<HTMLDivElement>(null);
  const tablistRef = useRef<HTMLElement>(null);
  const pendingFinishFocusRef = useRef<"finish-btn" | "active-tab" | null>(null);

  const sidebarId = useId();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (isNarrow && !drawerOpen) setPopover(null);
    if (!drawerOpen) return;
    if (!isNarrow) {
      setDrawerOpen(false);
      return;
    }
    closeRef.current?.focus();
    return () => { triggerRef.current?.focus(); };
  }, [drawerOpen, isNarrow]);

  useEffect(() => {
    if (!popover && !drawerOpen) return;
    const trigger = popover === "search" ? searchRef : filterRef;
    const panel = popoverRef.current;
    panel?.querySelector<HTMLElement>('input, [role="combobox"]')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (popover) {
        event.preventDefault();
        setPopover(null);
        trigger.current?.focus();
      } else setDrawerOpen(false);
    };
    const outside = (event: Event) => {
      const target = event.target;
      if (!panel || !(target instanceof Node) || panel.contains(target) ||
          searchRef.current?.contains(target) || filterRef.current?.contains(target)) return;
      // Keep the result under the pointer until its click is dispatched.
      if (popover === "search" && event.type !== "click" && target instanceof Element &&
          target.closest(".task-list-scroll")) return;
      // DropdownSelect portals its options to document.body.
      const listId = panel.querySelector('[role="combobox"][aria-expanded="true"]')?.getAttribute("aria-controls");
      if (listId && document.getElementById(listId)?.contains(target)) return;
      setPopover(null);
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("click", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("click", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [drawerOpen, popover]);

  // Create legion modal
  const [showCreate, setShowCreate] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [newCwd, setNewCwd] = useState("");
  const [creating, setCreating] = useState(false);
  const createTitleInputRef = useRef<HTMLInputElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!showCreate) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    createTitleInputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        setShowCreate(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      const isFocusable = (el: HTMLElement | null): el is HTMLElement =>
        Boolean(
          el &&
            el !== document.body &&
            el !== document.documentElement &&
            el.isConnected &&
            !el.hasAttribute("disabled") &&
            !el.closest("[inert]")
        );
      if (isFocusable(opener)) {
        opener.focus();
        if (document.activeElement === opener) return;
      }
      if (isFocusable(triggerRef.current)) {
        triggerRef.current.focus();
        if (document.activeElement === triggerRef.current) return;
      }
      const root = workspaceRef.current;
      if (root) {
        const candidates = root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"]), a[href], input:not([disabled])'
        );
        for (const el of candidates) {
          if (el.closest(".modal-backdrop") || !isFocusable(el)) continue;
          el.focus();
          if (document.activeElement === el) return;
        }
      }
    };
  }, [showCreate]);

  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  // Parent clock ticks can replace callbacks faster than the polling interval.
  const callbacksRef = useRef({ onLegionsMeta, onRefreshingChange, onLoadError });
  callbacksRef.current = { onLegionsMeta, onRefreshingChange, onLoadError };
  const selectedIdRef = useRef<string | null>(selectedId);
  const explicitFocusRef = useRef(false);
  const pendingForceRef = useRef<{ silent?: boolean; forceLegionId?: string } | null>(null);
  const refreshAllRef = useRef<
    (opts?: { silent?: boolean; forceLegionId?: string }) => Promise<void>
  >(async () => undefined);

  const selectLegion = useCallback((id: string | null) => {
    if (selectedIdRef.current === id) return;
    selectedIdRef.current = id;
    setSelectedId(id);
    setOverview(null);
    setBoard(null);
    setBoardChannel(undefined);
    setComposerPrefill(undefined);
    setHighlightedMember(null);
    setDecisionModalTaskId(null);
    pendingFinishFocusRef.current = null;
    setConfirmFinish(false);
    setFinishOutcome("completed");
    setError(null);
    setLoading(true);
  }, []);

  const refreshAll = useCallback(
    async (opts?: { silent?: boolean; forceLegionId?: string }) => {
      if (!mountedRef.current) return;
      if (opts?.forceLegionId) {
        explicitFocusRef.current = true;
        selectLegion(opts.forceLegionId);
      }
      if (inFlightRef.current) {
        if (opts?.forceLegionId || !opts?.silent) {
          pendingForceRef.current = {
            silent: opts?.silent,
            forceLegionId: opts?.forceLegionId ?? pendingForceRef.current?.forceLegionId,
          };
        }
        return;
      }
      inFlightRef.current = true;
      if (!opts?.silent) callbacksRef.current.onRefreshingChange?.(true);
      try {
        const listRes = await client.listLegions(50);
        if (!mountedRef.current || pendingForceRef.current?.forceLegionId) return;
        setLegions(listRes.legions);
        setCanMutate(listRes.can_mutate_legions);
        const activeCount = listRes.legions.filter((s) => s.status === "active").length;
        const workingCount = listRes.legions.reduce((acc, s) => acc + s.counts.working, 0);
        callbacksRef.current.onLegionsMeta?.(activeCount, workingCount);

        const currentSelected = selectedIdRef.current;
        // A bounded list can omit a Legion that the overview and board still resolve.
        const keepSelection = explicitFocusRef.current ||
          listRes.legions.some((s) => s.legion_id === currentSelected);
        const targetId = currentSelected && keepSelection ? currentSelected : listRes.legions[0]?.legion_id ?? null;

        selectLegion(targetId);
        if (targetId) {
          const [ovRes, bdRes] = await Promise.all([
            client.getLegionOverview(targetId),
            client.getLegionBoard({ legionId: targetId, limit: 300 }),
          ]);
          if (!mountedRef.current || selectedIdRef.current !== targetId) return;
          setOverview(ovRes);
          if (!ovRes.humanInterventions?.length) setDecisionModalTaskId(null);
          setBoard(bdRes);
        }
        setError(null);
      } catch (err) {
        if (!mountedRef.current || pendingForceRef.current?.forceLegionId) return;
        callbacksRef.current.onLoadError?.();
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith("Legion not found:")) explicitFocusRef.current = false;
        setError(message);
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          if (!pendingForceRef.current?.forceLegionId) setLoading(false);
          callbacksRef.current.onRefreshingChange?.(false);
          const queued = pendingForceRef.current;
          if (queued) {
            pendingForceRef.current = null;
            void refreshAllRef.current(queued);
          }
        } else {
          pendingForceRef.current = null;
        }
      }
    },
    [client, selectLegion]
  );
  refreshAllRef.current = refreshAll;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingForceRef.current = null;
      callbacksRef.current.onRefreshingChange?.(false);
    };
  }, []);

  // Initial load on mount / client change.
  const lastFocusNonceRef = useRef<number | null>(focusRequest?.nonce ?? null);
  useEffect(() => {
    lastFocusNonceRef.current = focusRequest?.nonce ?? null;
    void refreshAll({ forceLegionId: focusRequest?.legionId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  // Explicit focus requests from repeat marshai_dashboard({ legion_id }) calls.
  useEffect(() => {
    if (!focusRequest) {
      lastFocusNonceRef.current = null;
      return;
    }
    if (focusRequest.nonce === lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = focusRequest.nonce;
    void refreshAll({ forceLegionId: focusRequest.legionId });
  }, [focusRequest, refreshAll]);

  // Manual topbar refresh / legion_id-less bootstrap refresh preserves user's selected legion.
  const lastRefreshTickRef = useRef(refreshTick);
  useEffect(() => {
    if (refreshTick !== lastRefreshTickRef.current) {
      lastRefreshTickRef.current = refreshTick;
      void refreshAll();
    }
  }, [refreshTick, refreshAll]);

  const hasWorking = legions.some((s) => s.counts.working > 0);
  useDashboardPolling(refreshAll, hasWorking ? 2500 : 4000);

  const handleCreateLegion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newCwd.trim() || creating) return;
    setCreating(true);
    try {
      const res = (await client.runLegionAction({
        action: "create",
        title: newTitle.trim(),
        goal: newGoal.trim() || undefined,
        cwd: newCwd.trim(),
      })) as { legion?: { legionId: string } };
      setShowCreate(false);
      setNewTitle("");
      setNewGoal("");
      setNewCwd("");
      onToast("Legion created", "success");
      await refreshAll({ forceLegionId: res.legion?.legionId });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCreating(false);
    }
  };

  const canManageMission = canMutate && overview?.legion.kind !== "wargame";
  const showFinishConfirm = canManageMission && overview?.legion.status === "active" && confirmFinish;

  useEffect(() => {
    if (showFinishConfirm) {
      finishPopoverRef.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus();
      return;
    }
    if (finishing) return;
    const target = pendingFinishFocusRef.current;
    if (!target) return;
    pendingFinishFocusRef.current = null;
    if (
      document.activeElement &&
      document.activeElement !== document.body &&
      document.activeElement !== document.documentElement
    ) {
      return;
    }
    if (target === "finish-btn" && finishBtnRef.current && !finishBtnRef.current.disabled) {
      finishBtnRef.current.focus();
    } else {
      tablistRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
    }
  }, [showFinishConfirm, finishing, overview?.legion.status]);

  useEffect(() => {
    if (!showFinishConfirm) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (showCreate || popover || drawerOpen || decisionModalTaskId) return;
      event.preventDefault();
      pendingFinishFocusRef.current = "finish-btn";
      setConfirmFinish(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showFinishConfirm, decisionModalTaskId, drawerOpen, popover, showCreate]);

  const handleFinish = async () => {
    if (!selectedId || finishing || !showFinishConfirm) return;
    const targetLegionId = selectedId;
    const chosenOutcome = finishOutcome;
    setFinishingId(targetLegionId);
    pendingFinishFocusRef.current = null;
    setConfirmFinish(false);
    try {
      await client.runLegionAction({
        action: "finish",
        legion_id: targetLegionId,
        outcome: chosenOutcome,
        summary: `Marked ${chosenOutcome} from MarshAI dashboard`,
      });
      onToast(`Legion marked ${legionOutcomeLabel("finished", chosenOutcome).toLowerCase()}`, "success");
      if (mountedRef.current && selectedIdRef.current === targetLegionId) {
        pendingFinishFocusRef.current = "active-tab";
      }
      await refreshAll({ silent: true });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
      if (mountedRef.current && selectedIdRef.current === targetLegionId) {
        pendingFinishFocusRef.current = "finish-btn";
      }
    } finally {
      setFinishingId((id) => (id === targetLegionId ? null : id));
    }
  };

  const jumpToMember = useCallback((name: string) => {
    setHighlightedMember(name);
    setTab("members");
  }, []);

  const attach = (ref: LegionRef, mode: "attach" | "copy") => {
    if (!overview) return;
    const { label, text } = describeRef(ref, overview);
    const copy = async (failure: string) => {
      const ok = await copyText(text);
      onToast(ok ? `Copied ${label} ref` : failure, ok ? "success" : "error");
    };
    if (mode === "copy" || !client.capabilities.canUpdateModelContext) {
      void copy("Copy failed");
      return;
    }

    pendingAttach.current = pendingAttach.current.then(async () => {
      const ok = await client.syncAttachedContext([text]).catch(() => false);
      if (ok) onToast(`Attached ${label} to chat`, "success");
      else await copy("Attach failed");
    });
  };

  const query = search.trim().toLowerCase();
  const { results, searching, incomplete, commanders, current, workspaces, groups } =
    useLegionList(client, legions, overview, filters, kindFilter, query);
  const filtered = !!filters.commander || !!filters.cwd || filters.status !== "All";
  const narrowed = !!query || filtered;
  const filterActive = filtered || filters.sort !== DEFAULT_FILTERS.sort || filters.group;
  const resetFilters = () => {
    setKindFilter("All");
    setFilters(DEFAULT_FILTERS);
    setSearch("");
    setPopover(null);
    filterRef.current?.focus();
  };
  const options = (values: string[]) => values.map((value) => ({ value, label: value }));

  return (
    <main ref={workspaceRef} className={`workspace legion-workspace ${isNarrow ? "narrow" : "split"}`}>
      {isNarrow && (
        <div
          className={`legion-drawer-backdrop ${drawerOpen ? "open" : ""}`}
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
      )}
      <aside
        id={sidebarId}
        aria-label="Legions"
        className="list-pane legion-sidebar"
        inert={isNarrow && !drawerOpen}
      >
        <div className="legion-sidebar-head">
          <span className="strong sm">Legions</span>
          <span className="mono muted xs">
            {kindFilter === "All" && !narrowed ? legions.length : `${results.length} / ${legions.length}`}
          </span>
          <span className="meta-spacer" />
          {canMutate && (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                setDrawerOpen(false);
                setShowCreate(true);
              }}
            >
              <PlusIcon size={11} /> New
            </button>
          )}
          {isNarrow && (
            <button
              ref={closeRef}
              type="button"
              className="icon-btn ghost xs"
              aria-label="Close Legion list"
              onClick={() => setDrawerOpen(false)}
            >
              <CloseIcon size={14} />
            </button>
          )}
        </div>

        <div className="legion-list-tools">
          <div className="segmented legion-kind-filter" role="group" aria-label="Filter legions by type">
            {LEGION_FILTERS.map((filter) => (
              <button
                key={filter}
                type="button"
                aria-pressed={kindFilter === filter}
                className={kindFilter === filter ? "active" : ""}
                onClick={() => setKindFilter(filter)}
              >
                {filter}
              </button>
            ))}
          </div>
          <button
            type="button"
            ref={searchRef}
            className="icon-btn legion-list-trigger"
            aria-label="Search legions"
            aria-description={query ? `Searching for ${search}` : undefined}
            title={query ? `Search legions · ${search}` : "Search legions"}
            aria-haspopup="dialog"
            aria-expanded={popover === "search"}
            aria-controls={popover === "search" ? popoverId : undefined}
            onClick={() => setPopover(popover === "search" ? null : "search")}
          >
            <SearchIcon />
            {query && <span className="legion-filter-dot" />}
          </button>
          <button
            type="button"
            ref={filterRef}
            className="icon-btn legion-list-trigger"
            aria-label="Filter & Sort"
            aria-description={filterActive ? "Custom filters or sorting active" : undefined}
            title="Filter & Sort"
            aria-haspopup="dialog"
            aria-expanded={popover === "filters"}
            aria-controls={popover === "filters" ? popoverId : undefined}
            onClick={() => setPopover(popover === "filters" ? null : "filters")}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10" />
              <circle cx="9" cy="6" r="2" /><circle cx="15" cy="12" r="2" /><circle cx="9" cy="18" r="2" />
            </svg>
            {filterActive && <span className="legion-filter-dot" />}
          </button>
        </div>

        {popover && (
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label={popover === "search" ? "Search legions" : "Filter & Sort"}
            className="legion-list-popover"
          >
            {popover === "search" ? (
              <div className="legion-list-search">
                <div className="search-wrap">
                  <SearchIcon className="search-icon" size={13} />
                  <input
                    className="search-input"
                    type="search"
                    aria-label="Search legions"
                    placeholder="Search legions or members…"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        setPopover(null);
                        searchRef.current?.focus();
                      }
                    }}
                  />
                </div>
                <button
                  type="button"
                  aria-label="Clear search"
                  title="Clear search"
                  className="icon-btn xs ghost"
                  onClick={() => {
                    setSearch("");
                    setPopover(null);
                    searchRef.current?.focus();
                  }}
                >
                  <CloseIcon size={13} />
                </button>
              </div>
            ) : (
              <>
                <div className="legion-list-popover-head">
                  <strong className="sm">Filter &amp; Sort</strong>
                  <button type="button" className="btn xs ghost" onClick={resetFilters}>Reset</button>
                </div>
                <div className="legion-filter-fields">
                  <span>Commander</span>
                  <DropdownSelect
                    className="full xs" ariaLabel="Commander" value={filters.commander}
                    options={[
                      { value: "", label: "All" },
                      { value: "current", label: "Current session", disabled: !current.size },
                      ...[...commanders].map(([value, label]) => ({ value, label })),
                      { value: "legacy", label: LEGACY_COMMANDER },
                    ]}
                    onChange={(commander) => setFilters({ ...filters, commander })}
                  />
                  <span>Status</span>
                  <DropdownSelect
                    className="full xs" ariaLabel="Status" value={filters.status} options={options(STATUS_FILTERS)}
                    onChange={(status) => setFilters({ ...filters, status })}
                  />
                  <span>Workspace</span>
                  <DropdownSelect
                    className="full xs" ariaLabel="Workspace" value={filters.cwd}
                    options={[{ value: "", label: "All" }, ...options(workspaces)]}
                    onChange={(cwd) => setFilters({ ...filters, cwd })}
                  />
                  <span>Sort</span>
                  <DropdownSelect
                    className="full xs" ariaLabel="Sort" value={filters.sort} options={options(SORT_ORDERS)}
                    onChange={(sort) => setFilters({ ...filters, sort })}
                  />
                </div>
                <label className="legion-group-toggle">
                  <input
                    type="checkbox"
                    checked={filters.group}
                    onChange={(event) => setFilters({ ...filters, group: event.target.checked })}
                  />
                  Group by Commander
                </label>
              </>
            )}
          </div>
        )}

        <div className={`task-list-scroll${popover === "search" ? " legion-search-open" : ""}`}>
          {incomplete && <div role="status" className="muted xs">Some member names could not be searched.</div>}
          {loading && legions.length === 0 ? (
            <div className="panel-loading">
              <span className="spinner-xs" /> Loading legions…
            </div>
          ) : legions.length === 0 ? (
            <div className="sidebar-empty-note">
              <div className="sidebar-empty-title">No legions yet</div>
              <div className="muted xs">
                Active and completed multi-agent legions appear here.
              </div>
            </div>
          ) : !results.length && searching ? (
            <div className="panel-loading" role="status">Searching members…</div>
          ) : results.length === 0 ? (
            <div className="sidebar-empty-note" role="status">
              <div className="sidebar-empty-title">
                {narrowed ? "No matching legions" : kindFilter === "Wargame" ? "No wargames" : "No missions"}
              </div>
              {narrowed ? (
                <button type="button" className="btn xs ghost" onClick={resetFilters}>Reset filters</button>
              ) : <div className="muted xs">Select All to see every legion.</div>}
            </div>
          ) : (
            <div className="task-card-list">
              {[...groups].map(([key, items]) => (
                <React.Fragment key={key}>
                  {key && (
                    <div className="task-group-header">
                      <span className="truncate">{commanders.get(key) ?? LEGACY_COMMANDER}</span>
                    </div>
                  )}
                  {items.map((s) => (
                    <button
                      key={s.legion_id}
                      type="button"
                      className={`task-card legion-card ${selectedId === s.legion_id ? "selected" : ""}`}
                      aria-current={selectedId === s.legion_id}
                      onClick={() => {
                        setDrawerOpen(false);
                        void refreshAll({ forceLegionId: s.legion_id });
                      }}
                    >
                      <div className="task-card-top">
                        <div className="task-card-title-wrap">
                          <span
                            className={`status-dot ${s.status === "active" && s.counts.working > 0 ? "pulse" : ""}`}
                            style={{
                              color:
                                s.status === "finished"
                                  ? legionOutcomeDotColor(s.outcome)
                                  : s.counts.working > 0
                                    ? "var(--marsh-info)"
                                    : "var(--marsh-text-muted)",
                            }}
                          />
                          <span className="task-card-title">{s.title}</span>
                        </div>
                        <span className="chip subtle">{kindLabel(s)}</span>
                        <span className="mono xs muted">{s.progress_pct}%</span>
                      </div>
                      {s.goal && <div className="task-card-snippet">{s.goal}</div>}
                      <div className="task-card-foot">
                        {s.status === "finished" ? (
                          <>
                            <span className={legionOutcomeChipClass(s.status, s.outcome)}>
                              {legionOutcomeLabel(s.status, s.outcome)}
                            </span>
                            <span className="xs muted">{s.counts.total} members</span>
                          </>
                        ) : (
                          <span className="xs muted">
                            {s.counts.working > 0 ? `${s.counts.working} active` : "active"}
                            {" · "}
                            {s.counts.total} members
                          </span>
                        )}
                        {waitingCount(s) > 0 && (
                          <span className="chip warn">{waitingCount(s)} waiting for human</span>
                        )}
                        {s.stalls_count > 0 && (
                          <span className="xs warn inline-flex-gap">
                            <AlertIcon size={10} /> {s.stalls_count}
                          </span>
                        )}
                        <span className="meta-spacer" />
                        <span className="mono muted xs">{formatRelativeAge(s.updated_at, nowMs)}</span>
                      </div>
                    </button>
                  ))}
                </React.Fragment>
              ))}
            </div>
          )}
        </div>
      </aside>

      <section className="detail-pane legion-detail-pane" inert={isNarrow && drawerOpen}>
        {(overview || isNarrow || showCommanderReturn) && (
          <header className="legion-compact-header">
            <div className="legion-compact-row">
              <span className="legion-menu-slot" inert={!isNarrow}>
                <button
                  ref={triggerRef}
                  type="button"
                  className="icon-btn ghost legion-menu-trigger"
                  aria-label="Toggle Legion list"
                  title="Legions"
                  aria-controls={sidebarId}
                  aria-expanded={isNarrow && drawerOpen}
                  disabled={!isNarrow}
                  onClick={() => setDrawerOpen((open) => !open)}
                >
                  <PanelLeftOpenIcon size={14} />
                </button>
              </span>
              <h2 className="legion-title truncate">{overview?.legion.title ?? "Legions"}</h2>
              {overview?.legion.status === "finished" && (
                <span className={legionOutcomeChipClass(overview.legion.status, overview.legion.outcome)}>
                  {legionOutcomeLabel(overview.legion.status, overview.legion.outcome)}
                </span>
              )}
              <span className="meta-spacer" />

              <div className="legion-head-actions">
                {canManageMission && overview?.legion.status === "active" && !confirmFinish && (
                  <button
                    ref={finishBtnRef}
                    type="button"
                    className="btn xs ghost"
                    disabled={finishing}
                    onClick={() => {
                      setFinishOutcome("completed");
                      setConfirmFinish(true);
                    }}
                    title="Mark legion finished"
                  >
                    <CheckIcon size={11} /> {finishing ? "Finishing…" : "Finish"}
                  </button>
                )}
              </div>
              {showCommanderReturn && <CommanderReturnCapsule {...returnToCommander} />}
            </div>

            {showFinishConfirm && overview && (
              <div ref={finishPopoverRef} className="inline-popover danger">
                <div className="xs" role="alert">
                  Finish <strong>{overview.legion.title}</strong>? This can't be undone.
                  {overview.counts.working > 0 && (
                    <strong>
                      {" "}{overview.counts.working} {overview.counts.working === 1 ? "member is" : "members are"} still working.
                    </strong>
                  )}
                </div>
                <div className="finish-outcome-row">
                  <span className="xs muted">Outcome</span>
                  <div
                    className="segmented xs"
                    role="radiogroup"
                    aria-label="Finish outcome"
                    onKeyDown={(e) => {
                      const step =
                        e.key === "ArrowRight" || e.key === "ArrowDown"
                          ? 1
                          : e.key === "ArrowLeft" || e.key === "ArrowUp"
                            ? -1
                            : 0;
                      if (!step) return;
                      e.preventDefault();
                      const idx = FINISH_OUTCOMES.findIndex((opt) => opt.value === finishOutcome);
                      const next = FINISH_OUTCOMES[(idx + step + FINISH_OUTCOMES.length) % FINISH_OUTCOMES.length]!;
                      setFinishOutcome(next.value);
                      const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                      buttons[(idx + step + FINISH_OUTCOMES.length) % FINISH_OUTCOMES.length]?.focus();
                    }}
                  >
                    {FINISH_OUTCOMES.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        tabIndex={finishOutcome === opt.value ? 0 : -1}
                        aria-checked={finishOutcome === opt.value}
                        className={finishOutcome === opt.value ? "active" : ""}
                        onClick={() => setFinishOutcome(opt.value)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="form-actions">
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => {
                      pendingFinishFocusRef.current = "finish-btn";
                      setConfirmFinish(false);
                    }}
                  >
                    Cancel
                  </button>
                  <button type="button" className="btn xs danger" onClick={() => void handleFinish()}>
                    Confirm Finish
                  </button>
                </div>
              </div>
            )}

            {overview && (
              <nav ref={tablistRef} className="legion-underline-tabs" role="tablist" aria-label="Legion views">
                {(
                  [
                    { id: "overview", label: "Overview" },
                    {
                      id: "board",
                      label: "Board",
                      count: overview.counts.messages,
                    },
                    {
                      id: "members",
                      label: "Members",
                      count: overview.members.length,
                    },
                    { id: "graph", label: "Flow" },
                    { id: "raw", label: "Raw" },
                  ] as Array<{ id: LegionTab; label: string; count?: number }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={tab === item.id}
                    className={`sw-utab ${tab === item.id ? "active" : ""}`}
                    onClick={() => setTab(item.id)}
                  >
                    <span>{item.label}</span>
                    {item.count !== undefined && <span className="sw-utab-count">{item.count}</span>}
                  </button>
                ))}
              </nav>
            )}
          </header>
        )}
        {error && <div className="callout err margin-sm">{error}</div>}

        {!overview && !error && (
          <div className="detail-empty">
            <div className="empty-emblem is-king">
              <CrownIcon size={26} />
            </div>
            <div className="detail-empty-title">
              {loading ? "Loading legion…" : "No active legion"}
            </div>
            <div className="muted sm detail-empty-sub">
              {canMutate ? (
                <>
                  Launch a coordinated multi-agent legion with <code>marshai_mission</code>, or create one directly here.
                </>
              ) : (
                <>
                  Launch a coordinated multi-agent legion with <code>marshai_mission</code> in your host agent to watch live board handoffs and progress here.
                </>
              )}
            </div>
            {canMutate && !isNarrow && (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => setShowCreate(true)}
              >
                <PlusIcon size={13} /> New Legion
              </button>
            )}
          </div>
        )}
        {overview && (
          <LegionRefContext value={{ attach }}>
            <HumanInterventionBanner
              client={client}
              legionId={overview.legion.kind === "wargame" ? undefined : overview.legion.legionId}
              finished={overview.legion.status === "finished"}
              interventions={overview.humanInterventions}
              onOpenModal={setDecisionModalTaskId}
              canMutate={canManageMission}
              onRefresh={() => refreshAll()}
              onToast={onToast}
            />
            {!!overview.humanInterventions?.length && (
              <HumanDecisionModal
                client={client}
                legionId={overview.legion.kind === "wargame" ? undefined : overview.legion.legionId}
                finished={overview.legion.status === "finished"}
                items={overview.humanInterventions}
                taskId={decisionModalTaskId}
                onSelect={setDecisionModalTaskId}
                canMutate={canManageMission}
                onRefresh={() => refreshAll()}
                onToast={onToast}
              />
            )}
            <div key={`${selectedId ?? "none"}-${tab}`} className="legion-tab-content tab-transition-panel">
              {tab === "overview" && (
                <LegionOverviewTab
                  isNarrow={isNarrow}
                  onOpenDecision={setDecisionModalTaskId}
                  client={client}
                  canMutate={canMutate}
                  onRefresh={() => refreshAll()}
                  overview={overview}
                  nowMs={nowMs}
                  liveByTaskId={liveByTaskId}
                  onJumpToBoard={(ch) => {
                    setBoardChannel(ch);
                    setTab("board");
                  }}
                  onJumpToMember={jumpToMember}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "board" && (
                <LegionBoardTab
                  client={client}
                  legionId={overview.legion.legionId}
                  channels={board?.channels ?? overview.legion.channels}
                  members={overview.members}
                  messages={board?.messages ?? overview.latestMessages}
                  initialChannel={boardChannel}
                  composerPrefill={composerPrefill}
                  onComposerPrefillConsumed={() => setComposerPrefill(undefined)}
                  canMutate={canManageMission && overview.legion.status === "active"}
                  nowMs={nowMs}
                  onRefresh={() => refreshAll({ silent: true })}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "members" && (
                <LegionMembersTab
                  client={client}
                  legionId={overview.legion.legionId}
                  members={overview.members}
                  messages={board?.messages ?? overview.latestMessages}
                  liveByTaskId={liveByTaskId}
                  highlightedMember={highlightedMember}
                  canMutate={canManageMission && overview.legion.status === "active"}
                  interventions={overview.humanInterventions}
                  onShowIntervention={setDecisionModalTaskId}
                  nowMs={nowMs}
                  onRefresh={() => refreshAll()}
                  onPingMember={(name) => {
                    setComposerPrefill(`@${name} `);
                    setTab("board");
                  }}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "graph" && (
                <LegionGraphTab
                  overview={overview}
                  members={overview.members}
                  messages={board?.messages ?? overview.latestMessages}
                  liveByTaskId={liveByTaskId}
                  onJumpToMember={jumpToMember}
                  onJumpToTask={onJumpToTask}
                  onToast={onToast}
                />
              )}
              {tab === "raw" && (
                <LegionRawTab
                  client={client}
                  kind={overview.legion.kind}
                  legionId={overview.legion.legionId}
                  refreshTick={refreshTick}
                  onToast={onToast}
                />
              )}
            </div>
          </LegionRefContext>
        )}
      </section>

      {showCreate && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Create Legion"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowCreate(false);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              setShowCreate(false);
            }
          }}
        >
          <form className="modal-card" onSubmit={(e) => void handleCreateLegion(e)}>
            <div className="modal-head">
              <div className="strong">New Legion</div>
              <button
                type="button"
                className="icon-btn ghost xs"
                onClick={() => setShowCreate(false)}
                aria-label="Close"
              >
                <CloseIcon size={14} />
              </button>
            </div>
            <div className="modal-body form-stack">
              <label className="form-field">
                <span className="xs muted">Title</span>
                <input
                  ref={createTitleInputRef}
                  type="text"
                  className="input sm"
                  placeholder="e.g. Release Readiness Audit"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  required
                />
              </label>
              <label className="form-field">
                <span className="xs muted">Goal (optional)</span>
                <textarea
                  className="composer-textarea"
                  rows={2}
                  placeholder="Observable outcome for the legion…"
                  value={newGoal}
                  onChange={(e) => setNewGoal(e.target.value)}
                />
              </label>
              <label className="form-field">
                <span className="xs muted">Repository cwd (absolute path)</span>
                <input
                  type="text"
                  className="input sm mono"
                  placeholder="/path/to/repo"
                  value={newCwd}
                  onChange={(e) => setNewCwd(e.target.value)}
                  required
                />
              </label>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn xs ghost" onClick={() => setShowCreate(false)}>
                Cancel
              </button>
              <button type="submit" className="btn xs primary" disabled={creating}>
                {creating ? "Creating…" : "Create Legion"}
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
};
