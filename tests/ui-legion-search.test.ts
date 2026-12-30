// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import type { Window as HappyWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DashboardClient } from "../ui/src/client";
import { LegionView } from "../ui/src/components/LegionView";
import type { DashboardLegionListItem } from "../ui/src/types";

declare const window: HappyWindow;
let root: Root;
let container: HTMLDivElement;
const originalWidth = window.innerWidth;
const date = (day: number) => `2026-12-0${day}T12:00:00Z`;
const current = { session_id: "session-1", label: "North", is_current: true };
const recent = ["Beacon", "Archive", "Mirror", "Relay"];
const counts = { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0, messages: 0, doneCount: 0 };

function records(): (DashboardLegionListItem & { commander?: unknown })[] {
  const base = {
    cwd_name: "repo", cwd: "/left/repo", channels_count: 1, counts,
    stalls_count: 0, status: "active", kind: "mission",
  } as const;
  return [
    { ...base, legion_id: "lgn_11", title: "Beacon", created_at: date(1), updated_at: date(8),
      counts: { ...counts, working: 1, waiting: 0 }, active_members: ["Sasha"], progress_pct: 50, commander: current },
    { ...base, legion_id: "lgn_22", title: "Mirror", created_at: date(2), updated_at: date(6),
      kind: "wargame", goal: "Check throughput", cwd: "/right/repo", stalls_count: 1, progress_pct: 20,
      commander: "Delta", counts: { ...counts, working: 1, waiting: 0 }, active_members: ["Marta"] },
    { ...base, legion_id: "lgn_33", title: "Archive", created_at: date(3), updated_at: date(7),
      status: "finished", progress_pct: 100, active_members: [] },
    { ...base, legion_id: "lgn_44", title: "Relay", created_at: date(4), updated_at: date(5),
      kind: "wargame", counts: { ...counts, waiting: 0, waitingForHuman: 1 },
      progress_pct: 10, commander: current, active_members: [] },
  ];
}

const find = (selector: string) => container.querySelector<HTMLElement>(selector)!;
const button = (name: string) => find(`button[aria-label="${name}"]`);
const search = () => button("Search legions");
const filters = () => button("Filter & Sort");
const cards = () => [...container.querySelectorAll(".legion-card .task-card-title")].map(el => el.textContent);
const click = (el: HTMLElement) => act(async () => el.click());
const byText = (selector: string, label: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent?.trim() === label)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeMode;
  window.happyDOM.setViewport({ width: originalWidth });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(narrow = false, legions = records()) {
  window.happyDOM.setViewport({ width: narrow ? 320 : 1024 });
  const client = {
    capabilities: { canMutateLegions: false },
    listLegions: vi.fn(async () => ({ can_mutate_legions: false, legions })),
    getLegionOverview: vi.fn(async (id: string) => {
      const item = legions.find(l => l.legion_id === id)!;
      const name = item.active_members[0] ?? (item.title === "Archive" ? "RetiredReviewer" : "Builder");
      return {
        legion: { legionId: id, title: item.title, status: item.status, channels: [] }, counts: item.counts,
        members: [{ name, role: "worker", status: item.counts.working ? "working" : "waiting", taskIds: [] }],
        stalls: [], recentScreenshots: [], latestMessages: [],
      };
    }),
    getLegionBoard: vi.fn(async () => ({ channels: [], messages: [] })),
  };
  await act(async () => root.render(createElement(LegionView, {
    client: client as unknown as DashboardClient, isNarrow: narrow, nowMs: Date.parse(date(9)),
    liveByTaskId: {}, onJumpToTask: vi.fn(), onToast: vi.fn(),
  })));
  if (narrow) await click(button("Toggle Legion list"));
  return client;
}

async function type(value: string) {
  const input = find('input[type="search"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const escape = () => act(async () => {
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
});

async function choose(name: string, label: string) {
  await click(button(name));
  const option = byText('[role="option"]', label);
  expect(option, `${name} / ${label}`).toBeTruthy();
  await click(option);
  expect(filters().getAttribute("aria-expanded")).toBe("true");
}

it("matches summary fields immediately and caches inactive members without changing the open Legion", async () => {
  const client = await mount();
  await click(search());
  expect(document.activeElement).toBe(find('input[type="search"]'));
  for (const [query, title] of [
    ["  BEAC  ", "Beacon"], ["throughput", "Mirror"], ["LGN_33", "Archive"],
    ["/RIGHT/", "Mirror"], ["mArt", "Mirror"],
  ]) {
    await type(query);
    expect(cards(), query).toEqual([title]);
  }
  expect(client.getLegionOverview).toHaveBeenCalledTimes(1);
  await type("retired");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(cards()).toEqual(["Archive"]);
  await type("reviewer");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(cards()).toEqual(["Archive"]);
  expect(client.getLegionOverview.mock.calls.filter(([id]) => id === "lgn_33")).toHaveLength(1);
  expect(client.getLegionBoard).toHaveBeenCalledTimes(1);
  expect(find("h2.legion-title").textContent).toBe("Beacon");
  await type("no such legion");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(cards()).toEqual([]);
  expect(find(".sidebar-empty-note[role=status]")).toBeTruthy();
  await click(button("Clear search"));
  expect(cards()).toEqual(recent);
  expect(search().querySelector(".legion-filter-dot")).toBeNull();
});

it("keeps the latest query during a roster read, then invalidates names after a refresh", async () => {
  const client = await mount();
  const getOverview = client.getLegionOverview.getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  client.getLegionOverview.mockImplementationOnce(async (id) => {
    await pending;
    return getOverview(id);
  });
  await click(search());
  await type("retired");
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  await type("beacon");
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(client.getLegionOverview.mock.calls.map(([id]) => id)).toEqual(["lgn_11", "lgn_33", "lgn_44"]);
  await act(async () => release());
  expect(cards()).toEqual(["Beacon"]);
  await type("retired");
  expect(cards()).toEqual(["Archive"]);
  const updated = records();
  updated[2].updated_at = date(9);
  client.listLegions.mockResolvedValue({ can_mutate_legions: false, legions: updated });
  client.getLegionOverview.mockImplementation(async (id) => {
    const detail = await getOverview(id);
    if (id === "lgn_33") detail.members[0].name = "NewReviewer";
    return detail;
  });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(cards()).toEqual([]);
  await type("newreviewer");
  expect(cards()).toEqual(["Archive"]);
  expect(find("h2.legion-title").textContent).toBe("Beacon");
});

it("preserves available matches and reports a partial member lookup without failing the detail pane", async () => {
  const client = await mount();
  client.getLegionOverview.mockRejectedValueOnce(new Error("Unavailable"));
  await click(search());
  await type("beacon");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(cards()).toEqual(["Beacon"]);
  expect(find(".legion-sidebar [role=status]").textContent).toContain("Some member names");
  expect(find(".legion-detail-pane .callout.err")).toBeNull();
  await click(button("Clear search"));
  expect(find(".legion-sidebar [role=status]")).toBeNull();
});

it("finds named Mission coordinators even when every counted worker is active", async () => {
  const legions = records();
  legions[1].kind = "mission";
  const client = await mount(false, legions);
  const getOverview = client.getLegionOverview.getMockImplementation()!;
  client.getLegionOverview.mockImplementation(async (id) => {
    const detail = await getOverview(id);
    if (id === "lgn_22") {
      detail.members.push({ ...detail.members[0], role: "coordinator", name: "atlas" });
    }
    return detail;
  });
  await click(search());
  await type("Atlas");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(cards()).toEqual(["Mirror"]);
});

it("reaches later rosters when a full batch fails more slowly than polling", async () => {
  const legions = records();
  const list = [legions[0], ...Array.from({ length: 4 }, (_, i) => ({
    ...legions[3], legion_id: `slow_${i}`, updated_at: date(8),
  })), legions[2]];
  const client = await mount(false, list);
  const getOverview = client.getLegionOverview.getMockImplementation()!;
  client.listLegions.mockImplementation(async () => ({
    can_mutate_legions: false, legions: list.map((item) => ({ ...item })),
  }));
  client.getLegionOverview.mockImplementation(async (id) => {
    if (id.startsWith("slow_")) {
      await new Promise((resolve) => setTimeout(resolve, 4500));
      throw new Error("Unavailable");
    }
    return getOverview(id);
  });
  await click(search());
  await type("retired");
  for (const ms of [200, 2500, 2300, 300, 2500]) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }
  expect(client.listLegions.mock.calls.length).toBeGreaterThan(1);
  expect(client.getLegionOverview.mock.calls.filter(([id]) => id.startsWith("slow_"))).toHaveLength(4);
  expect(cards()).toEqual(["Archive"]);
  expect(find(".legion-sidebar [role=status]").textContent).toContain("Some member names");
});

it("derives distinct full workspace paths and combines them with each status", async () => {
  await mount();
  await click(filters());
  await choose("Status", "Active");
  expect(cards()).toEqual(["Beacon", "Mirror", "Relay"]);
  await choose("Status", "Waiting for Human");
  expect(cards()).toEqual(["Relay"]);
  await choose("Status", "Has Stalls");
  expect(cards()).toEqual(["Mirror"]);
  await choose("Status", "Finished");
  expect(cards()).toEqual(["Archive"]);
  await click(button("Workspace"));
  expect([...document.querySelectorAll('[role="option"]')].map(el => el.textContent).sort())
    .toEqual(["/left/repo", "/right/repo", "All"]);
  await click(byText('[role="option"]', "/right/repo"));
  expect(cards()).toEqual([]);
  await choose("Status", "All");
  expect(cards()).toEqual(["Mirror"]);
  await choose("Workspace", "/left/repo");
  expect(cards()).toEqual(["Beacon", "Archive", "Relay"]);
});

it("sorts by attention, progress, creation time and latest update", async () => {
  await mount();
  expect(cards()).toEqual(recent);
  await click(filters());
  await choose("Sort", "Needs attention first");
  expect(cards()).toEqual(["Relay", "Mirror", "Beacon", "Archive"]);
  await choose("Sort", "Progress");
  expect(cards()).toEqual(["Archive", "Beacon", "Mirror", "Relay"]);
  await choose("Sort", "Created time");
  expect(cards()).toEqual(["Relay", "Archive", "Mirror", "Beacon"]);
  await choose("Sort", "Recently updated");
  expect(cards()).toEqual(recent);
  expect(filters().querySelector(".legion-filter-dot")).toBeNull();
});

it("distinguishes the current session, specific Commanders and unassigned records when grouping", async () => {
  await mount();
  await click(filters());
  await choose("Commander", "Current session");
  expect(cards()).toEqual(["Beacon", "Relay"]);
  await choose("Commander", "Delta");
  expect(cards()).toEqual(["Mirror"]);
  await choose("Commander", "Legacy / Unassigned");
  expect(cards()).toEqual(["Archive"]);
  await choose("Commander", "All");
  await click(find('.legion-sidebar input[type="checkbox"]'));
  const groups = [...container.querySelectorAll(".task-group-header")];
  expect(groups).toHaveLength(3);
  for (const label of ["North", "Delta", "Legacy / Unassigned"]) {
    expect(groups.some(group => group.textContent?.includes(label))).toBe(true);
  }
  const north = groups.find(group => group.textContent === "North")!;
  expect(north.nextElementSibling?.querySelector(".task-card-title")?.textContent).toBe("Beacon");
  expect(north.nextElementSibling?.nextElementSibling?.querySelector(".task-card-title")?.textContent).toBe("Relay");
});

it("does not infer a current session from a selection when attribution is missing", async () => {
  const legions = records();
  for (const item of legions) delete item.commander;
  await mount(false, legions);
  await click(filters());
  await click(button("Commander"));
  expect(byText('[role="option"]', "Current session").getAttribute("aria-disabled")).toBe("true");
  await click(byText('[role="option"]', "Legacy / Unassigned"));
  expect(cards()).toEqual(recent);
  await choose("Status", "Finished");
  expect(cards()).toEqual(["Archive"]);
});

it("keeps identically labelled Commander sessions distinct", async () => {
  const legions = records();
  legions[1].commander = { sessionId: "session-2", name: "North" };
  await mount(false, legions);
  await click(filters());
  await choose("Commander", "North · session-2");
  expect(cards()).toEqual(["Mirror"]);
  await choose("Commander", "North · session-1");
  expect(cards()).toEqual(["Beacon", "Relay"]);
});

it.each([false, true])("combines kind, search and filters, dismisses each layer and resets (narrow=%s)", async narrow => {
  const client = await mount(narrow);
  await click(byText(".legion-kind-filter button", "Wargame"));
  await click(search());
  await type("/left/");
  expect(cards()).toEqual(["Relay"]);
  await type("mirror");
  await escape();
  expect(search().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(search());
  expect(search().querySelector(".legion-filter-dot")).toBeTruthy();
  expect(cards()).toEqual(["Mirror"]);
  await click(search());
  await click(button("Clear search"));
  expect(search().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(search());
  expect(cards()).toEqual(["Mirror", "Relay"]);
  await click(search());
  await type("mirror");
  await click(filters());
  await choose("Status", "Waiting for Human");
  expect(cards()).toEqual([]);
  expect(filters().querySelector(".legion-filter-dot")).toBeTruthy();
  await click(button("Sort"));
  await escape();
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(filters().getAttribute("aria-expanded")).toBe("true");
  await escape();
  expect(filters().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(filters());
  expect(find(".legion-sidebar").hasAttribute("inert")).toBe(false);
  await click(search());
  await click(find(".legion-sidebar-head"));
  expect(search().getAttribute("aria-expanded")).toBe("false");
  await click(filters());
  await choose("Workspace", "/left/repo");
  await choose("Commander", "Current session");
  await choose("Sort", "Progress");
  await click(find('.legion-sidebar input[type="checkbox"]'));
  await click(find(".legion-sidebar-head"));
  expect(filters().getAttribute("aria-expanded")).toBe("false");
  await click(filters());
  await click(byText(".legion-sidebar button", "Reset"));
  expect(cards()).toEqual(recent);
  expect(find('.legion-kind-filter [aria-pressed="true"]').textContent).toBe("All");
  expect(find(".legion-filter-dot, .task-group-header")).toBeNull();
  expect(find(".legion-card.selected .task-card-title").textContent).toBe("Beacon");
  expect(client.listLegions).toHaveBeenCalledTimes(1);
});

it.each([false, true])("matches segmented control geometry and floats both panels in both themes (narrow=%s)", async narrow => {
  await mount(narrow);
  container.appendChild(document.createElement("style")).textContent = readFileSync("ui/src/styles.css", "utf8");
  const kind = find(".legion-kind-filter");
  expect(kind.nextElementSibling).toBe(search());
  expect(search().nextElementSibling).toBe(filters());
  for (const theme of ["light", "dark"]) {
    Object.assign(document.documentElement.dataset, { theme, themeMode: theme });
    const segment = getComputedStyle(kind);
    expect(segment.height).toBe("26px");
    for (const trigger of [search(), filters()]) {
      const style = getComputedStyle(trigger);
      for (const key of ["height", "borderRadius", "borderTopWidth", "borderTopColor", "backgroundColor"] as const) {
        expect(style[key], `${theme} / ${key}`).toBe(segment[key]);
      }
      await click(trigger);
      const panel = find('.legion-sidebar [role="dialog"]');
      expect(getComputedStyle(panel).position).toBe("absolute");
      expect(panel.closest(".task-list-scroll")).toBeNull();
      await escape();
    }
  }
});
