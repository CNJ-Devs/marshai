// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import type { Window as HappyWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../ui/src/App";
import type { DashboardClient } from "../ui/src/client";

declare const window: HappyWindow;
let originalWidth: number;
let root: Root;
let container: HTMLDivElement;

async function mount(width = 1024) {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  originalWidth = window.innerWidth;
  window.happyDOM.setViewport({ width });
  container = document.body.appendChild(document.createElement("div"));
  container.appendChild(document.createElement("style")).textContent = readFileSync("ui/src/styles.css", "utf8");
  root = createRoot(container.appendChild(document.createElement("div")));
  const counts = { total: 1, working: 0, waiting: 1, messages: 0 };
  const channels = [{ name: "main" }];
  const client = {
    capabilities: { canMutateLegions: true, canToggleFullscreen: true },
    getDisplayMode: () => "inline", onDisplayModeChange: vi.fn(), onCapabilitiesChange: vi.fn(),
    onBootstrap: vi.fn(), dispose: vi.fn(),
    listTasks: async () => ({ tasks: [], status_counts: {}, facets: { executors: [], cwds: [] } }),
    listLegions: async () => ({
      can_mutate_legions: true, legions: [{ legion_id: "team", title: "Team", status: "active", counts }],
    }),
    getLegionOverview: async () => ({
      legion: { legionId: "team", title: "Team", status: "active", channels }, counts,
      members: [{ name: "dev", role: "worker", status: "waiting", executor: "codex", taskIds: [] }],
      recentScreenshots: [], latestMessages: [], stalls: [],
    }),
    getLegionBoard: async () => ({ channels, messages: [] }),
    getLegionRaw: async () => ({ content: "", exists: false }),
    getExecutors: async () => ({
      server: {}, strategy: {}, default_executor: "codex",
      executors: [{ name: "codex", adapter: "codex", enabled: true, health: { status: "ready" } }],
    }),
    getStats: async () => ({
      summary: { total_tasks: 0, by_status: {}, by_kind: {}, duration_ms: {}, tokens: {}, reviews: {}, worktrees: {} },
      by_executor: [],
    }),
  } as unknown as DashboardClient;
  await act(async () => root.render(createElement(App, { client })));
  await act(async () => { vi.advanceTimersByTime(1); });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.happyDOM.setViewport({ width: originalWidth });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((item) =>
    (item.role === "tab" ? item.querySelector("span") : item)?.textContent?.trim() === label
  );
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

function styles(selector: string) {
  const matches = [...container.querySelectorAll(selector)];
  expect(matches.length, selector).toBeGreaterThan(0);
  return matches.map((el) => getComputedStyle(el));
}

function aligned(row: string, height: "26px" | "30px", ...controls: string[]) {
  for (const control of controls) {
    const selector = `${row} ${control}`;
    for (const style of styles(selector)) {
      expect(style.boxSizing, selector).toBe("border-box");
      expect(style.height, selector).toBe(height);
    }
  }
}

it("aligns Board search and quick inserts, Members search and both model forms", async () => {
  await mount();
  await click("Board");
  aligned(".board-search-row", "26px", ".search-input", ".btn.xs");
  aligned(".composer-chips", "26px", ".dropdown-select.xs", ".chip.clickable");
  expect(styles(".composer-chips .chip.clickable")).toHaveLength(4);
  await click("Members");
  aligned(".members-toolbar", "26px", ".search-input", ".btn.xs");
  await click("Model");
  aligned(".inline-popover", "26px", ".input.xs", ".dropdown-select.xs");
  await click("Add Worker");
  aligned(".add-worker-form .form-field", "30px", ".input.sm", ".dropdown-select");
});

it("aligns both Flow player rows and the Raw toolbar", async () => {
  await mount();
  await click("Flow");
  aligned(".player-row.sub", "26px", ".segmented.xs", ".compact-select", ".btn.xs");
  const [speed] = styles(".player-row .compact-select");
  expect([speed.width, speed.minWidth, speed.paddingLeft, speed.paddingRight]).toEqual(["58px", "54px", "7px", "7px"]);
  aligned(".player-row:not(.sub)", "26px", ".btn-group .icon-btn.xs", ".filter-chip");
  await click("Raw");
  aligned(".raw-toolbar", "26px", ".segmented.xs", ".icon-btn.xs", ".btn.xs");
});

it("aligns Tasks and Stats controls while keeping card badges compact", async () => {
  await mount();
  await click("Tasks");
  aligned(".filter-controls", "26px", ".search-input", ".dropdown-select.xs", ".icon-btn.xs");
  await click("Stats");
  aligned(".stats-toolbar", "30px", ".segmented.sm", ".dropdown-select.sm", ".btn.sm");
  for (const style of styles(".stats-toolbar .segmented button")) {
    expect([style.height, style.paddingLeft]).toEqual(["100%", "10px"]);
  }
  const [badge] = styles(".exec-card .chip.ok");
  expect([badge.paddingTop, badge.paddingRight, badge.paddingBottom, badge.paddingLeft])
    .toEqual(["1px", "6px", "1px", "6px"]);
  expect(["", "auto"]).toContain(badge.height);
});

it.each([390, 550, 1024])("aligns the topbar, Legion header and kind filter at %ipx", async (width) => {
  await mount(width);
  aligned(".topbar", "26px", ".topbar-tabs", ".quota-trigger-pill", ".live-ping-pill", ".theme-switcher", ".topbar-refresh-btn");
  aligned(".legion-compact-row", "26px", ".legion-menu-trigger", ".btn.xs");
  aligned(".legion-sidebar", "26px", ".legion-kind-filter");
  await click("Finish");
  aligned(".inline-popover", "26px", ".segmented.xs", ".btn.xs");
  await click("Cancel");
  for (const style of styles(".legion-menu-trigger, .topbar-refresh-btn")) {
    expect(style.width).toBe("26px");
  }
  for (const style of styles(".topbar-tabs button, .theme-switcher button, .legion-kind-filter button")) {
    expect(style.height).toBe("100%");
    expect(parseFloat(style.minHeight) || 0).toBeLessThanOrEqual(20);
  }
  for (const style of styles(".topbar-tabs button")) {
    expect(style.paddingLeft).toBe(width <= 560 ? "7px" : "9px");
    expect(parseFloat(style.paddingTop)).toBe(0);
  }
});
