// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDashboardClient, type DashboardClient } from "../ui/src/client";
import { mockMcpHost } from "./ui-mcp-host";
import { LegionView } from "../ui/src/components/LegionView";
import { TaskDetail } from "../ui/src/components/TaskDetail";
import type {
  DashboardTaskItem, LegionActionRequest, LegionHumanIntervention, LegionMember, LegionOverview,
  WargameMatrixRow, WargameVerdict,
} from "../ui/src/types";
import * as utils from "../ui/src/utils";

let root: Root;
let container: HTMLDivElement;
const now = "2026-12-29T10:00:00Z";
const find = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function button(label: string, scope = "button") {
  const result = [...container.querySelectorAll<HTMLButtonElement>(scope)].find((node) =>
    (node.role === "tab" ? node.firstElementChild : node)?.textContent?.trim() === label
  );
  expect(result, label).toBeDefined();
  return result!;
}

async function click(label: string | HTMLElement) {
  await act(async () => (typeof label === "string" ? button(label) : label).click());
}

async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function poll() {
  await act(async () => { vi.advanceTimersByTime(4000); });
}

const reply: LegionHumanIntervention = {
  member: "dev", taskId: "reply-task", tier: "inline_reply", status: "waiting_for_human",
  reasonCode: "blocked", reason: "Which branch?", remediation: { message: "Reply with a branch." },
  cwd: "/repo", activeTakeover: true, updatedAt: now,
};
const auth: LegionHumanIntervention = {
  ...reply, member: "qa", taskId: "auth-task", tier: "lightweight_auth_trust", reasonCode: "needs_auth",
  reason: "Sign in first", remediation: { message: "Authenticate locally.", command: "codex login" },
};
const deep: LegionHumanIntervention = {
  ...reply, member: "ops", taskId: "deep-task", tier: "deep_takeover", reasonCode: "human_takeover",
  reason: "Edit the settings", remediation: { message: "Review edits.", command: "marshai takeover resume deep-task" },
  worktreePath: "/repo/checkout", editorUrl: "vscode://file/repo/checkout",
};

function worker(name: string, status: LegionMember["status"], id: string): LegionMember {
  return {
    name, status, role: "worker", cwd: "/repo", workspaceMode: "branch", taskIds: [id],
    lastTaskId: id, currentTaskId: status === "working" ? id : undefined, createdAt: now, updatedAt: now,
  };
}

function mission(items: LegionHumanIntervention[] = [reply, auth, deep]): LegionOverview {
  return {
    legion: {
      legionId: "team", kind: "mission", title: "Team", cwd: "/repo", status: "active", maxAutoWakeHops: 1,
      createdAt: now, updatedAt: now, channels: [{ name: "main", createdAt: now, members: [] }],
    },
    counts: {
      total: items.length, working: 0, waiting: 0, waitingForHuman: items.length, stopped: 0,
      killed: 0, messages: 0, doneCount: 0,
    },
    members: items.map(({ member, taskId }) => worker(member, "waiting_for_human", taskId)),
    humanInterventions: items, progressPct: 0, plan: null, view: null, latestMessages: [], stalls: [], recentScreenshots: [],
  };
}

function replyTask(): DashboardTaskItem {
  return {
    task_id: reply.taskId, kind: "run", status: "completed", title: "Choose a branch", executor: "codex",
    adapter: "codex", cwd: "/repo", cwd_name: "repo", created_at: now, updated_at: now, resume_children_count: 0,
    worktree: false, worktree_path: null, blockers_count: 1, changed_files_count: 0, has_raw_output: false,
    log_path: "/repo/output.log", log_bytes: 0, last_activity_at: null, liveness: "terminal",
    is_active: false, cancellable: false,
    human_intervention: {
      tier: reply.tier, reason_code: reply.reasonCode, reason: reply.reason,
      remediation: reply.remediation, active_takeover: true,
    },
  };
}

function harness(overview: LegionOverview, mutable = true) {
  const { legion, counts } = overview;
  const client = {
    capabilities: {
      canMutateLegions: mutable, canOpenExternalLink: true, canOpenFileInPane: true, canUpdateModelContext: false,
    },
    listLegions: vi.fn(async () => ({
      can_mutate_legions: mutable,
      legions: [{
        legion_id: legion.legionId, title: legion.title, kind: legion.kind, status: legion.status, counts,
        waiting_for_human_count: counts.waitingForHuman, updated_at: now, progress_pct: 0,
      }],
    })),
    getLegionOverview: vi.fn(async () => structuredClone(overview)),
    getLegionBoard: vi.fn(async () => ({ channels: legion.channels, messages: [] })),
    getExecutors: async () => ({ executors: [], default_executor: "" }),
    getLegionRaw: vi.fn(async (legion_id: string, file: string) => ({
      legion_id, file, exists: true, content: `raw ${file}`, bytes: 8, truncated: false,
    })),
    runLegionAction: vi.fn<DashboardClient["runLegionAction"]>(async () => ({ ok: true })),
    openFileInPane: vi.fn(async () => false),
    openExternalLink: vi.fn(async () => false),
    attachContextToChat: vi.fn(async () => true),
    startBackgroundConversation: vi.fn(),
  };
  const onToast = vi.fn();
  const onJumpToTask = vi.fn();
  const render = async (refreshTick = 0, isNarrow = true) => {
    await act(async () => root.render(createElement(LegionView, {
      client: client as unknown as DashboardClient, isNarrow, nowMs: Date.parse(now),
      liveByTaskId: {}, onJumpToTask, onToast, refreshTick,
    })));
  };
  return { client, render, onToast, onJumpToTask };
}

function taskHarness(overview: LegionOverview) {
  const { client, onToast } = harness(overview);
  const task = replyTask();
  const onTaskChanged = vi.fn();
  const getTaskDetail = vi.fn(async () => ({
    task: structuredClone(task), lineage: { parent: null, children: [] },
  }));
  const taskClient = {
    ...client, getTaskDetail,
    getTaskDiff: async () => ({ available: false, error: "Unavailable" }),
  } as unknown as DashboardClient;
  const render = async (listed = true) => {
    await act(async () => root.render(createElement(TaskDetail, {
      client: taskClient, taskId: task.task_id, taskSummary: listed ? structuredClone(task) : null,
      isNarrow: false, nowMs: Date.parse(now), onToast, onTaskChanged, onBack: vi.fn(), onSelectTask: vi.fn(),
    })));
  };
  return { client, task, render, getTaskDetail, onTaskChanged, onToast };
}

function trigger(label: string) {
  const el = [...container.querySelectorAll<HTMLButtonElement>(".intervention-trigger")]
    .find((node) => node.textContent?.includes(label));
  expect(el, label).toBeDefined();
  return el!;
}

const previous = () => find<HTMLButtonElement>('[aria-label="Previous decision"]');
const next = () => find<HTMLButtonElement>('[aria-label="Next decision"]');
const close = () => find<HTMLButtonElement>('[aria-label="Close decisions"]');

describe("Human decisions", () => {
  it.each(["mission", "task"])("keeps %s release locked across dismissal until the request finishes", async (screen) => {
    const overview = mission([reply]);
    const { render, client } = screen === "task" ? taskHarness(overview) : harness(overview);
    let finish!: () => void;
    client.runLegionAction.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ok: true });
    }));
    await render();
    await click(trigger("Which branch?"));
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledOnce();
    await click(close());
    expect(find(".decision-modal")).toBeNull();
    await click(trigger("Which branch?"));
    expect(button("Release").disabled).toBe(true);
    expect(find<HTMLInputElement>(".decision-modal input").disabled).toBe(true);
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(button("Release").disabled).toBe(false);
  });

  it.each(["mission", "task"])("restores a dismissed %s draft only for the same unresolved hold", async (screen) => {
    const overview = mission([reply]);
    const { render, client } = screen === "task" ? taskHarness(overview) : harness(overview);
    await render();
    await click(trigger("Which branch?"));
    await type(find(".decision-modal input"), "use main");
    await click(close());
    await poll();
    await click(trigger("Which branch?"));
    expect(find<HTMLInputElement>(".decision-modal input").value).toBe("use main");
    await click(close());
    overview.humanInterventions = [{ ...reply, updatedAt: "2026-12-29T11:15:00Z" }];
    await poll();
    await click(trigger("Which branch?"));
    expect(find<HTMLInputElement>(".decision-modal input").value).toBe("");
    expect(button("Reply & Resume").disabled).toBe(true);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it("selects the legacy clipboard text inside the open dialog and restores focus", async () => {
    const { render, onToast } = harness(mission([auth]), false);
    await render();
    await click(trigger("Sign in first"));
    const copyButton = button("Copy command");
    copyButton.focus();
    vi.stubGlobal("isSecureContext", false);
    const command = vi.fn(() => {
      const field = document.activeElement;
      return field instanceof HTMLTextAreaElement && field.parentElement === find("dialog[open]") &&
        field.value.slice(field.selectionStart, field.selectionEnd) === auth.remediation.command;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: command });
    try {
      await click(copyButton);
      expect(command).toHaveBeenCalledExactlyOnceWith("copy");
      expect(onToast).toHaveBeenCalledExactlyOnceWith("Copied command", "success");
      expect(document.activeElement).toBe(copyButton);
      expect(document.querySelector("textarea")).toBeNull();
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("keeps focus inside the dialog when a poll replaces or removes the focused hold", async () => {
    const overview = mission([reply, auth]);
    const { render } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    const modal = find("dialog[open]");
    const field = find(".decision-modal input");
    field.focus();
    overview.humanInterventions = [{ ...reply, updatedAt: "2026-12-29T11:15:00Z" }, auth];
    await poll();
    expect(field.isConnected).toBe(false);
    expect(modal.contains(document.activeElement)).toBe(true);
    find(".decision-modal input").focus();
    overview.humanInterventions = [auth];
    await poll();
    expect(find(".decision-modal-head").textContent).toContain("@qa");
    expect(modal.contains(document.activeElement)).toBe(true);
  });

  it("recovers focus when a poll finishes the mission and removes the handoff input", async () => {
    const overview = mission([deep]);
    const { render } = harness(overview);
    await render();
    await click(trigger("Edit the settings"));
    const modal = find("dialog[open]");
    const field = find('input[placeholder="Handoff note (optional)"]');
    field.focus();
    expect(document.activeElement).toBe(field);
    overview.legion.status = "finished";
    await poll();
    expect(find("dialog[open]")).toBe(modal);
    expect(field.isConnected).toBe(false);
    expect(find(".decision-modal-dock").textContent).toBe("Release lease");
    expect(modal.contains(document.activeElement)).toBe(true);
  });

  it("recovers focus without resetting scroll when a second hold removes the reply input", async () => {
    const overview = mission([reply]);
    const { render } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    const modal = find("dialog[open]");
    const field = find('input[placeholder="Your reply"]');
    const body = find(".decision-modal-body");
    field.focus();
    body.scrollTop = 42;
    await poll();
    expect(document.activeElement).toBe(field);
    overview.humanInterventions = [reply, { ...deep, member: reply.member }];
    await poll();
    expect(find("dialog[open]")).toBe(modal);
    expect(field.isConnected).toBe(false);
    expect(body.textContent).toContain("Release the first outstanding takeover");
    expect(body.scrollTop).toBe(42);
    expect(modal.contains(document.activeElement)).toBe(true);
  });

  it("remounts action buttons when polling advances to a different hold or enables continuation", async () => {
    const overview = mission([reply, auth]);
    const { render, client } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    const modal = find("dialog[open]");
    const oldRelease = button("Release");
    oldRelease.focus();
    overview.humanInterventions = [auth];
    await poll();
    expect(find(".decision-modal-head").textContent).toContain("@qa");
    expect(oldRelease.isConnected).toBe(false);
    expect(button("Release")).not.toBe(oldRelease);
    expect(modal.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(button("Release"));
    await act(async () => { oldRelease.click(); });
    expect(client.runLegionAction).not.toHaveBeenCalled();

    overview.humanInterventions = [reply, { ...deep, member: reply.member }];
    await poll();
    const releaseOnly = button("Release");
    overview.humanInterventions = [reply];
    await poll();
    expect(button("Reply & Resume")).not.toBe(releaseOnly);
  });

  it("remounts Copy command and Open checkout rows when polling advances between same-tier holds", async () => {
    const secondAuth = { ...auth, taskId: "auth-task-2", member: "qa2", remediation: { ...auth.remediation, command: "claude login" } };
    const secondDeep = { ...deep, taskId: "deep-task-2", member: "ops2", worktreePath: "/repo/checkout-2" };
    const overview = mission([auth, secondAuth, deep, secondDeep]);
    const { render, client } = harness(overview);
    await render();
    await click(trigger("Sign in first"));
    const modal = find("dialog[open]");

    const oldCopy = button("Copy command");
    oldCopy.focus();
    overview.humanInterventions = [secondAuth, deep, secondDeep];
    await poll();
    expect(oldCopy.isConnected).toBe(false);
    expect(button("Copy command")).not.toBe(oldCopy);
    expect(modal.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(button("Copy command"));

    await click(next());
    const oldCheckout = button("Open checkout");
    oldCheckout.focus();
    overview.humanInterventions = [secondAuth, secondDeep];
    await poll();
    expect(oldCheckout.isConnected).toBe(false);
    expect(button("Open checkout")).not.toBe(oldCheckout);
    expect(modal.contains(document.activeElement)).toBe(true);
    await act(async () => { oldCheckout.click(); });
    expect(client.openFileInPane).not.toHaveBeenCalled();
  });

  it("returns focus to a surviving trigger or panel control when the opener is removed", async () => {
    const overview = mission([reply, auth]);
    const { render } = harness(overview);
    await render(0, false);
    await click(find(".deck-horizon-btn"));
    const firstCard = find(".decision-rail-card");
    firstCard.focus();
    await click(firstCard);
    overview.humanInterventions = [auth];
    await poll();
    expect(firstCard.isConnected).toBe(false);
    await click(close());
    expect(find(".decision-modal")).toBeNull();
    expect(document.activeElement).toBe(find(".decision-rail-card"));
    expect(document.activeElement?.textContent).toContain("@qa");

    const secondCard = find(".decision-rail-card");
    secondCard.focus();
    await click(secondCard);
    overview.humanInterventions = [];
    await poll();
    expect(find(".decision-modal")).toBeNull();
    expect(document.activeElement).toBe(find(".deck-horizon-btn"));

    // Simulate WebKit/pointer click where opening leaves document.activeElement on BODY.
    overview.humanInterventions = [reply];
    await poll();
    (document.activeElement as HTMLElement | null)?.blur?.();
    expect(document.activeElement).toBe(document.body);
    await click(find(".decision-rail-card"));
    overview.humanInterventions = [];
    await poll();
    expect(find(".decision-modal")).toBeNull();
    expect(document.activeElement).toBe(find(".deck-horizon-btn"));

    const taskOverview = mission([reply]);
    const taskCtx = taskHarness(taskOverview);
    await taskCtx.render();
    await click("Git Diff");
    const bannerBtn = trigger("Which branch?");
    bannerBtn.focus();
    await click(bannerBtn);
    taskCtx.client.runLegionAction.mockImplementationOnce(async () => {
      delete taskCtx.task.human_intervention;
      return { ok: true };
    });
    await type(find(".decision-modal input"), "main");
    await click("Reply & Resume");
    expect(find(".decision-modal")).toBeNull();
    expect(document.activeElement).toBe(find(".detail-tabs .active"));
  });

  it("prefers a visible card when returning focus to a scrolled Horizon rail", async () => {
    const fourth = { ...auth, taskId: "auth-4", member: "qa4", reason: "Check fourth" };
    const fifth = { ...deep, taskId: "deep-5", member: "ops5", reason: "Check fifth" };
    const overview = mission([reply, auth, deep, fourth, fifth]);
    const { render } = harness(overview);
    await render(0, false);
    await click(find(".deck-horizon-btn"));
    const track = find(".decision-rail-track");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 106));
    const cards = [...container.querySelectorAll<HTMLElement>(".decision-rail-card")];
    cards[4]!.focus();
    await click(cards[4]!);

    overview.humanInterventions = [reply, auth, deep, fourth];
    await poll();
    const surviving = [...container.querySelectorAll<HTMLElement>(".decision-rail-card")];
    // Card 2 leaves a 9px sliver inside the left fade; card 3 is fully visible.
    surviving.forEach((card, i) => {
      const left = i === 3 ? 17 : i === 2 ? -275 : -900 + i * 292;
      vi.spyOn(card, "getBoundingClientRect").mockReturnValue(new DOMRect(left, 0, 284, 106));
    });
    const scrollIntoView = vi.spyOn(surviving[3]!, "scrollIntoView");
    await click(close());
    expect(find(".decision-modal")).toBeNull();
    expect(document.activeElement).toBe(surviving[3]);
    expect(document.activeElement?.textContent).toContain("@qa4");
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Surviving opener shifted outside the scrolled viewport must be revealed on close.
    surviving[3]!.focus();
    await click(surviving[3]!);
    overview.humanInterventions = [fourth];
    await poll();
    const opener = find(".decision-rail-card");
    vi.spyOn(opener, "getBoundingClientRect").mockReturnValue(new DOMRect(-275, 0, 284, 106));
    const revealOpener = vi.spyOn(opener, "scrollIntoView");
    await click(close());
    expect(document.activeElement).toBe(opener);
    expect(revealOpener).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  });

  it("announces copy, stale-hold and failed-action feedback inside the modal live regions", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const overview = mission([reply, auth, deep]);
    const { render, client, onToast } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    const modal = () => find(".decision-modal");
    const statusRegion = () => modal().querySelector('[role="status"]');
    const alertRegion = () => modal().querySelector('[role="alert"]');

    await click(next());
    await click("Copy command");
    expect(copy).toHaveBeenCalledWith("codex login");
    expect(onToast).toHaveBeenCalledWith("Copied command", "success");
    expect(statusRegion()?.textContent).toContain("Copied command");

    await click(next());
    client.runLegionAction.mockRejectedValueOnce(new Error("Handoff failed"));
    await click("Resume");
    expect(alertRegion()?.textContent).toContain("Handoff failed");

    await click(previous());
    await click(previous());
    await type(find(".decision-modal input"), "main");
    overview.humanInterventions = [{ ...reply, updatedAt: "2026-12-29T11:20:00Z" }, auth, deep];
    await click("Reply & Resume");
    expect(statusRegion()?.textContent).toContain("task changed");

    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(statusRegion()?.textContent?.trim()).toBe("");
    expect(alertRegion()?.textContent?.trim()).toBe("");
  });

  it.each(["mission", "task"])("rejects a %s continuation when the mission finishes during preflight", async (screen) => {
    const overview = mission([reply]);
    const { render, client, onToast } = screen === "task" ? taskHarness(overview) : harness(overview);
    await render();
    await click(trigger("Which branch?"));
    await type(find(".decision-modal input"), "main");
    overview.legion.status = "finished";
    await click("Reply & Resume");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(find(".decision-modal-dock").textContent).toBe("Release");
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: reply.member, continue_run: false,
    });
  });

  it("shows a wide decision rail above the plan with measured overflow and worker filtering", async () => {
    const overview = mission();
    overview.plan = { goal: "Ship", updatedAt: now, steps: [{ title: "Build", status: "pending", owner: "qa" }] };
    const { render } = harness(overview);
    await render(0, false);
    expect(find(".decision-rail")).toBeNull();
    await click(find(".deck-horizon-btn"));
    const rail = find(".decision-rail");
    expect(find(".deck-checklist").firstElementChild).toBe(rail);
    expect(find(".deck-checklist .ov-step-title").textContent).toBe("Build");
    expect(find(".decision-rail-head").textContent).toContain("Needs decision3");
    const cards = rail.querySelectorAll<HTMLElement>(".decision-rail-card");
    expect([...cards].map((card) => card.textContent?.trim())).toEqual([
      "Reply needed@devWhich branch?Review", "Auth or trust@qaSign in firstReview", "Human takeover@opsEdit the settingsReview",
    ]);
    const track = find(".decision-rail-track");
    const back = find<HTMLButtonElement>('[aria-label="Previous decision card"]');
    const forward = find<HTMLButtonElement>('[aria-label="Next decision card"]');
    expect(back.disabled && forward.disabled).toBe(true);
    expect(track.className).not.toContain("fade-");
    Object.defineProperties(track, { scrollWidth: { value: 900 }, clientWidth: { value: 500 } });
    const scroll = async (left: number) => {
      track.scrollLeft = left;
      await act(async () => { track.dispatchEvent(new Event("scroll")); });
    };
    await scroll(0);
    expect(back.disabled).toBe(true);
    expect(forward.disabled).toBe(false);
    expect(track.className).toContain("fade-right");
    expect(track.className).not.toContain("fade-left");
    vi.spyOn(cards[1], "getBoundingClientRect").mockReturnValue(new DOMRect(292, 0, 284, 106));
    const scrollBy = vi.spyOn(track, "scrollBy");
    await click(forward);
    expect(scrollBy).toHaveBeenCalledWith({ left: 292 });
    await scroll(292);
    expect(track.className).toContain("fade-left");
    expect(track.className).toContain("fade-right");
    await click(back);
    expect(scrollBy).toHaveBeenCalledWith({ left: -292 });
    await scroll(400);
    expect(back.disabled).toBe(false);
    expect(forward.disabled).toBe(true);
    expect(track.className).not.toContain("fade-right");
    await click(find('[title^="Filter by @qa"]'));
    expect(container.querySelectorAll(".decision-rail-card")).toHaveLength(1);
    await click(find(".decision-rail-card"));
    expect(find(".decision-modal-head").textContent).toContain("@qa");
    expect(find(".decision-page").textContent).toBe("2 / 3");
    expect(find(".decision-modal-body").textContent).toContain(auth.taskId);
    await click(close());
    await click(find(".deck-horizon-btn"));
    expect(find(".decision-rail")).toBeNull();
  });

  it("paginates one full-width Horizon card on narrow screens and clamps after resolution", async () => {
    const overview = mission();
    const { render } = harness(overview);
    await render();
    await click(find(".deck-horizon-btn"));
    const back = find<HTMLButtonElement>('[aria-label="Previous decision card"]');
    const forward = find<HTMLButtonElement>('[aria-label="Next decision card"]');
    expect(back.disabled).toBe(true);
    expect(find(".decision-page").textContent).toBe("1 / 3");
    await click(forward);
    await click(forward);
    expect(forward.disabled).toBe(true);
    expect(find(".decision-page").textContent).toBe("3 / 3");
    expect(container.querySelectorAll(".decision-rail-card")).toHaveLength(1);
    await click(find(".decision-rail-single .decision-rail-card"));
    expect(find(".decision-modal-head").textContent).toContain("@ops");
    await click(close());
    overview.humanInterventions = [reply, auth];
    await poll();
    expect(find(".decision-page").textContent).toBe("2 / 2");
    expect(find(".decision-rail-card").textContent).toContain("@qa");
    await click(back);
    expect(find(".decision-rail-card").textContent).toContain("@dev");
    overview.humanInterventions = [];
    await poll();
    expect(find(".decision-rail")).toBeNull();
  });

  it("locks the pager and action dock while paging between short and long decisions", async () => {
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = readFileSync("ui/src/styles.css", "utf8");
    try {
      const { render } = harness(mission([reply, { ...auth, reason: "Long reason ".repeat(500) }, deep]));
      await render();
      await click(trigger("Which branch?"));
      const modal = find(".decision-modal");
      const head = find(".decision-modal-head");
      const dock = find(".decision-modal-dock");
      const body = find(".decision-modal-body");
      const pager = next();
      expect(previous().disabled).toBe(true);
      expect(getComputedStyle(body).overflowY).toBe("auto");
      expect(parseFloat(getComputedStyle(body).minHeight)).toBe(0);
      for (const page of [1, 2, 3]) {
        if (page > 1) await click(pager);
        expect(find(".decision-page").textContent).toBe(`${page} / 3`);
        expect(find(".decision-modal")).toBe(modal);
        expect(next()).toBe(pager);
        expect(find(".decision-modal-dock")).toBe(dock);
        expect(getComputedStyle(modal).height).toBe("440px");
        expect(getComputedStyle(modal).maxWidth).toBe("520px");
        expect(parseFloat(getComputedStyle(modal).maxHeight)).toBeCloseTo(window.innerHeight * 0.85);
        expect(getComputedStyle(modal).overflow).toBe("hidden");
        expect(getComputedStyle(head).flexShrink).toBe("0");
        expect(getComputedStyle(pager).width).toBe("26px");
        expect(getComputedStyle(pager).flexShrink).toBe("0");
        expect(getComputedStyle(dock).flexShrink).toBe("0");
        expect(getComputedStyle(head).height).toBe("50px");
        expect(getComputedStyle(dock).height).toBe("82px");
        expect(body.scrollTop).toBe(0);
        if (page === 2) {
          expect(body.textContent).toContain("Long reason ".repeat(500));
          body.scrollTop = 210;
        }
      }
      expect(next().disabled).toBe(true);
    } finally {
      style.remove();
    }
  });

  it("keeps drafts with their own holds across paging, reorder and replacement", async () => {
    const overview = mission([reply, deep]);
    const { render } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    const field = () => find<HTMLInputElement>(".decision-modal input");
    await type(field(), "main");
    await click(next());
    expect(field().value).toBe("");
    await type(field(), "review my edits");
    overview.humanInterventions = [deep, reply];
    await poll();
    expect(find(".decision-page").textContent).toBe("1 / 2");
    expect(field().value).toBe("review my edits");
    await click(next());
    expect(field().value).toBe("main");
    overview.humanInterventions = [{ ...deep, updatedAt: "2026-12-29T11:02:00Z" }, reply];
    await poll();
    await click(previous());
    expect(field().value).toBe("");
  });

  it("advances after refresh, clamps on the last page and closes when the final hold clears", async () => {
    const overview = mission();
    const { render, client } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    const modal = find(".decision-modal");
    await click(next());
    await click("Retry after sign-in/trust");
    expect(find(".decision-modal-head").textContent).toContain("@qa");
    overview.humanInterventions = [reply, deep];
    await poll();
    expect(find(".decision-modal")).toBe(modal);
    expect(find(".decision-page").textContent).toBe("2 / 2");
    expect(find(".decision-modal-head").textContent).toContain("@ops");
    client.runLegionAction.mockImplementationOnce(async () => {
      overview.humanInterventions = [reply];
      return { ok: true };
    });
    await type(find(".decision-modal input"), "discard on release");
    await click("Release lease");
    expect(find(".decision-modal")).toBe(modal);
    expect(find(".decision-page").textContent).toBe("1 / 1");
    expect(find<HTMLInputElement>(".decision-modal input").value).toBe("");
    expect(next().disabled && previous().disabled).toBe(true);
    client.runLegionAction.mockImplementationOnce(async () => {
      overview.humanInterventions = [];
      return { ok: true };
    });
    await type(find(".decision-modal input"), "main");
    await click("Reply & Resume");
    expect(find(".decision-modal")).toBeNull();
    expect(find(".intervention-banner")).toBeNull();
    overview.humanInterventions = [deep];
    await poll();
    expect(find(".decision-modal")).toBeNull();
  });

  it("focuses the dialog and restores focus after Escape, backdrop and close button", async () => {
    const { render } = harness(mission());
    await render();
    const strip = trigger("Which branch?");
    strip.focus();
    await click(strip);
    expect(document.activeElement).toBe(close());
    await act(async () => {
      close().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(find(".decision-modal")).toBeNull();
    expect(document.activeElement).toBe(strip);
    await click(strip);
    await click(find(".decision-modal-body"));
    expect(find(".decision-modal")).toBeTruthy();
    // Native dialog backdrop clicks target the dialog itself.
    await click(find(".decision-modal"));
    expect(find(".decision-modal")).toBeNull();
    expect(document.activeElement).toBe(strip);
    await click(strip);
    await click(close());
    expect(document.activeElement).toBe(strip);
  });

  it.each(["mission", "task"])("limits finished %s takeovers to releasing the lease", async (screen) => {
    const overview = mission([{ ...deep, taskId: reply.taskId }]);
    overview.legion.status = "finished";
    const { render, client } = screen === "task" ? taskHarness(overview) : harness(overview);
    await render();
    await click(find(".intervention-trigger"));
    expect(find(".decision-modal input")).toBeNull();
    expect(find(".decision-modal-dock").textContent).toBe("Release lease");
    await click("Release lease");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "ops", continue_run: false,
    });
  });

  it("never opens an unverified task checkout even when its mission supplies a matching editor URL", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { render, task, client } = taskHarness(mission([{ ...deep, taskId: reply.taskId }]));
    task.worktree_path = deep.worktreePath!;
    task.worktree_path_verified = false;
    task.human_intervention!.editor_url = deep.editorUrl;
    await render();
    await click(trigger("Which branch?"));
    expect(find(".intervention-code").textContent).toBe(task.cwd);
    await click("Open checkout");
    expect(client.openFileInPane).toHaveBeenCalledExactlyOnceWith(task.cwd);
    expect(client.openExternalLink).not.toHaveBeenCalled();
    expect(copy).toHaveBeenCalledWith(task.cwd);
  });

  it("keeps the Board, scroll, focused composer and reply draft intact across polling", async () => {
    const overview = mission([]);
    const { client, render } = harness(overview);
    await render();
    await click("Board");
    const composer = find<HTMLTextAreaElement>(".board-composer textarea");
    const feed = find(".board-feed");
    await type(composer, "Board draft");
    await act(async () => { vi.advanceTimersByTime(20); });
    composer.focus();
    feed.scrollTop = 57;
    const focus = vi.spyOn(window, "focus");
    overview.humanInterventions = [reply, auth, deep];
    await poll();
    expect(document.activeElement).toBe(composer);
    expect(composer.value).toBe("Board draft");
    expect(find(".board-feed")).toBe(feed);
    expect(feed.scrollTop).toBe(57);
    expect(container.querySelectorAll(".intervention-trigger")).toHaveLength(1);
    expect(trigger("3 waiting for human").textContent).toContain("@dev: Which branch?");
    expect(find(".intervention-banner").textContent).toContain("Which branch?");
    expect(find(".decision-modal")).toBeNull();
    await click(trigger("Which branch?"));
    expect(button("Reply & Resume").disabled).toBe(true);
    const input = find<HTMLInputElement>(".decision-modal input");
    input.focus();
    await type(input, "  use main  ");
    await poll();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("  use main  ");
    expect(focus).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[role="dialog"][aria-modal="true"]')).toHaveLength(1);
    await click("Reply & Resume");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "dev", instruction: "use main",
    });
    overview.humanInterventions = [];
    await poll();
    expect(find(".intervention-banner")).toBeNull();
    expect(find(".sw-utab.active").textContent).toContain("Board");
    expect(find(".board-composer textarea")).toBe(composer);
    expect(feed.scrollTop).toBe(57);
  });

  it("copies the auth command and resumes without fabricating an instruction", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render } = harness(mission());
    await render();
    await click(trigger("Which branch?"));
    await click(next());
    expect(find(".intervention-code").textContent).toBe("codex login");
    await click("Copy command");
    expect(copy).toHaveBeenCalledExactlyOnceWith("codex login");
    await click("Retry after sign-in/trust");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "qa",
    });
  });

  it("uses the checkout, then the editor link, then copy, and keeps a failed handoff editable", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render, onToast } = harness(mission());
    await render();
    await click(trigger("Which branch?"));
    await click(next());
    await click(next());
    expect(find(".intervention-code").textContent).toBe(deep.worktreePath);
    client.openFileInPane.mockResolvedValueOnce(true);
    await click("Open checkout");
    expect(client.openFileInPane).toHaveBeenCalledWith(deep.worktreePath);
    expect(client.openExternalLink).not.toHaveBeenCalled();
    client.openExternalLink.mockResolvedValueOnce(true);
    await click("Open checkout");
    expect(client.openExternalLink).toHaveBeenCalledWith(deep.editorUrl);
    expect(copy).not.toHaveBeenCalled();
    await click("Open checkout");
    expect(copy).toHaveBeenCalledWith(deep.worktreePath);
    const note = find<HTMLInputElement>(".decision-modal input");
    await type(note, "Inspect my edits");
    client.runLegionAction.mockRejectedValueOnce(new Error("Handoff failed"));
    await click("Resume");
    expect(onToast).toHaveBeenCalledWith("Handoff failed", "error");
    expect(note.value).toBe("Inspect my edits");
    await click("Resume");
    expect(client.runLegionAction).toHaveBeenLastCalledWith({
      action: "resume_takeover", legion_id: "team", name: "ops", instruction: "Inspect my edits",
    });
  });

  it.each([
    "vscode://file/other/project", "https://file/repo/checkout", "vscode://file/repo/checkout?unsafe",
  ])("copies the checkout instead of opening an unrelated or unsafe editor target %s", async (editorUrl) => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render } = harness(mission([{ ...deep, editorUrl }]));
    await render();
    await click(trigger("Edit the settings"));
    await click("Open checkout");
    expect(client.openExternalLink).not.toHaveBeenCalled();
    expect(copy).toHaveBeenCalledWith(deep.worktreePath);
  });

  it.each([reply, auth, deep])("releases $tier without sending a draft or launching another run", async (item) => {
    const { client, render } = harness(mission([item]));
    await render();
    await click(trigger(`@${item.member}`));
    const input = find<HTMLInputElement>(".decision-modal input");
    if (input) await type(input, "unsent draft");
    await click(item === deep ? "Release lease" : "Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: item.member, continue_run: false,
    });
  });

  it("limits read-only decisions to command and checkout helpers", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render } = harness(mission([reply, auth, { ...deep, worktreePath: undefined, editorUrl: "javascript:bad" }]), false);
    await render();
    await click(trigger("Which branch?"));
    await type(find(".decision-modal input"), "use trunk");
    expect(find(".decision-modal-dock").textContent?.trim()).toBe("Copy reply command");
    await click("Copy reply command");
    expect(copy).toHaveBeenCalledWith(expect.stringMatching(/resume_takeover.*team.*dev.*use trunk/));
    await click(next());
    expect(find(".decision-modal-dock").textContent).toBe("");
    await click("Copy command");
    expect(copy).toHaveBeenCalledWith("codex login");
    await click(next());
    await click("Open checkout");
    expect(client.openExternalLink).not.toHaveBeenCalled();
    expect(copy).toHaveBeenCalledWith("/repo");
    expect(find(".decision-modal").textContent).not.toMatch(/Release|Resume|Reply & Resume|Retry after sign-in\/trust/);
    await click("Copy resume command");
    expect(copy).toHaveBeenCalledWith(deep.remediation.command);
    await click(close());
    await click("Members");
    expect(find(".legion-members-pane").textContent).not.toMatch(/Take Over|Steer|Resume/);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it("offers only the first release when a member has more than one active takeover", async () => {
    const overview = mission([reply]);
    overview.humanInterventions!.push({ ...deep, member: "dev" });
    const { client, render } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    await click(next());
    expect(find(".decision-modal").textContent).toContain("Release the first outstanding takeover");
    expect(find(".decision-modal").textContent).not.toContain("Release lease");
    expect(find(".decision-modal").textContent).not.toContain("Resume");
    await click(previous());
    expect(find(".decision-modal input")).toBeNull();
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "dev", continue_run: false,
    });
  });

  it.each(["Reply & Resume", "Release"])("does not %s a replacement takeover between polls", async (action) => {
    const overview = mission([reply]);
    const { client, render, onToast } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    await type(find(".decision-modal input"), "only for this task");
    overview.humanInterventions = [{ ...reply, taskId: "another-task", reason: "New question" }];
    await click(action);
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(trigger("New question")).toBeTruthy();
    expect(find(".decision-modal").textContent).toContain("New question");
    expect(find<HTMLInputElement>(".decision-modal input").value).toBe("");
    expect(button("Reply & Resume").disabled).toBe(true);
  });

  it("matches a task-only intervention to its active mission and preserves the selected task tab", async () => {
    const { client, task, render, onTaskChanged } = taskHarness(mission());
    await render();
    await click("Git Diff");
    expect(client.listLegions).not.toHaveBeenCalled();
    await click(trigger("Which branch?"));
    await type(find(".decision-modal input"), "Use main");
    client.runLegionAction.mockImplementationOnce(async () => {
      delete task.human_intervention;
      return { ok: true };
    });
    await click("Reply & Resume");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: reply.member, instruction: "Use main",
    });
    expect(onTaskChanged).toHaveBeenCalledOnce();
    expect(find(".detail-tabs .active").textContent).toContain("Git Diff");
    expect(find(".intervention-banner")).toBeNull();
  });

  it.each([true, false])("keeps an unmatched task copy-only (active takeover=%s)", async (active) => {
    const { client, task, render } = taskHarness(mission([auth]));
    task.human_intervention!.active_takeover = active;
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    await render();
    await click(trigger("Which branch?"));
    expect(client.listLegions).toHaveBeenCalledTimes(active ? 1 : 0);
    await type(find(".decision-modal input"), "It's ready");
    await click("Copy reply command");
    expect(copy).toHaveBeenCalledWith(active
      ? "marshai takeover resume reply-task -- 'It'\\''s ready'"
      : `marshai_resume({"task_id":"reply-task","prompt":"It's ready"})`);
    expect(find(".decision-modal").textContent).not.toMatch(/Release|Reply & Resume/);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it("resolves historical holds even if the member no longer contributes to the waiting count", async () => {
    const overview = mission([reply]);
    overview.counts.waitingForHuman = 0;
    overview.members[0]!.status = "waiting";
    const { render, client } = taskHarness(overview);
    await render();
    await click(trigger("Which branch?"));
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: reply.member, continue_run: false,
    });
  });

  it("shows the current mission question when the task preview predates expansion", async () => {
    const overview = mission([reply]);
    const { render, client, task } = taskHarness(overview);
    await render();
    const cached = trigger("Which branch?");
    overview.humanInterventions = [{
      ...reply, updatedAt: "2026-12-29T11:15:00Z", reason: "Which package?",
      remediation: { message: "Reply with a package name." },
    }];
    await click(cached);
    const panel = find(".decision-modal");
    expect(panel.textContent).toContain("Which package?");
    expect(panel.textContent).toContain("Reply with a package name.");
    expect(panel.textContent).not.toMatch(/Which branch|Reply with a branch/);
    const field = find<HTMLInputElement>(".decision-modal input");
    await type(field, "app-core");
    field.focus();
    task.human_intervention!.reason = "Which package?";
    await render();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("app-core");
    await click("Reply & Resume");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "dev", instruction: "app-core",
    });
  });

  it("refreshes an open task drawer when a new question arrives through the task list", async () => {
    const overview = mission([reply]);
    const { render, task } = taskHarness(overview);
    await render();
    await click(trigger("Which branch?"));
    await type(find(".decision-modal input"), "Answer for the first hold");
    task.human_intervention!.reason = "Which package?";
    overview.humanInterventions = [{ ...reply, updatedAt: "2026-12-29T11:15:00Z", reason: "Which package?" }];
    await render();
    expect(find(".decision-modal").textContent).toContain("Which package?");
    expect(find<HTMLInputElement>(".decision-modal input").value).toBe("");
    expect(button("Reply & Resume").disabled).toBe(true);
  });

  it("uses the resolved tier, checkout and handoff controls together after a takeover escalates", async () => {
    const overview = mission([reply]);
    const { render, client } = taskHarness(overview);
    await render();
    overview.humanInterventions = [{
      ...deep, taskId: reply.taskId, member: reply.member, updatedAt: "2026-12-29T11:15:00Z",
    }];
    await click(trigger("Which branch?"));
    expect(find(".decision-modal").textContent).toMatch(/Human takeover.*Edit the settings.*Resume/);
    expect(find(".decision-modal").textContent).not.toMatch(/Reply needed|Which branch|Reply & Resume/);
    expect(find(".intervention-code").textContent).toBe(deep.worktreePath);
    client.openFileInPane.mockResolvedValueOnce(true);
    await click("Open checkout");
    expect(client.openFileInPane).toHaveBeenCalledWith(deep.worktreePath);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it.each(["listLegions", "getLegionOverview"] as const)("reports %s failure and retries without suggesting a standalone resume", async (call) => {
    const { render, client } = taskHarness(mission([reply]));
    client[call].mockRejectedValueOnce(new Error("Disconnected"));
    await render();
    await click(trigger("Which branch?"));
    expect(find(".decision-modal").textContent).toContain("Could not check mission membership");
    expect(find(".decision-modal").textContent).not.toMatch(/Copy reply command|Release/);
    await click("Retry");
    expect(button("Release").disabled).toBe(false);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it.each(["mission", "task"])("binds the %s draft and preflight to one takeover of the same task", async (screen) => {
    const overview = mission([{ ...reply, updatedAt: "2026-12-29T10:01:00Z" }]);
    const { client, render, onToast } = screen === "task" ? taskHarness(overview) : harness(overview);
    await render();
    await click(trigger("Which branch?"));
    await type(find(".decision-modal input"), "Earlier answer");
    overview.humanInterventions![0]!.updatedAt = "2026-12-29T10:02:00Z";
    await click("Reply & Resume");
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(find<HTMLInputElement>(".decision-modal input").value).toBe("");
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: reply.member, continue_run: false,
    });
  });

  it("discards a draft when polling finds a fresh hold with the same task and tier", async () => {
    const overview = mission([reply]);
    const { render } = harness(overview);
    await render();
    await click(trigger("Which branch?"));
    await type(find(".decision-modal input"), "Earlier answer");
    overview.humanInterventions = [{ ...reply, updatedAt: "2026-12-29T11:02:00Z" }];
    await poll();
    expect(find<HTMLInputElement>(".decision-modal input").value).toBe("");
    expect(button("Reply & Resume").disabled).toBe(true);
  });

  it("only checks for new takeovers on an off-list terminal task while visible", async () => {
    const { task, render, getTaskDetail } = taskHarness(mission());
    delete task.human_intervention;
    await render(false);
    await click("Git Diff");
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    task.human_intervention = replyTask().human_intervention;
    await act(async () => { vi.advanceTimersByTime(15000); });
    expect(getTaskDetail).toHaveBeenCalledTimes(1);
    visible.mockReturnValue("visible");
    await act(async () => { vi.advanceTimersByTime(15000); });
    expect(getTaskDetail).toHaveBeenCalledTimes(2);
    expect(trigger("Which branch?").getAttribute("aria-haspopup")).toBe("dialog");
    expect(find(".decision-modal")).toBeNull();
    expect(find(".detail-tabs .active").textContent).toContain("Git Diff");
  });

  it("uses a fresh listed intervention while a failed detail refresh retries", async () => {
    const { task, render, getTaskDetail } = taskHarness(mission());
    delete task.human_intervention;
    await render();
    getTaskDetail.mockRejectedValueOnce(new Error("Disconnected"));
    task.human_intervention = replyTask().human_intervention;
    await render();
    expect(trigger("Which branch?").getAttribute("aria-haspopup")).toBe("dialog");
    expect(find(".decision-modal")).toBeNull();
    expect(find(".detail-body").textContent).toContain("Disconnected");
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(getTaskDetail).toHaveBeenCalledTimes(3);
    expect(find(".detail-body").textContent).not.toContain("Disconnected");
    expect(find(".intervention-banner")).toBeTruthy();
  });
});

const base = "a1b2c3d4".repeat(5);

function game(): LegionOverview {
  const overview = mission([]);
  overview.legion.kind = "wargame";
  overview.members = [{ ...worker("cand-1", "waiting", "t1"), role: "candidate" }];
  const first: WargameMatrixRow = {
    candidate: "cand-1", task_id: "t1", status: "completed", result: { status: "partial" },
    duration_ms: 41500, tokens_used: 5400, quota_hit: true, commands_run: { total: 5, passed: 4, failed: 1 },
    files_changed: 3, dirty_files: 2, insertions: 21, deletions: 6, changed_files_count: 8, summary: "Updated the parser.",
  };
  const second: WargameMatrixRow = {
    candidate: "cand-2", task_id: null, status: "queued", result: null, duration_ms: null, tokens_used: null,
    quota_hit: false, commands_run: { total: 0, passed: 0, failed: 0 }, files_changed: null, dirty_files: null,
    insertions: null, deletions: null, changed_files_count: 0, summary: null,
  };
  overview.wargame = {
    base_commit: base, max_concurrency: 3, judge: true, verdict: null,
    matrix: { legion_id: "team", base_commit: base, rows: [first, second] },
  };
  return overview;
}

function verdict(): WargameVerdict {
  return {
    verdict_id: "decision", legion_id: "team", base_commit: base, created_at: now, snapshot_digest: "digest",
    panel_size: 1, consensus: "single", same_family_judge: true, verification_executed: false,
    winner: "cand-1", stale_snapshot: true, rankings: [{ candidate: "cand-1", votes: 1, score: 88.5 }],
    judges: [{
      judge_executor: "reviewer", model: "model-a", adapter: "codex", same_family_judge: true,
      task_id: "judge-task", verification_executed: false, verification_note: "No commands recorded.",
      blind_order: [], winner: "cand-1", rationale: "Simpler implementation.",
      ranking: [{ candidate: "cand-1", score: 88.5, strengths: ["Clear tests"], risks: ["New dependency"] }],
    }],
  };
}

describe("Wargame matrix and verdict", () => {
  it("renders observed metrics separately from missing facts, links the task and requests blind judging", async () => {
    const { render, client, onJumpToTask } = harness(game());
    await render();
    expect(find(".legion-ov-scroll .legion-col").firstElementChild).toBe(find(".wargame-matrix"));
    expect(container.querySelectorAll(".sw-utab")).toHaveLength(5);
    expect(find(".matrix-heading").textContent).toMatch(/2 candidates.*a1b2c3d4.*Max concurrency 3/);
    const first = find('.candidate-row[aria-label="cand-1"]');
    expect(first.textContent).toMatch(/completed.*Result · partial.*Quota hit/);
    expect(first.textContent).toMatch(/3 files.*\+21.*-6.*2 dirty.*4\/5.*41s.*5.4k.*Updated the parser/);
    expect(first.querySelector(".commands-failed")?.textContent).toBe("4/5");
    const queued = find('.candidate-row[aria-label="cand-2"]');
    expect(queued.textContent).toContain("queued");
    expect(queued.querySelector("dd")?.textContent).toBe("—");
    expect(queued.textContent).not.toMatch(/0 dirty|0 files|Revise|Quota hit/);
    expect(queued.querySelector(".candidate-task")).toBeNull();
    await click(find(".candidate-task"));
    expect(onJumpToTask).toHaveBeenCalledExactlyOnceWith("t1");
    await click("Run Blind Judge");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({ action: "wargame_judge", legion_id: "team" });
  });

  it("reports stale, static, same-family results, per-judge evidence and a split with no winner", async () => {
    const overview = game();
    const decision = verdict();
    overview.wargame!.verdict = decision;
    const { client, render } = harness(overview);
    await render();
    const panel = () => find(".wargame-verdict");
    const badges = () => [...panel().querySelectorAll(":scope > .inline-action-row .chip")].map((el) => el.textContent?.trim());
    expect(panel().textContent).toMatch(/Winner · cand-1.*single.*1 judge/);
    expect(badges()).toEqual(expect.arrayContaining(["Stale snapshot", "Same-family judge", "Static review only"]));
    expect(panel().querySelector(".verdict-ranking")?.textContent).toContain("cand-1 · 88.5 pts · 1 vote");
    const details = find<HTMLDetailsElement>(".judge-details");
    expect(details.open).toBe(false);
    await click(find(".judge-details summary"));
    expect(details.open).toBe(true);
    expect(details.textContent).toMatch(/reviewer.*model-a.*No commands recorded.*Simpler implementation.*Clear tests.*New dependency/);
    await poll();
    expect(find<HTMLDetailsElement>(".judge-details").open).toBe(true);
    await click("Re-judge");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({ action: "wargame_judge", legion_id: "team" });
    Object.assign(decision, {
      verdict_id: "new", verification_executed: true, stale_snapshot: false, same_family_judge: false,
      consensus: "split", panel_size: 2, winner: null,
    });
    decision.judges[0]!.same_family_judge = false;
    decision.judges.push({
      ...decision.judges[0]!, task_id: "judge-2", winner: null, verification_executed: true,
      verification_note: "Commands recorded.",
    });
    await poll();
    expect(panel().textContent).toMatch(/No winner.*split.*2 judges/);
    expect(badges()).toEqual(["split", "Verified"]);
    expect(panel().textContent).not.toMatch(/Same-family judge|Stale snapshot|Winner ·/);
  });

  it("resubmits private feedback after a failed revision and never sends a stale draft to a replacement task", async () => {
    const overview = game();
    const { client, render, onToast } = harness(overview);
    await render();
    await click("Revise");
    expect(button("Send feedback").disabled).toBe(true);
    const input = find<HTMLInputElement>(".revision-drawer input");
    await type(input, "  Cover empty input  ");
    await poll();
    expect(find(".revision-drawer input")).toBe(input);
    client.runLegionAction.mockRejectedValueOnce(new Error("Requires confirmation via marshai_wargame."));
    await click("Send feedback");
    expect(onToast).toHaveBeenCalledWith("Requires confirmation via marshai_wargame.", "error");
    expect(input.value).toBe("  Cover empty input  ");
    await click("Send feedback");
    expect(client.runLegionAction).toHaveBeenLastCalledWith({
      action: "wargame_revise", legion_id: "team", candidate: "cand-1", feedback: "Cover empty input",
    });
    expect(find(".revision-drawer")).toBeNull();
    await click("Revise");
    await type(find(".revision-drawer input"), "old draft");
    overview.wargame!.matrix.rows[0]!.task_id = "new-task";
    await click("Send feedback");
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(find(".revision-drawer")).toBeNull();
    expect(client.runLegionAction).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("only attaches or copies confirmation prompts (attach=%s)", async (attach) => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render } = harness(game(), attach);
    client.capabilities.canUpdateModelContext = attach;
    await render();
    if (!attach) expect(find(".wargame-matrix").textContent).not.toMatch(/Run Blind Judge|Revise/);
    const buttons = '.candidate-row[aria-label="cand-1"] button';
    await click(button("Promote", buttons));
    client.attachContextToChat.mockRejectedValueOnce(new Error("Host disconnected"));
    await click(button("Dismiss", buttons));
    const promote = expect.stringMatching(/marshai_wargame promote.*cand-1.*team.*t1.*explicit confirmation.*merging or pushing/);
    if (attach) expect(client.attachContextToChat).toHaveBeenCalledWith("Promote cand-1", promote);
    else expect(copy).toHaveBeenCalledWith(promote);
    expect(copy).toHaveBeenLastCalledWith(expect.stringMatching(/marshai_wargame dismiss.*cand-1.*team.*explicit confirmation.*Never force/));
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(client.startBackgroundConversation).not.toHaveBeenCalled();
    expect(find('[role="dialog"]')).toBeNull();
  });

  it("does not claim a skipped or disabled judge ran", async () => {
    const overview = game();
    const { client, render, onToast } = harness(overview);
    await render();
    client.runLegionAction.mockResolvedValueOnce({ ok: true, skipped: true, reason: "Judging disabled" });
    await click("Run Blind Judge");
    expect(onToast).toHaveBeenCalledExactlyOnceWith("Judging disabled", "info");
    overview.wargame!.judge = false;
    await poll();
    expect(button("Run Blind Judge").disabled).toBe(true);
    expect(find(".wargame-verdict")).toBeNull();
  });

  it("guards against duplicate blind-judge clicks while running and resets when a new verdict arrives", async () => {
    const overview = game();
    const { client, render, onToast } = harness(overview);
    await render();
    client.runLegionAction.mockResolvedValueOnce({
      ok: true,
      action: "wargame_judge",
      status: "running",
      legion_id: "team",
      task_ids: ["judge-1", "judge-2"],
    });
    await click("Run Blind Judge");
    expect(onToast).toHaveBeenCalledExactlyOnceWith("Blind judge running (2 judges)…", "success");
    expect(find(".matrix-heading").textContent).toContain("Blind judge running (2 judges)…");
    const pendingBtn = button("Judging…");
    expect(pendingBtn.disabled).toBe(true);
    await click(pendingBtn);
    expect(client.runLegionAction).toHaveBeenCalledTimes(1);

    overview.wargame!.verdict = verdict();
    await poll();
    expect(find(".matrix-heading").textContent).not.toContain("Blind judge running");
    const rejudge = button("Re-judge");
    expect(rejudge.disabled).toBe(false);

    client.runLegionAction.mockRejectedValueOnce(new Error("Judge panel failed"));
    await click(rejudge);
    expect(button("Re-judge").disabled).toBe(false);
    expect(onToast).toHaveBeenLastCalledWith("Judge panel failed", "error");
  });
});

describe("Mission roster and raw inspection", () => {
  it("opens Resume on the selected member without scrolling the strip or roster", async () => {
    const { render } = harness(mission());
    await render();
    await click("Members");
    const roster = find(".legion-members-pane");
    const banner = find(".intervention-banner");
    roster.scrollTop = 81;
    const ops = [...container.querySelectorAll<HTMLElement>(".mrow")].find((r) => r.textContent?.includes("@ops"))!;
    await click([...ops.querySelectorAll("button")].find((b) => b.textContent === "Resume")!);
    expect(banner.scrollTop).toBe(0);
    expect(find(".decision-modal-head").textContent).toContain("@ops");
    expect(find(".decision-page").textContent).toBe("3 / 3");
    expect(roster.scrollTop).toBe(81);
    expect(find(".sw-utab.active").textContent).toContain("Members");
    await poll();
    expect(banner.scrollTop).toBe(0);
    expect(find(".decision-modal-head").textContent).toContain("@ops");
    expect(find(".decision-page").textContent).toBe("3 / 3");
  });

  it("does not take over a new hold that arrived before the member status changed", async () => {
    const overview = mission([]);
    overview.members = [worker(reply.member, "waiting", reply.taskId)];
    const { render, client } = harness(overview);
    await render();
    await click("Members");
    overview.humanInterventions = [reply];
    await click("Take Over");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    await click("Resume");
    expect(find(".decision-modal").textContent).toContain("Which branch?");
  });

  it("does not resume an unseen hold from the member status alone", async () => {
    const overview = mission([reply]);
    overview.humanInterventions = [];
    const { render, client } = harness(overview);
    await render();
    await click("Members");
    expect(button("Resume").disabled).toBe(true);
    overview.humanInterventions = [reply];
    await poll();
    await click("Resume");
    expect(find(".decision-modal").textContent).toContain("Which branch?");
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it.each(["Take Over", "Steer"])("rejects %s when a new task starts between polls", async (action) => {
    const overview = mission([]);
    overview.members = [worker("build", "working", "first")];
    const { client, render, onToast } = harness(overview);
    await render();
    await click("Members");
    if (action === "Steer") {
      await click("Steer");
      await type(find(".steer-drawer input"), "First task only");
    }
    overview.members = [worker("build", "working", "second")];
    await click(action === "Steer" ? "Send instruction" : "Take Over");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(find(".steer-drawer")).toBeNull();
  });

  it("shows human waits, opens their decision dialog, and steers or takes over a running worker", async () => {
    const overview = mission([reply]);
    overview.members.push(worker("build", "working", "running-job"));
    const { client, render } = harness(overview);
    await render();
    expect(find(".legion-card .chip.warn").textContent).toContain("1");
    expect(find(".deck-horizon-btn").textContent).toContain("1 waiting for human");
    await click("Members");
    expect(find(".mrow.status-waiting_for_human").textContent).toContain("waiting for human");
    await click("Resume");
    expect(find(".decision-modal").textContent).toContain("Which branch?");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    await click(close());
    await click("Steer");
    expect(button("Send instruction").disabled).toBe(true);
    await type(find(".steer-drawer input"), "  Run the tests  ");
    await click("Send instruction");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "steer", legion_id: "team", name: "build", instruction: "Run the tests",
    });
    await click("Take Over");
    expect(client.runLegionAction).toHaveBeenLastCalledWith({ action: "take_over", legion_id: "team", name: "build" });
    expect(find(".sw-utab.active").textContent).toContain("Members");
    expect(find(".modal-backdrop")).toBeNull();
    await click("Raw");
    await click("dag.json");
    expect(client.getLegionRaw).toHaveBeenLastCalledWith("team", "dag");
    expect(find(".legion-raw-pre").textContent).toBe("raw dag");
  });

  it("keeps mission actions away from candidates and prioritizes Wargame raw files", async () => {
    const { client, render } = harness(game());
    await render();
    await click("Board");
    expect(find(".board-composer")).toBeNull();
    expect(find(".legion-board-pane").textContent).not.toContain("Will wake");
    await click("Members");
    expect(find(".legion-members-pane").textContent).not.toMatch(/Take Over|Steer|Resume|Add Worker|Kill|Model|Ping/);
    await click("Raw");
    expect(find(".raw-files button.active").textContent).toBe("wargame.json");
    expect(client.getLegionRaw).toHaveBeenCalledWith("team", "wargame");
    await click("verdict.json");
    expect(client.getLegionRaw).toHaveBeenLastCalledWith("team", "verdict");
    expect(find(".legion-raw-pre").textContent).toBe("raw verdict");
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it.each([
    { label: "finished mission", status: "finished" as const, mutable: true },
    { label: "read-only active mission", status: "active" as const, mutable: false },
  ])("hides Board composer and Members Ping on $label", async ({ status, mutable }) => {
    const overview = mission([reply]);
    overview.legion.status = status;
    const { render } = harness(overview, mutable);
    await render();
    await click("Board");
    expect(find(".board-composer")).toBeNull();
    await click("Members");
    expect(find(".legion-members-pane").textContent).not.toContain("Ping");
  });

  it("uses the compact height tokens for the banner, roster, matrix and feedback controls", async () => {
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = readFileSync("ui/src/styles.css", "utf8");
    try {
      const { render } = harness(mission([reply]));
      await render();
      await click("Members");
      await click("Resume");
      expect(getComputedStyle(trigger("Which branch?")).height).toBe("30px");
      for (const control of [button("Resume"), button("Reply & Resume"), find(".decision-modal input")]) {
        expect(getComputedStyle(control).height).toBe("26px");
      }
      await click(close());
      await click("Overview");
      await harness(game()).render();
      await click("Revise");
      for (const control of [button("Run Blind Judge"), button("Revise"), find(".revision-drawer input")]) {
        expect(getComputedStyle(control).height).toBe("26px");
      }
    } finally {
      style.remove();
    }
  });
});

const actions: LegionActionRequest[] = [
  { action: "take_over", legion_id: "team", name: "dev", tier: "lightweight_auth_trust", reason: "Sign in" },
  { action: "resume_takeover", legion_id: "team", name: "dev", continue_run: false, wait_ms: 0, timeout_ms: 0 },
  { action: "steer", legion_id: "team", name: "dev", instruction: "Try again", wait_ms: 0, timeout_ms: 8000 },
  {
    action: "wargame_judge", legion_id: "team", judges: ["codex", { executor: "claude", model: "review" }],
    judge_executor: "custom", instructions: "Check edge cases", wait_ms: 0, timeout_ms: 4000,
  },
  { action: "wargame_revise", legion_id: "team", candidate: "cand-1", feedback: "Test the parser" },
];

it.each(["http", "mcp", "openai"])("forwards all control fields and raw names through %s", async (mode) => {
  const requests: unknown[] = [];
  const files: unknown[] = [];
  if (mode === "http") {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url === "/api/legions/action" && init.method === "POST") requests.push(JSON.parse(String(init.body)));
      if (url.startsWith("/api/legions/team/raw?")) files.push(new URL(url, "http://localhost").searchParams.get("file"));
      return { ok: true, json: async () => ({ ok: true }) };
    }));
  } else {
    const record = (name: string, args?: Record<string, unknown>) => {
      if (name === "marshai_app_legion_action") requests.push(args);
      if (name === "marshai_app_legion_raw" && args?.legion_id === "team") files.push(args.file);
      return { structuredContent: { ok: true }, content: [] };
    };
    if (mode === "mcp") {
      mockMcpHost().request.mockImplementation((method, params) => {
        expect(method).toBe("tools/call");
        return record(String(params.name), params.arguments as Record<string, unknown>);
      });
    } else {
      vi.stubGlobal("openai", { callTool: record });
    }
  }
  const client = await createDashboardClient();
  try {
    expect(client.capabilities.mode).toBe(mode);
    for (const req of actions) await client.runLegionAction(req);
    for (const file of ["dag", "wargame", "verdict"] as const) await client.getLegionRaw("team", file);
    expect(requests).toEqual(actions);
    expect(files).toEqual(["dag", "wargame", "verdict"]);
  } finally {
    client.dispose();
  }
});
