// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../ui/src/App";
import type { DashboardClient } from "../ui/src/client";
import { LegionBoardTab } from "../ui/src/components/LegionBoardTab";
import { LegionView, type FocusLegionRequest } from "../ui/src/components/LegionView";
import type { DashboardLegionListItem, LegionBoardMessage } from "../ui/src/types";

const timestamp = "2026-12-29T00:00:00Z";
const channels = ["main", "ops"].map((name) => ({ name, createdAt: timestamp, members: [] }));

function post(seq: number, channel = "main", legionId = "alpha"): LegionBoardMessage {
  return {
    seq, channel, legionId, timestamp, author: "worker", text: `${legionId} post ${seq}`,
    mentions: [], channelMentions: [], citations: [], tags: [], screenshots: [],
  };
}

let root: Root;
let container: HTMLDivElement;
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

async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((b) =>
    b.getAttribute("role") === "tab" ? b.firstElementChild?.textContent === label : b.textContent.trim() === label
  );
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

function loadStyles() {
  const style = container.appendChild(document.createElement("style"));
  style.textContent = readFileSync("ui/src/styles.css", "utf8");
}

async function openDrawer() {
  const trigger = find<HTMLButtonElement>('[aria-label="Toggle Legion list"]');
  await act(async () => trigger.click());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(find(".legion-sidebar").hasAttribute("inert")).toBe(false);
  return trigger;
}

async function switchLegion(title: string) {
  const trigger = await openDrawer();
  const card = [...container.querySelectorAll<HTMLButtonElement>(".legion-card")].find(
    (item) => item.querySelector(".task-card-title")?.textContent === title
  );
  await act(async () => card!.click());
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(find(".legion-sidebar").hasAttribute("inert")).toBe(true);
}

async function mount({
  ids = ["alpha"], narrow = true, working = 1, canMutate = true,
  kinds = {} as Record<string, DashboardLegionListItem["kind"]>,
} = {}) {
  const counts = { total: 1, working, waiting: 0, stopped: 0, killed: 0, messages: 432, doneCount: 0 };
  const client = {
    capabilities: { canMutateLegions: canMutate },
    listLegions: vi.fn(async () => ({
      can_mutate_legions: canMutate,
      legions: ids.map((id) => ({
        legion_id: id, title: id, status: "active", counts, updated_at: timestamp,
        ...(kinds[id] ? { kind: kinds[id] } : {}),
      })),
    })),
    getLegionOverview: vi.fn(async (id: string) => ({
      legion: { legionId: id, title: id, status: "active", channels },
      counts, members: [{ name: "worker", role: "worker", status: working ? "working" : "waiting", taskIds: [] }],
      recentScreenshots: [], latestMessages: [post(2, "ops", id)],
      stalls: [{ kind: "unanswered_mention", seq: 2, message: "Needs reply", recommendedAction: "Reply" }],
    })),
    getLegionBoard: vi.fn(async ({ legionId }: { legionId: string }) => ({
      channels, messages: [post(1, "main", legionId), post(2, "ops", legionId)],
    })),
    getExecutors: async () => ({ executors: [], default_executor: "" }),
    getLegionRaw: async () => ({ exists: false }),
    runLegionAction: vi.fn(async () => ({})),
  };
  const render = (focusRequest?: FocusLegionRequest, isNarrow = narrow) => act(async () => {
    root.render(createElement(LegionView, {
      client: client as unknown as DashboardClient, isNarrow, focusRequest,
      nowMs: Date.parse(timestamp), liveByTaskId: {}, onJumpToTask: vi.fn(), onToast: vi.fn(),
    }));
  });
  await render();
  return { client, render };
}

it.each([
  { layout: "desktop sidebar", narrow: false },
  { layout: "narrow drawer", narrow: true },
])("filters Legion cards by type in the $layout without changing the open board", async ({ narrow }) => {
  const { client } = await mount({
    narrow, ids: ["legacy", "alpha", "beta"], kinds: { alpha: "mission", beta: "wargame" },
  });
  await click("Board");
  if (narrow) await openDrawer();
  const cards = () => [...container.querySelectorAll(".legion-sidebar .legion-card")].map((card) => [
    card.querySelector(".task-card-title")?.textContent, card.querySelector(".chip")?.textContent,
  ]);
  const missions = [["legacy", "Mission"], ["alpha", "Mission"]];
  const wargames = [["beta", "Wargame"]];
  expect(find('.legion-kind-filter [aria-pressed="true"]').textContent).toBe("All");
  expect(cards()).toEqual([...missions, ...wargames]);
  await click("Mission");
  expect(cards()).toEqual(missions);
  await click("Wargame");
  expect(cards()).toEqual(wargames);
  expect(find(".legion-sidebar").hasAttribute("inert")).toBe(false);
  expect(find(".legion-card.selected")).toBeNull();
  expect(find(".board-feed").textContent).toContain("legacy post 1");
  expect(client.listLegions).toHaveBeenCalledTimes(1);
  await click("All");
  expect(cards()).toEqual([...missions, ...wargames]);
  expect(find('.legion-card[aria-current="true"] .task-card-title').textContent).toBe("legacy");
});

it("keeps the selected Legion through an empty filter and a background refresh", async () => {
  const { client, render } = await mount({ ids: ["alpha", "beta"] });
  await render({ legionId: "beta", nonce: 1 });
  await openDrawer();
  await click("Wargame");
  expect(find(".legion-card")).toBeNull();
  expect(find(".sidebar-empty-title").textContent).toBe("No wargames");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(client.getLegionOverview.mock.calls.map(([id]) => id)).toEqual(["alpha", "beta", "beta"]);
  expect(find("h2.legion-title").textContent).toBe("beta");
  expect(find('.legion-kind-filter [aria-pressed="true"]').textContent).toBe("Wargame");
  await click("Mission");
  expect(find(".legion-card.selected .task-card-title").textContent).toBe("beta");
});

it("refreshes an explicitly focused off-page Legion until the user selects another", async () => {
  const { client, render } = await mount({ ids: ["newest"], working: 0 });
  const page = await client.listLegions();
  page.legions[0]!.status = "finished";
  client.listLegions.mockResolvedValue(page);
  await render({ legionId: "older-active", nonce: 1 });
  await click("Board");
  await act(async () => { vi.advanceTimersByTime(4000); });
  expect(client.getLegionOverview).toHaveBeenLastCalledWith("older-active");
  expect(client.getLegionBoard).toHaveBeenLastCalledWith(expect.objectContaining({ legionId: "older-active" }));
  expect(find("h2.legion-title").textContent).toBe("older-active");
  expect(find(".board-feed").textContent).toContain("older-active post 1");
  await switchLegion("newest");
  await act(async () => { vi.advanceTimersByTime(4000); });
  expect(find("h2.legion-title").textContent).toBe("newest");
});

it("retries an off-page focus after a transient error and releases it when the Legion is gone", async () => {
  const { client, render } = await mount({ working: 0 });
  client.getLegionBoard.mockRejectedValueOnce(new Error("Board unavailable"));
  await render({ legionId: "off-page", nonce: 1 });
  expect(find(".callout.err").textContent).toContain("Board unavailable");
  await act(async () => { vi.advanceTimersByTime(4000); });
  expect(find("h2.legion-title").textContent).toBe("off-page");
  client.getLegionOverview.mockRejectedValueOnce(new Error("Legion not found: off-page"));
  await act(async () => { vi.advanceTimersByTime(4000); });
  await act(async () => { vi.advanceTimersByTime(4000); });
  expect(find("h2.legion-title").textContent).toBe("alpha");
  expect(find(".callout.err")).toBeNull();
});

it("reserves scrollbar space on the mounted Legion panes and separates the collapsed preview from the header", async () => {
  await mount({ narrow: false });
  loadStyles();
  const gutter = (selector: string) => {
    expect(getComputedStyle(find(selector)).getPropertyValue("scrollbar-gutter"), selector).toBe("stable");
  };
  gutter(".legion-sidebar .task-list-scroll");
  gutter(".legion-ov-scroll");
  const preview = getComputedStyle(find('.ov-thread-head[aria-expanded="false"] + .ov-thread-now'));
  expect(parseFloat(preview.paddingTop) + parseFloat(preview.marginTop || "0")).toBeGreaterThan(0);
  for (const [tab, pane] of [["Flow", ".graph-stage-scroll"], ["Board", ".board-feed"],
    ["Members", ".legion-members-pane"], ["Raw", ".legion-raw-pre"]]) {
    await click(tab);
    gutter(pane);
  }
});

it("opens the shared list left of the title for one Legion and closes it for creation", async () => {
  await mount();
  const title = find("h2.legion-title.truncate");
  expect(title.textContent).toBe("alpha");
  expect(title.previousElementSibling?.querySelector(".legion-menu-trigger")).toBeTruthy();
  expect(find('.legion-compact-row :is(select, [role="combobox"])')).toBeNull();
  const trigger = await openDrawer();
  expect(trigger.getAttribute("aria-controls")).toBe(find(".legion-sidebar").id);
  expect(find(".legion-sidebar-head .mono").textContent).toBe("1");
  expect(find(".legion-card.selected").textContent).toContain("1 active");
  await click("New");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(find('[role="dialog"]')).toBeTruthy();
});

it("dismisses the drawer on Escape, backdrop and resize, reusing the desktop cards", async () => {
  const { render } = await mount({ ids: ["alpha", "beta"] });
  loadStyles();
  const sidebar = find(".legion-sidebar");
  const card = find(".legion-card");
  expect(getComputedStyle(sidebar).transform).toBe("translateX(-100%)");
  const trigger = await openDrawer();
  expect(document.activeElement).toBe(find('[aria-label="Close Legion list"]'));
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(document.activeElement).toBe(trigger);
  expect(sidebar.hasAttribute("inert")).toBe(true);
  await openDrawer();
  await act(async () => find(".legion-drawer-backdrop.open").click());
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  await openDrawer();
  await render(undefined, false);
  expect(trigger.disabled).toBe(true);
  expect(find(".legion-drawer-backdrop")).toBeNull();
  expect(find(".legion-card")).toBe(card);
  expect(sidebar.hasAttribute("inert")).toBe(false);
  await render(undefined, true);
  expect(trigger.disabled).toBe(false);
  expect(sidebar.hasAttribute("inert")).toBe(true);
  await switchLegion("beta");
  expect(find("h2.legion-title").textContent).toBe("beta");
  expect(find(".legion-card.selected .task-card-title").textContent).toBe("beta");
});

it("requires confirmation to finish, lets user pick outcome with roving tabIndex, supports Escape/focus recovery, and warns about working members", async () => {
  const { client } = await mount({ narrow: false });
  await click("Finish");
  expect(find('[role="alert"]').textContent).toContain("1 member is still working");
  const radios = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Finish outcome"] [role="radio"]')];
  expect(find('[role="radio"][aria-checked="true"]').textContent).toBe("Completed");
  expect(radios().map((r) => r.tabIndex)).toEqual([0, -1, -1]);

  // Escape closes confirmation and restores focus to Finish without firing an action.
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  });
  expect(find('[role="alert"]')).toBeNull();
  expect(document.activeElement?.textContent?.trim()).toBe("Finish");
  expect(client.runLegionAction).not.toHaveBeenCalled();

  await click("Finish");
  await click("Cancel");
  expect(client.runLegionAction).not.toHaveBeenCalled();

  // Failed finish restores focus to the re-enabled Finish button.
  client.runLegionAction.mockRejectedValueOnce(new Error("finish failed"));
  await click("Finish");
  await click("Cancelled");
  expect(radios().map((r) => r.tabIndex)).toEqual([-1, -1, 0]);
  await click("Confirm Finish");
  expect(client.runLegionAction).toHaveBeenCalledWith(
    expect.objectContaining({ action: "finish", legion_id: "alpha", outcome: "cancelled" })
  );
  expect(document.activeElement?.textContent?.trim()).toBe("Finish");
  expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);

  // Pick Partial via ArrowRight keyboard navigation (updating roving tabIndex) and confirm success:
  // when Finish unmounts on finished overview, focus moves to the active tab rather than document.body.
  client.runLegionAction.mockClear();
  client.getLegionOverview.mockResolvedValueOnce({
    legion: { legionId: "alpha", title: "alpha", status: "finished", outcome: "partial", channels },
    counts: { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0, messages: 432, doneCount: 0 },
    progressPct: 0,
    members: [{ name: "worker", role: "worker", status: "waiting", taskIds: [] }],
    recentScreenshots: [],
    latestMessages: [],
    stalls: [],
  });
  await click("Finish");
  const radioGroup = find('[role="radiogroup"][aria-label="Finish outcome"]');
  expect(find('[role="radio"][aria-checked="true"]').textContent).toBe("Completed");
  await act(async () => {
    radioGroup.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  });
  expect(find('[role="radio"][aria-checked="true"]').textContent).toBe("Partial");
  expect(radios().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
  await click("Confirm Finish");
  expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: "finish", legion_id: "alpha", outcome: "partial" })
  );
  expect(document.activeElement?.getAttribute("role")).toBe("tab");
  expect(document.activeElement?.getAttribute("aria-selected")).toBe("true");
});

it("does not steal focus if the user focuses sidebar search during a slow finish request", async () => {
  const { client } = await mount({ narrow: false });
  let resolveFinish!: (value: Record<string, unknown>) => void;
  client.runLegionAction.mockImplementationOnce(
    () => new Promise<Record<string, unknown>>((resolve) => { resolveFinish = resolve; })
  );
  client.getLegionOverview.mockResolvedValueOnce({
    legion: { legionId: "alpha", title: "alpha", status: "finished", outcome: "completed", channels },
    counts: { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0, messages: 432, doneCount: 0 },
    progressPct: 100,
    members: [{ name: "worker", role: "worker", status: "waiting", taskIds: [] }],
    recentScreenshots: [],
    latestMessages: [],
    stalls: [],
  });

  await click("Finish");
  await click("Confirm Finish");
  // While the slow finish request is still in flight, user opens sidebar search and focuses the input.
  await act(async () => find<HTMLButtonElement>('button[aria-label="Search legions"]').click());
  const searchInput = find<HTMLInputElement>('input[type="search"]');
  expect(document.activeElement).toBe(searchInput);

  await act(async () => {
    resolveFinish({ ok: true });
    await Promise.resolve();
  });
  expect(document.activeElement).toBe(searchInput);
});

it("displays terminal outcome badges and truthful progress in LegionView sidebar and header", async () => {
  const counts = { total: 2, working: 0, waiting: 2, stopped: 0, killed: 0, messages: 2, doneCount: 0 };
  const rows: DashboardLegionListItem[] = [
    { legion_id: "lgn_done", title: "Done Mission", cwd: "/repo", cwd_name: "repo", status: "finished", outcome: "completed", created_at: timestamp, updated_at: timestamp, channels_count: 1, counts, progress_pct: 100, stalls_count: 0, active_members: [] },
    { legion_id: "lgn_part", title: "Partial Mission", cwd: "/repo", cwd_name: "repo", status: "finished", outcome: "partial", created_at: timestamp, updated_at: timestamp, channels_count: 1, counts, progress_pct: 50, stalls_count: 0, active_members: [] },
    { legion_id: "lgn_canc", title: "Cancelled Mission", cwd: "/repo", cwd_name: "repo", status: "finished", outcome: "cancelled", created_at: timestamp, updated_at: timestamp, channels_count: 1, counts, progress_pct: 0, stalls_count: 0, active_members: [] },
    { legion_id: "lgn_leg", title: "Legacy Mission", cwd: "/repo", cwd_name: "repo", status: "finished", created_at: timestamp, updated_at: timestamp, channels_count: 1, counts, progress_pct: 0, stalls_count: 0, active_members: [] },
  ];
  const client = {
    capabilities: { canMutateLegions: true },
    listLegions: vi.fn(async () => ({ can_mutate_legions: true, legions: rows })),
    getLegionOverview: vi.fn(async (id: string) => {
      const row = rows.find(r => r.legion_id === id)!;
      return {
        legion: { legionId: id, title: row.title, status: row.status, ...(row.outcome ? { outcome: row.outcome } : {}), channels },
        counts,
        progressPct: row.progress_pct,
        plan: { goal: "Goal", updatedAt: timestamp, steps: Array.from({ length: 6 }, (_, i) => ({ title: `S${i + 1}`, status: "pending" })) },
        members: [{ name: "worker", role: "worker", status: "waiting", taskIds: [] }],
        recentScreenshots: [],
        latestMessages: [],
        stalls: [],
      };
    }),
    getLegionBoard: vi.fn(async () => ({ channels, messages: [] })),
    runLegionAction: vi.fn(async () => ({})),
  };
  await act(async () => {
    root.render(createElement(LegionView, {
      client: client as unknown as DashboardClient, isNarrow: false,
      focusRequest: { legionId: "lgn_canc", nonce: 1 },
      nowMs: Date.parse(timestamp), liveByTaskId: {}, onJumpToTask: vi.fn(), onToast: vi.fn(),
    }));
  });

  const cards = [...container.querySelectorAll<HTMLElement>(".legion-sidebar .legion-card")];
  expect(cards).toHaveLength(4);
  expect(cards[0].querySelector(".task-card-foot .chip.ok")?.textContent).toBe("Completed");
  expect(cards[0].textContent).toContain("100%");
  expect(cards[1].querySelector(".task-card-foot .chip.warn")?.textContent).toBe("Partial");
  expect(cards[1].textContent).toContain("50%");
  expect(cards[2].querySelector(".task-card-foot .chip.subtle")?.textContent).toBe("Cancelled");
  expect(cards[2].textContent).toContain("0%");
  expect(cards[3].querySelector(".task-card-foot .chip.subtle")?.textContent).toBe("Finished");
  expect(cards[3].textContent).toContain("0%");
  expect(container.querySelector(".legion-compact-row .chip.subtle")?.textContent).toBe("Cancelled");
  expect(container.querySelector(".legion-head-actions button")).toBeNull();
});

it("exposes the drawer without granting read-only users mutation controls", async () => {
  await mount({ canMutate: false });
  await openDrawer();
  expect(find(".legion-sidebar-head .btn")).toBeNull();
  expect(find('[title="Mark legion finished"]')).toBeNull();
});

it("keeps creation accessible from the empty drawer", async () => {
  await mount({ ids: [] });
  await openDrawer();
  expect(find(".sidebar-empty-title").textContent).toBe("No legions yet");
  await click("New");
  expect(find('[role="dialog"]')).toBeTruthy();
});

it.each([390, 1024])("keeps both topbar icon buttons at 26px with no padding at %ipx", async (width) => {
  vi.stubGlobal("innerWidth", width);
  const { client: legionClient } = await mount();
  const client = {
    ...legionClient,
    capabilities: { canToggleFullscreen: true, canMutateLegions: true },
    getDisplayMode: () => "inline",
    onDisplayModeChange: vi.fn(),
    onCapabilitiesChange: vi.fn(),
    onBootstrap: vi.fn(),
    dispose: vi.fn(),
    listTasks: async () => ({ tasks: [], status_counts: {}, facets: { executors: [], cwds: [] } }),
  } as unknown as DashboardClient;
  await act(async () => root.render(createElement(App, { client })));
  loadStyles();
  expect(!!find(".theme-cycle-btn")).toBe(width === 390);
  const buttons = container.querySelectorAll(".icon-btn.topbar-refresh-btn");
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    const style = getComputedStyle(button);
    expect([style.width, style.height]).toEqual(["26px", "26px"]);
    expect([style.paddingLeft, style.paddingRight, style.paddingTop, style.paddingBottom].map(parseFloat))
      .toEqual([0, 0, 0, 0]);
    expect(button.querySelector("svg")?.getAttribute("width")).toBe("13");
  }
});

it("opens the requested channel, consumes Ping once and isolates tabs across a forced focus change", async () => {
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(2500);
  const scroll = vi.spyOn(Element.prototype, "scrollTo");
  const { client, render } = await mount({ ids: ["alpha", "beta"], working: 0 });
  expect(client.getLegionOverview).toHaveBeenCalledTimes(1);
  expect(client.getLegionBoard).toHaveBeenCalledTimes(1);
  expect(find(".sw-utab-count").textContent).toBe("432");
  await act(async () => find(".attention-bar-head").click());
  await click("Open board");
  const target = () => find('[role="combobox"][aria-label="Target channel"]').dataset.value;
  expect(target()).toBe("ops");
  await click("Members");
  await click("Ping");
  const draft = () => find<HTMLTextAreaElement>(".composer-textarea").value;
  expect(draft()).toBe("@worker ");
  await click("Overview");
  await click("Board");
  expect(draft()).toBe("");
  expect(find(".board-feed").scrollTop).toBe(2500);
  expect(scroll).not.toHaveBeenCalled();
  await click("Filters");
  await click("Finish");
  expect(find('[role="alert"]').textContent).not.toContain("still working");
  await render({ legionId: "beta", nonce: 1 });
  expect(client.getLegionOverview).toHaveBeenCalledTimes(2);
  expect(client.getLegionBoard).toHaveBeenCalledTimes(2);
  expect(find('[role="alert"]')).toBeNull();
  expect(find(".board-toolbar .collapse-wrap.open")).toBeNull();
  expect(find(".board-feed").textContent).toContain("beta post 1");
  expect(target()).toBe("main");
});

it("discards a superseded load when the user switches during an in-flight refresh", async () => {
  const { client, render } = await mount({ ids: ["alpha", "beta"] });
  let reject!: (reason: Error) => void;
  client.getLegionBoard.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await render({ legionId: "alpha", nonce: 1 });
  await switchLegion("beta");
  expect(find(".legion-tab-content")).toBeNull();
  await act(async () => reject(new Error("stale failure")));
  expect(find(".callout.err")).toBeNull();
  expect(find(".ov-thread-now").textContent).toContain("beta post 2");
  expect(client.getLegionOverview.mock.calls.map(([id]) => id)).toEqual(["alpha", "alpha", "beta"]);
});

it("clears the previous feed on a failed switch and keeps the drawer available for recovery", async () => {
  const { client } = await mount({ ids: ["alpha", "beta"] });
  await click("Board");
  client.getLegionBoard.mockRejectedValueOnce(new Error("Board unavailable"));
  await switchLegion("beta");
  expect(find(".callout.err").textContent).toContain("Board unavailable");
  expect(find(".legion-tab-content")).toBeNull();
  await switchLegion("alpha");
  expect(find(".callout.err")).toBeNull();
  expect(find(".board-feed").textContent).toContain("alpha post 1");
});

it("pins on entry, layout settlement and channel changes, then follows visible new sequences past the cap", async () => {
  const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(15000);
  const scroll = vi.spyOn(Element.prototype, "scrollTo").mockImplementation(() => {});
  const render = (start: number, initialChannel?: string) => act(async () => {
    root.render(createElement(LegionBoardTab, {
      client: {} as DashboardClient, legionId: "alpha", channels, initialChannel, members: [],
      messages: Array.from({ length: 300 }, (_, i) => post(start + i)),
      canMutate: true, nowMs: Date.parse(timestamp), onRefresh: vi.fn(), onJumpToTask: vi.fn(), onToast: vi.fn(),
    }));
  });
  await render(1);
  const feed = find(".board-feed");
  expect(feed.scrollTop).toBe(15000);
  height.mockReturnValue(16000);
  act(() => vi.advanceTimersToNextFrame());
  expect(feed.scrollTop).toBe(16000);
  expect(scroll).not.toHaveBeenCalled();
  await render(2);
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 16000, behavior: "smooth" });
  await act(async () => {
    feed.scrollTop = 5000;
    feed.dispatchEvent(new Event("scroll"));
  });
  const follow = find<HTMLInputElement>(".board-toolbar input[type=checkbox]");
  expect(follow.checked).toBe(false);
  await render(3);
  expect(feed.scrollTop).toBe(5000);
  await act(async () => follow.click());
  expect(feed.scrollTop).toBe(16000);
  height.mockReturnValue(1800);
  await render(3, "ops");
  expect(feed.scrollTop).toBe(1800);
  expect(find('[role="combobox"][aria-label="Target channel"]').dataset.value).toBe("ops");
  await render(4, "ops");
  expect(scroll).toHaveBeenCalledTimes(1);
});

it("closes the narrow Legion drawer on the first Escape after viewing a narrow Task detail", async () => {
  vi.stubGlobal("innerWidth", 390);
  const { client: legionClient } = await mount({ ids: ["alpha", "beta"] });
  const item = {
    task_id: "tsk_narrow_1", title: "Narrow task", status: "completed", kind: "run", adapter: "codex",
    executor: "codex", cwd: "/repo", cwd_name: "repo", created_at: timestamp, updated_at: timestamp,
    resume_children_count: 0, worktree: false, worktree_path: null, blockers_count: 0, changed_files_count: 0,
    has_raw_output: false, log_path: "output.log", log_bytes: 0, last_activity_at: null,
    liveness: "terminal", is_active: false, cancellable: false,
  };
  const client = {
    ...legionClient,
    capabilities: { canToggleFullscreen: false, canMutateLegions: true },
    getDisplayMode: () => "inline",
    onDisplayModeChange: vi.fn(),
    onCapabilitiesChange: vi.fn(),
    onBootstrap: vi.fn(),
    dispose: vi.fn(),
    listTasks: vi.fn(async () => ({
      tasks: [item], total_matching: 1, corrupt_count: 0, generated_at: timestamp, server_mode: "http",
      status_counts: { all: 1, running: 0, completed: 1, failed: 0, cancelled: 0, timed_out: 0 },
      facets: { executors: ["codex"], cwds: [] },
    })),
    getTaskDetail: vi.fn(async () => ({ task: item, lineage: { parent: null, children: [] } })),
    getTaskLog: vi.fn(async () => ({
      task_id: item.task_id, status: "completed", is_active: false, exists: true, file_size: 0,
      mtime_ms: null, start_byte: 0, end_byte: 0, next_cursor_byte: 0, has_more_before: false,
      incremental: false, mode: "both", events: [], events_truncated: false, in_flight_count: 0,
      raw_lines: [], raw_truncated: false,
    })),
  } as unknown as DashboardClient;
  await act(async () => root.render(createElement(App, { client })));
  await act(async () => { vi.advanceTimersByTime(1); });

  const topbarTab = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(".topbar-tabs button")].find((b) =>
      b.textContent.includes(label)
    )!;
  await act(async () => topbarTab("Tasks").click());
  await act(async () => find(".task-card").click());
  expect(find(".detail-header")).toBeTruthy();

  // An already-handled Escape inside Tasks must not exit mobile detail.
  await act(async () => {
    const handled = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
  });
  expect(find(".detail-header")).toBeTruthy();

  // Switch to Legions, open the narrow drawer, and dismiss it with a single Escape.
  await act(async () => topbarTab("Legions").click());
  const trigger = await openDrawer();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(find(".legion-sidebar").hasAttribute("inert")).toBe(true);
});

it("handles Escape, backdrop close, keydown isolation, and focus restoration for the Create Legion modal (#110)", async () => {
  const { client: legionClient } = await mount({ narrow: false, canMutate: true });
  const client = {
    ...legionClient,
    capabilities: { canToggleFullscreen: false, canMutateLegions: true },
    getDisplayMode: () => "inline",
    onDisplayModeChange: vi.fn(),
    onCapabilitiesChange: vi.fn(),
    onBootstrap: vi.fn(),
    dispose: vi.fn(),
    listTasks: vi.fn(async () => ({
      tasks: [], total_matching: 0, corrupt_count: 0, generated_at: timestamp, server_mode: "http",
      status_counts: { all: 0, running: 0, completed: 0, failed: 0, cancelled: 0, timed_out: 0 },
      facets: { executors: [], cwds: [] },
    })),
  } as unknown as DashboardClient;
  await act(async () => root.render(createElement(App, { client })));
  await act(async () => { vi.advanceTimersByTime(1); });

  const newBtn = [...container.querySelectorAll<HTMLButtonElement>(".legion-sidebar-head button")].find(
    (b) => b.textContent?.trim() === "New"
  )!;
  expect(newBtn).toBeDefined();
  newBtn.focus();
  await act(async () => newBtn.click());
  const modal = find('.modal-backdrop[aria-label="Create Legion"]');
  expect(modal).toBeTruthy();
  expect(modal.contains(document.activeElement)).toBe(true);

  // Pressing 'r' on a non-input button inside the modal must NOT trigger global refresh
  vi.mocked(legionClient.listLegions).mockClear();
  const cancelBtn = [...modal.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === "Cancel"
  )!;
  cancelBtn.focus();
  await act(async () => {
    cancelBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true }));
  });
  expect(legionClient.listLegions).not.toHaveBeenCalled();

  // Clicking inside the modal card must not dismiss it
  await act(async () => modal.querySelector<HTMLElement>(".modal-card")!.click());
  expect(find('.modal-backdrop[aria-label="Create Legion"]')).toBeTruthy();

  // Pressing Escape closes the modal and restores focus to New
  await act(async () => {
    cancelBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(find('.modal-backdrop[aria-label="Create Legion"]')).toBeNull();
  expect(document.activeElement).toBe(newBtn);

  // Clicking the backdrop closes the modal and restores focus to New
  await act(async () => newBtn.click());
  await act(async () => find('.modal-backdrop[aria-label="Create Legion"]').click());
  expect(find('.modal-backdrop[aria-label="Create Legion"]')).toBeNull();
  expect(document.activeElement).toBe(newBtn);

  // On desktop when the opener is unavailable (e.g. body focus / detached opener) and triggerRef is disabled,
  // closing the modal restores focus to an enabled control inside the Legion workspace instead of document.body.
  newBtn.blur();
  expect(document.activeElement).toBe(document.body);
  await act(async () => newBtn.click());
  await act(async () => {
    find('.modal-backdrop[aria-label="Create Legion"] input').dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    );
  });
  expect(find('.modal-backdrop[aria-label="Create Legion"]')).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
  expect(find(".legion-workspace").contains(document.activeElement)).toBe(true);
  expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);
});
