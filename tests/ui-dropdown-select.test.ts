// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../ui/src/App";
import { createDashboardClient, type DashboardClient } from "../ui/src/client";
import { DropdownSelect } from "../ui/src/components/DropdownSelect";

vi.mock("../ui/src/client", () => ({ createDashboardClient: vi.fn() }));

let root: Root;
let container: HTMLDivElement;
const options = [
  { value: "a", label: "Alpha" },
  { value: "retired", label: "retired (unavailable)", disabled: true },
  { value: "b", label: "Beta" },
  { value: "c", label: "Charlie" },
];
const trigger = (label = "Profile") =>
  container.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${label}"]`)!;
const list = () => document.querySelector<HTMLElement>('[role="listbox"]')!;
const active = () => document.getElementById(trigger().getAttribute("aria-activedescendant")!)!;
const click = (el: HTMLElement) => act(async () => el.click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(props: Partial<ComponentProps<typeof DropdownSelect>> = {}) {
  const onChange = vi.fn();
  await act(async () => root.render(createElement(DropdownSelect, {
    value: "a", options, onChange, ariaLabel: "Profile", ...props,
  })));
  return onChange;
}

async function press(key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => { trigger().dispatchEvent(event); });
  return event;
}

it.each([
  { align: "left", x: 70, y: 30, left: 70, top: 62 },
  { align: "right", x: 120, y: 30, left: 40, top: 62 },
  { align: "left", x: 280, y: 355, left: 212, top: 191 },
  { align: "right", x: 6, y: 30, left: 8, top: 62 },
] as const)("portals the listbox, aligning $align at ($x, $y) inside the viewport", async ({ align, x, y, left, top }) => {
  vi.stubGlobal("innerWidth", 400);
  vi.stubGlobal("innerHeight", 400);
  container.style.overflow = "hidden";
  await mount({ align, id: "profile", className: "xs full", title: "Executor profile" });
  const style = container.appendChild(document.createElement("style"));
  style.textContent = readFileSync("ui/src/styles.css", "utf8");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this === trigger() ? new DOMRect(x, y, 100, 28) : new DOMRect(0, 0, 180, 160);
  });
  const button = trigger();
  expect(button.id).toBe("profile");
  expect(button.type).toBe("button");
  expect(button.title).toBe("Executor profile");
  expect(button.matches(".xs.full")).toBe(true);
  expect(button.getAttribute("aria-haspopup")).toBe("listbox");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  await click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(button.getAttribute("aria-controls")).toBe(list().id);
  expect(list().parentElement).toBe(document.body);
  expect(getComputedStyle(list()).position).toBe("fixed");
  expect(list().style.minWidth).toBe("100px");
  expect(list().style.left).toBe(`${left}px`);
  expect(list().style.top).toBe(`${top}px`);
  expect(list().querySelectorAll('[role="option"]')).toHaveLength(4);
  expect(active().getAttribute("aria-selected")).toBe("true");
  expect(active().querySelector("svg")).toBeTruthy();
  await click(button);
  expect(list()).toBeNull();
});

it("keeps focus on the combobox and navigates enabled options without committing until Enter or Space", async () => {
  const onChange = await mount();
  trigger().focus();
  await press("Enter");
  expect(active().textContent).toBe("Alpha");
  await press("ArrowDown");
  expect(active().textContent).toBe("Beta");
  expect(active().getAttribute("aria-selected")).toBe("false");
  await press("ArrowUp");
  expect(active().textContent).toBe("Alpha");
  await press("End");
  expect(active().textContent).toBe("Charlie");
  await press("Home");
  expect(active().textContent).toBe("Alpha");
  expect(document.activeElement).toBe(trigger());
  expect(onChange).not.toHaveBeenCalled();
  await press("ArrowDown");
  await press("Enter");
  expect(onChange).toHaveBeenCalledExactlyOnceWith("b");
  expect(list()).toBeNull();
  expect(trigger().hasAttribute("aria-activedescendant")).toBe(false);
  expect(document.activeElement).toBe(trigger());
  await press(" ");
  await press("End");
  await press(" ");
  expect(onChange).toHaveBeenLastCalledWith("c");
  expect(list()).toBeNull();
});

it("fits long menus in the larger available space and keeps keyboard focus in view", async () => {
  vi.stubGlobal("innerWidth", 240);
  vi.stubGlobal("innerHeight", 260);
  const choices = Array.from({ length: 40 }, (_, index) => ({ value: String(index), label: `Profile ${index}` }));
  await mount({ value: "0", options: choices });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this === trigger() ? new DOMRect(0, 150, 260, 28) : new DOMRect(0, 0, 224, 264);
  });
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  await click(trigger());
  expect(list().style.minWidth).toBe("224px");
  expect(list().style.maxWidth).toBe("224px");
  expect(list().style.maxHeight).toBe("138px");
  expect(list().style.top).toBe("8px");
  await press("End");
  expect(active().dataset.value).toBe("39");
  expect(scroll.mock.contexts.at(-1)).toBe(active());
  expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
});

it("cancels keyboard navigation on Escape and allows Tab to leave the control", async () => {
  const onChange = await mount();
  await press("ArrowDown");
  expect(active().dataset.value).toBe("b");
  const escape = await press("Escape");
  expect(escape.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(trigger());
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(list()).toBeNull();
  await press("c");
  expect(active().dataset.value).toBe("c");
  expect((await press("Tab")).defaultPrevented).toBe(false);
  expect(list()).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("shows a disabled selection by label and only commits an enabled replacement", async () => {
  const onChange = await mount({ value: "retired", placeholder: "Choose" });
  expect(trigger().textContent).toBe("retired (unavailable)");
  expect(trigger().dataset.value).toBe("retired");
  await click(trigger());
  const selected = list().querySelector<HTMLElement>('[aria-selected="true"]')!;
  expect(selected.textContent).toBe("retired (unavailable)");
  expect(selected.getAttribute("aria-disabled")).toBe("true");
  expect(active().dataset.value).toBe("a");
  await click(selected);
  expect(onChange).not.toHaveBeenCalled();
  await click(active());
  expect(onChange).toHaveBeenCalledExactlyOnceWith("a");
  expect(list()).toBeNull();
  expect(document.activeElement).toBe(trigger());
});

it("handles unknown values, disabled triggers and a live change to an empty list", async () => {
  await mount({ value: "unknown", placeholder: "Choose" });
  expect(trigger().textContent).toBe("Choose");
  await click(trigger());
  expect(list()).toBeTruthy();
  await mount({ options: [] });
  expect(list()).toBeNull();
  expect(trigger().disabled).toBe(true);
  await mount({ disabled: true });
  expect(trigger().disabled).toBe(true);
  await click(trigger());
  expect(list()).toBeNull();
  await mount();
  expect(list()).toBeNull();
});

it("does not activate a disabled option while a live executor list is loading", async () => {
  const onChange = await mount({ value: "retired", options: [options[1]!] });
  await click(trigger());
  await press("ArrowUp");
  await press("Enter");
  expect(trigger().hasAttribute("aria-activedescendant")).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
  await mount({ value: "retired", onChange });
  expect(active().dataset.value).toBe("a");
  await press("Enter");
  expect(onChange).toHaveBeenCalledExactlyOnceWith("a");
});

it("dismisses on outside pointerdown or click, blur, ancestor scroll and resize, but permits list scrolling", async () => {
  const onChange = await mount();
  const outside = container.appendChild(document.createElement("button"));
  await click(trigger());
  await act(async () => {
    list().dispatchEvent(new Event("scroll"));
    outside.dispatchEvent(new Event("scroll"));
  });
  expect(list()).toBeTruthy();
  for (const dismiss of [
    () => outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
    () => outside.click(),
    () => outside.focus(),
    () => container.dispatchEvent(new Event("scroll")),
    () => window.dispatchEvent(new Event("scroll")),
    () => window.dispatchEvent(new Event("resize")),
  ]) {
    await act(async () => { dismiss(); });
    expect(list(), String(dismiss)).toBeNull();
    await click(trigger());
  }
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  expect(list()).toBeNull();
});

async function mountDashboard() {
  vi.useFakeTimers();
  vi.stubGlobal("innerWidth", 1024);
  const counts = { total: 1, working: 0, waiting: 1, messages: 0 };
  const channels = [{ name: "main" }, { name: "ops" }, { name: "old", archived: true }];
  const members = [{
    name: "dev", role: "worker", status: "waiting", executor: "codex", taskIds: ["job"], lastTaskId: "job",
  }];
  const client = {
    capabilities: { canMutateLegions: true },
    getDisplayMode: () => "inline", onDisplayModeChange: vi.fn(), onCapabilitiesChange: vi.fn(),
    onBootstrap: vi.fn(), dispose: vi.fn(),
    listLegions: async () => ({
      can_mutate_legions: true, legions: [{ legion_id: "team", title: "Team", status: "active", counts }],
    }),
    getLegionOverview: async () => ({
      legion: { legionId: "team", title: "Team", status: "active", channels }, counts, members,
      recentScreenshots: [], latestMessages: [], stalls: [],
    }),
    getLegionBoard: async () => ({ channels, messages: [] }),
    getExecutors: async () => ({
      server: {}, strategy: {}, default_executor: "codex",
      executors: [{ name: "codex", adapter: "codex", enabled: true }],
    }),
    getStats: vi.fn(async () => ({
      summary: { total_tasks: 0, by_status: {}, by_kind: {}, duration_ms: {}, tokens: {}, reviews: {}, worktrees: {} },
      by_executor: [],
    })),
    listTasks: vi.fn(async () => ({
      tasks: [], status_counts: { all: 0, running: 0 },
      facets: { executors: ["codex"], cwds: ["one", "two"].map((name) => ({ name, path: `/${name}`, count: 1 })) },
    })),
    getTaskDetail: async () => ({
      task: { task_id: "job", status: "completed", title: "Off-list job", cwd: "/one", executor: "codex" },
      lineage: { parent: null, children: [] },
    }),
    getTaskLog: async () => ({ events: [], raw_lines: [] }),
  };
  vi.mocked(createDashboardClient).mockResolvedValue(client as unknown as DashboardClient);
  await act(async () => root.render(createElement(App)));
  await act(async () => { vi.advanceTimersByTime(1); });
  return client;
}

async function button(label: string) {
  const match = [...container.querySelectorAll("button")].find((item) =>
    (item.role === "tab" ? item.querySelector("span") : item)?.textContent?.trim() === label
  );
  expect(match, label).toBeDefined();
  await click(match!);
}

async function choose(label: string, value: string) {
  await click(trigger(label));
  await click(list().querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`)!);
  expect(trigger(label).dataset.value).toBe(value);
}

function expectControls(...names: string[]) {
  expect(document.querySelector("select")).toBeNull();
  const controls = container.querySelectorAll('[role="combobox"]');
  expect([...controls].map((el) => el.getAttribute("aria-label"))).toEqual(names);
}

it.each(["dark", "light"])("keeps keyboard focus rings inside controls in the %s theme", async (theme) => {
  await mountDashboard();
  await button("Board");
  const style = container.appendChild(document.createElement("style"));
  style.textContent = readFileSync("ui/src/styles.css", "utf8");
  const html = document.documentElement;
  const original = html.dataset.theme;
  html.dataset.theme = theme;
  try {
    const checkFocus = (el: HTMLElement) => {
      el.focus();
      expect(getComputedStyle(el).boxShadow).toMatch(/^inset 0 0 0 1\.5px /);
    };
    checkFocus(trigger("Target channel"));
    checkFocus(container.querySelector<HTMLElement>(".board-toolbar .search-input")!);
    checkFocus(container.querySelector<HTMLElement>(".composer-textarea")!);
    await button("Members");
    await button("Add Worker");
    checkFocus(container.querySelector<HTMLElement>(".add-worker-form .input")!);
  } finally {
    if (original === undefined) delete html.dataset.theme;
    else html.dataset.theme = original;
  }
});

it("mounts all 15 Dashboard controls without a native select and preserves view-specific choices", async () => {
  const client = await mountDashboard();
  await button("Board");
  await button("Filters");
  expectControls("Filter by author", "Filter by tag", "Target channel");
  await choose("Filter by author", "dev");
  await choose("Filter by tag", "checkpoint");
  await click(trigger("Target channel"));
  expect(list().querySelector('[data-value="old"]')).toBeNull();
  await click(list().querySelector<HTMLElement>('[data-value="ops"]')!);
  expect(container.querySelector(".board-composer-semantics")?.textContent).toContain("Posts to #ops");

  await button("Members");
  await button("Add Worker");
  await button("Model");
  expectControls("Role", "Executor Profile", "Effort", "Workspace", "Fork Context From", "Shard Mode",
    "Switch executor", "Switch effort");
  await choose("Shard Mode", "clones");
  expect(container.querySelector('.add-worker-form input[type="number"]')).toBeTruthy();
  await choose("Workspace", "branch");
  await choose("Fork Context From", "dev");
  await choose("Effort", "high");
  await choose("Role", "monitor");
  expect(trigger("Executor Profile").textContent).toBe("codex (codex)");
  await click(trigger("Switch executor"));
  for (const target of [trigger("Switch executor"), list().firstElementChild!]) {
    await act(async () => {
      target.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".legion-ref-tray")).toBeNull();
  }

  await button("Flow");
  expectControls("Replay speed");
  await choose("Replay speed", "0.5");
  expect(trigger("Replay speed").textContent).toBe("0.5×");
  await button("Tasks");
  expectControls("Filter by executor", "Filter by repository path");
  await button("Stats");
  expectControls("Filter stats by repository");
  await choose("Filter stats by repository", "/two");
  expect(client.getStats).toHaveBeenLastCalledWith({ since: "7d", cwd: "/two" });
});

it.each([
  ["Filter by executor", "codex"],
  ["Filter by repository path", "/two"],
])("releases an off-list Legion jump when changing %s", async (label, value) => {
  await mountDashboard();
  await button("Members");
  await button("Log");
  expect(container.textContent).toContain("← Back to Legion");
  await choose(label, value);
  expect(container.textContent).not.toContain("← Back to Legion");
  expect(container.querySelector(".detail-title")).toBeNull();
});
