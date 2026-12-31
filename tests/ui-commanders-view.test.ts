// @vitest-environment happy-dom
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Window as HappyWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveLegion, saveMembers, savePlan } from "../src/legion/store.js";
import { inspectServerRuntime } from "../src/runtime.js";
import { saveTask } from "../src/store.js";
import { MarshaiDashboardService } from "../src/ui/service.js";
import { App } from "../ui/src/App";
import { createDashboardClient, type DashboardClient } from "../ui/src/client";
import { mockMcpHost } from "./ui-mcp-host";

declare const window: HappyWindow;
const originalWidth = window.innerWidth;
const current = { id: "session-a", label: "Desk", host: "codex", clientName: "client", pid: 123 };
const other = { id: "session-b", label: "Desk" };
let root: Root;
let container: HTMLDivElement;
let home: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  home = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-commander-ui-"));
  container = document.body.appendChild(document.createElement("div"));
  container.appendChild(document.createElement("style")).textContent = fs.readFileSync("ui/src/styles.css", "utf8");
  root = createRoot(container.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  fs.rmSync(home, { recursive: true, force: true });
  window.happyDOM.setViewport({ width: originalWidth });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(connected = true) {
  const service = new MarshaiDashboardService({
    mode: connected ? "mcp" : "http", marshaiHome: home, runtimeInfoFn: inspectServerRuntime,
    getCommander: connected ? () => current : undefined,
  });
  const now = new Date().toISOString();
  const base = { cwd: "/repo", createdAt: now, updatedAt: now };
  const legion = { ...base, status: "active", maxAutoWakeHops: 1 } as const;
  saveLegion({ ...legion, channels: [], legionId: "north", title: "North", commander: current }, home);
  saveLegion({ ...legion, channels: [], legionId: "game", title: "Match", kind: "wargame", commander: current }, home);
  saveLegion({ ...legion, channels: [], legionId: "south", title: "South", commander: other }, home);
  saveLegion({ ...legion, channels: [], legionId: "old", title: "Archive" }, home);
  const worker = { ...base, role: "worker", workspaceMode: "inherit" } as const;
  saveMembers("north", [
    { ...worker, taskIds: [], name: "help", status: "waiting_for_human" },
    { ...worker, taskIds: [], name: "quiet", status: "working", updatedAt: "2020-01-01T00:00:00Z" },
  ], home);
  const task = { ...base, kind: "run", executor: "codex", adapter: "codex", status: "completed",
    logPath: "output.log", outputPath: "last-message.txt" } as const;
  saveTask({ ...task, taskId: "child", commander: current, legionId: "north" }, home);
  saveTask({ ...task, taskId: "solo", commander: current, status: "running", promptPreview: "Solo run" }, home);
  saveTask({ ...task, taskId: "historical" }, home);
  const client = {
    capabilities: { canMutateLegions: false }, getDisplayMode: () => "inline",
    onBootstrap: vi.fn(), onDisplayModeChange: vi.fn(), onCapabilitiesChange: vi.fn(), dispose: vi.fn(),
    listCommanders: vi.fn(async () => service.listCommanders()),
    listLegions: vi.fn(async () => service.listLegions()),
    listTasks: vi.fn(async () => service.listTasks()),
    getLegionOverview: vi.fn(async (id: string) => service.getLegionOverview(id)),
    getLegionBoard: vi.fn(async ({ legionId }: { legionId: string }) => service.getLegionBoard(legionId)),
    getTaskDetail: vi.fn(async (id: string) => service.getTaskDetail(id)),
    getTaskLog: vi.fn(async ({ taskId }: { taskId: string }) => service.getTaskLog({ taskId })),
  };
  return { client, service, task };
}

const find = (selector: string) => container.querySelector<HTMLElement>(selector)!;
const click = (element: HTMLElement) => act(async () => element.click());
const tab = () => click([...container.querySelectorAll<HTMLElement>(".topbar-tabs button")]
  .find(button => button.textContent === "Commanders")!);
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function mount(client: ReturnType<typeof fixture>["client"], width = 1024) {
  window.happyDOM.setViewport({ width });
  await act(async () => root.render(createElement(App, { client: client as unknown as DashboardClient })));
  await advance(1);
  expect(client.listCommanders).not.toHaveBeenCalled();
}

it.each([1024, 390, 320])("renders persisted sessions and live attention, then jumps to work at %ipx", async width => {
  const { client, task } = fixture();
  await mount(client, width);
  await tab();
  const cards = container.querySelectorAll<HTMLElement>(".commander-card");
  expect(cards).toHaveLength(3);
  expect(cards[0].matches(".is-current")).toBe(true);
  expect(cards[0].textContent).toContain("Current session");
  expect(cards[0].textContent).not.toContain("codex");
  expect(cards[0].textContent).toContain(current.id);
  expect(cards[0].textContent).toContain("PID 123");
  expect(cards[1].textContent).toContain(other.id);
  expect(cards[1].textContent).not.toContain("Current session");
  expect(cards[2].querySelector("h2")?.textContent).toBe("Legacy / Unassigned");
  expect(cards[2].querySelector(".chip")?.textContent).toBe("Legacy");
  expect(find(".commander-jump")).toBeNull();
  expect(getComputedStyle(find(".commander-lobby")).gridTemplateColumns).toBe("minmax(0, 1fr)");
  expect(getComputedStyle(find(".commander-bottom")).flexWrap).toBe("nowrap");
  expect(getComputedStyle(find(".commander-emblem")).height).toBe("40px");
  expect(find(".commander-emblem .pulse")).toBeTruthy();
  expect([...cards[0].querySelectorAll(".commander-metrics .chip")].map(el => el.getAttribute("title")))
    .toEqual(["Missions: 1", "Wargames: 1", "Tasks: 1"]);
  expect(getComputedStyle(find(".commander-metric-name")).display === "none").toBe(width < 780);
  expect([...cards[0].querySelectorAll(".commander-status .chip")].map(el => el.textContent))
    .toEqual(["3 active", "1 waiting for human", "1 stall"]);
  await click(cards[0]);
  expect(find(".commander-card")).toBeNull();
  expect(find(".commander-hero").textContent).toContain("PID 123");
  expect(find(".commander-hero .chip.ok").textContent).toBe("3 active");
  expect(find(".commander-hero .warn").textContent).toBe("1 waiting for human");
  expect(find(".commander-hero .err").textContent).toBe("1 stall");
  expect(getComputedStyle(find(".commander-detail")).gridTemplateColumns).toBe("minmax(0, 1fr)");
  expect([...container.querySelectorAll(".commander-lane")].map(el => el.getAttribute("aria-label")))
    .toEqual(["Missions", "Wargames", "Standalone Tasks"]);
  expect([...container.querySelectorAll(".commander-lane h3 .chip-count")].map(el => el.textContent))
    .toEqual(["1", "1", "1"]);
  expect(container.querySelectorAll(".commander-pager button:disabled")).toHaveLength(6);
  expect(find(".commander-detail").textContent).not.toContain("child");
  expect(find('[title="north"]').textContent).toMatch(/North\d+%/);
  expect(find('[title="north"] .warn').textContent).toBe("1 waiting for human");
  expect(find('[title="game"]').textContent).toContain("candidates");
  expect(find('[title="solo"] .commander-jump-title').textContent).toBe("Solo run");
  expect(find('[title="solo"] .commander-summary').textContent).toMatch(/codex.+Running/);
  saveMembers("north", [], home);
  saveTask({ ...task, taskId: "solo", commander: current }, home);
  await advance(4000);
  expect(find(".commander-hero .warn")).toBeNull();
  expect(find(".commander-hero .err")).toBeNull();
  expect(find(".commander-hero .chip.ok").textContent).toBe("2 active");
  expect(find('[title="solo"] .commander-summary .chip').textContent).toBe("Done");
  await click(find('[title="game"]'));
  expect(find(".legion-title").textContent).toBe("Match");
  expect(find(".legion-compact-row .capsule-label").textContent).toBe("Desk");
  const capsule = getComputedStyle(find(".commander-return-capsule"));
  expect(capsule.position).toBe("absolute");
  expect(capsule.right).toBe("0px");
  expect(capsule.width).toBe("max-content");
  expect(getComputedStyle(find(".capsule-label")).maxWidth).toBe("170px");
  expect(getComputedStyle(find(".capsule-label-wrap")).gridTemplateColumns).toBe("0fr");
  await click(find(".commander-return-capsule"));
  expect(find(".commander-hero").textContent).toContain(current.id);
  await click(find('[title="solo"]'));
  expect(client.getTaskDetail).toHaveBeenCalledWith("solo");
  expect(find(".detail-title").textContent).toBe("solo");
  expect(find(".detail-header .commander-return-capsule")).toBeTruthy();
  expect(find(".detail-nav-right")).toBeNull();
  await advance(4000);
  expect(client.listCommanders).toHaveBeenCalledTimes(3);
  await click(find(".commander-return-capsule"));
  expect(find(".commander-hero").textContent).toContain(current.id);
  await click(find(".commander-back-row button"));
  await click(find(".commander-card:last-child"));
  expect(find(".commander-detail").textContent).toContain("historical");
  expect(find(".commander-detail").textContent).toContain("Archive");
  expect(find(".commander-detail").textContent).toContain("No wargames");
});

it.each([
  ["antigravity-client", "Antigravity", "887d99da"],
  ["Antigravity", "antigravity-client", "Review"],
  ["Codex Desktop", "codex", "Release"],
])("deduplicates %s when the host badge is visible and preserves idle alerts", async (prefix, host, name) => {
  const { client, service } = fixture();
  const rollup = service.listCommanders();
  const group = rollup.commanders.find(item => item.id === other.id)!;
  Object.assign(group, { host, label: `${prefix} · ${name}`, active_missions: 0, stalls_count: 2 });
  client.listCommanders.mockResolvedValue(rollup);
  await mount(client);
  await tab();
  const card = find(".commander-card:nth-child(2)");
  expect(card.querySelector("h2")?.textContent).toBe(name);
  expect(card.querySelector(".commander-name .chip")?.textContent).toBe(host);
  expect(card.querySelector(".commander-emblem .pulse")).toBeNull();
  expect(card.querySelector(".commander-status")?.textContent).toBe("Idle2 stalls");
  await click(card);
  expect(find(".commander-hero h2").textContent).toBe(name);
  expect(find(".commander-back-row").textContent).toContain("Historical");
  expect(find(".commander-jump").textContent).toContain("South");
});

it("measures both scroll boundaries and keeps metric arrows from opening the session", async () => {
  const { client } = fixture();
  await mount(client);
  await tab();
  const simulateScroll = async (track: HTMLElement, left: number, width = 600) => {
    Object.defineProperties(track, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: width },
      scrollLeft: { configurable: true, value: left },
    });
    await act(async () => track.dispatchEvent(new Event("scroll")));
  };
  const counts = find(".commander-metrics .commander-track");
  const scroll = vi.spyOn(counts, "scrollBy").mockImplementation(() => {});
  expect(find(".commander-metrics button")).toBeNull();
  await simulateScroll(counts, 0);
  expect(find('[aria-label="Previous counts"]')).toBeNull();
  await click(find('[aria-label="Next counts"]'));
  expect(scroll).toHaveBeenCalledWith({ left: 172 });
  expect(find(".commander-detail")).toBeNull();
  await simulateScroll(counts, 400);
  expect(find('[aria-label="Next counts"]')).toBeNull();
  await click(find('[aria-label="Previous counts"]'));
  expect(scroll).toHaveBeenCalledWith({ left: -172 });
  await click(find(".commander-card h2 button"));
  const track = find(".commander-lane .commander-track");
  const page = vi.spyOn(track, "scrollBy").mockImplementation(() => {});
  const previous = find('[aria-label="Previous Missions"]') as HTMLButtonElement;
  const next = find('[aria-label="Next Missions"]') as HTMLButtonElement;
  expect(getComputedStyle(track).overflowX).toBe("auto");
  await simulateScroll(track, 0);
  expect([previous.disabled, next.disabled]).toEqual([true, false]);
  await click(next);
  expect(page).toHaveBeenCalledWith({ left: 172 });
  await simulateScroll(track, 100);
  expect(track.parentElement?.matches(".has-left.has-right")).toBe(true);
  expect([previous.disabled, next.disabled]).toEqual([false, false]);
  await simulateScroll(track, 400);
  expect([previous.disabled, next.disabled]).toEqual([false, true]);
  await simulateScroll(track, 0, 200);
  expect([previous.disabled, next.disabled]).toEqual([true, true]);
  expect(track.parentElement?.matches(".has-left, .has-right")).toBe(false);
});

it.each(["Back", "Escape"])("clears the Commander return path after narrow %s and widening", async exit => {
  const { client } = fixture();
  await mount(client, 390);
  await tab();
  await click(find(".commander-card.is-current"));
  await click(find('[title="solo"]'));
  expect(find(".detail-header .commander-return-capsule")).toBeTruthy();
  expect(find(".detail-nav-right")).toBeNull();
  if (exit === "Back") {
    await click(find('[title="Back to list (Esc)"]'));
  } else {
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  }
  expect(find(".task-card-list")).toBeTruthy();
  expect(find(".detail-header")).toBeNull();
  await act(async () => window.happyDOM.setViewport({ width: 780 }));
  expect(find(".detail-title").textContent).toBe("Solo run");
  expect(find(".commander-return-capsule")).toBeNull();
  expect(container.querySelectorAll(".detail-nav-right button")).toHaveLength(2);
});

it("opens the hero at the top and restores the lobby offset even after a Task round trip", async () => {
  const { client } = fixture();
  await mount(client, 390);
  await tab();
  const scroll = () => find(".commanders-scroll");
  for (const [offset, visitTask] of [[125, false], [240, true]] as const) {
    scroll().scrollTop = offset;
    await click(find(".commander-card.is-current"));
    expect(find(".commander-hero")).toBeTruthy();
    expect(scroll().scrollTop).toBe(0);
    scroll().scrollTop = 42;
    await advance(4000);
    expect(scroll().scrollTop).toBe(42);
    if (visitTask) {
      await click(find('[title="solo"]'));
      await click(find(".commander-return-capsule"));
      expect(scroll().scrollTop).toBe(0);
    }
    await click(find(".commander-back-row button"));
    expect(find(".commander-lobby")).toBeTruthy();
    expect(scroll().scrollTop).toBe(offset);
  }
});

it("clears the return path on sidebar, task list and top-level navigation", async () => {
  const { client } = fixture();
  await mount(client);
  await tab();
  await click(find(".commander-card:nth-child(2)"));
  await click(find('[title="south"]'));
  expect(find(".legion-title").textContent).toBe("South");
  await click(find(".commander-return-capsule"));
  expect(find(".commander-hero").textContent).toContain(other.id);
  await click(find('[title="south"]'));
  await click(find(".legion-card:not(.selected)"));
  expect(find(".commander-return-capsule")).toBeNull();
  await click([...container.querySelectorAll<HTMLElement>(".legion-card")].find(card => card.textContent?.includes("South"))!);
  expect(find(".commander-return-capsule")).toBeNull();
  for (const selector of [".task-card:not(.selected)", ".topbar-tabs .active"]) {
    await tab();
    await click(find(".commander-card.is-current"));
    await click(find('[title="solo"]'));
    expect(find(".commander-return-capsule")).toBeTruthy();
    await click(find(selector));
    expect(find(".commander-return-capsule")).toBeNull();
    expect(container.querySelectorAll(".detail-nav-right button")).toHaveLength(2);
  }
});

it("filters and groups real Legion attribution by session even with duplicate labels", async () => {
  const { client } = fixture();
  await mount(client);
  await click(find('[aria-label="Filter & Sort"]'));
  await click(find(".legion-group-toggle input"));
  const groups = () => [...container.querySelectorAll(".task-group-header")].map(el => el.textContent).sort();
  expect(groups()).toEqual(["Desk · session-a", "Desk · session-b", "Legacy / Unassigned"]);
  const choose = async (label: string) => {
    await click(find('[aria-label="Commander"]'));
    await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent === label)!);
  };
  await choose("Current session");
  expect(groups()).toEqual(["Desk · session-a"]);
  expect([...container.querySelectorAll(".legion-card .task-card-title")].map(el => el.textContent).sort())
    .toEqual(["Match", "North"]);
  await choose("Desk · session-b");
  expect(groups()).toEqual(["Desk · session-b"]);
  await choose("Legacy / Unassigned");
  expect(groups()).toEqual(["Legacy / Unassigned"]);
});

it("preserves direct jumps outside bounded lists and never guesses a local session", async () => {
  const { client, service, task } = fixture(false);
  for (let i = 0; i < 6; i++) saveTask({ ...task, taskId: `extra-${i}` }, home);
  client.listLegions.mockResolvedValue({ ...service.listLegions(), legions: [] });
  client.listTasks.mockResolvedValue({ ...service.listTasks(), tasks: [] });
  await mount(client, 320);
  await tab();
  expect(find(".is-current")).toBeNull();
  await click([...container.querySelectorAll<HTMLElement>(".commander-card")].find(card => card.textContent?.includes(current.id))!);
  await click(find('[title="north"]'));
  expect(find(".legion-title").textContent).toBe("North");
  await tab();
  const legacy = service.listCommanders().commanders.find(c => c.id === null)!;
  const last = legacy.standalone_task_ids.at(-1)!;
  await click(find(".commander-card:last-child"));
  expect(container.querySelectorAll('[aria-label="Standalone Tasks"] .commander-jump')).toHaveLength(7);
  expect(find(`[title="${last}"]`).textContent).toBe(last);
  await click(find(`[title="${last}"]`));
  expect(find(".detail-title").textContent).toBe(last);
  await click(find(".commander-return-capsule"));
  expect(find(".commander-hero h2").textContent).toBe("Legacy / Unassigned");
});

it("skips listTasks polling in the Commanders lobby and fetches unfiltered tasks only in Commander detail", async () => {
  const { client, service } = fixture();
  client.listTasks.mockImplementation(async (params?: Parameters<typeof service.listTasks>[0]) =>
    service.listTasks(params)
  );
  await mount(client);
  client.listTasks.mockClear();
  await tab();
  expect(client.listTasks).not.toHaveBeenCalled();
  await advance(4000);
  expect(client.listTasks).not.toHaveBeenCalled();
  const callsBeforeDetail = client.listCommanders.mock.calls.length;
  await click(find(".commander-card.is-current"));
  expect(client.listCommanders).toHaveBeenCalledTimes(callsBeforeDetail);
  expect(client.listTasks).toHaveBeenCalledExactlyOnceWith({ status: "all", limit: 200 });
  expect(find('[title="solo"] .commander-jump-title').textContent).toBe("Solo run");
});

it("keeps standalone task metadata intact in Commanders even when Tasks tab filters exclude it", async () => {
  const { client, service } = fixture();
  client.listTasks.mockImplementation(async (params?: Parameters<typeof service.listTasks>[0]) =>
    service.listTasks(params)
  );
  await mount(client);
  await click([...container.querySelectorAll<HTMLElement>(".topbar-tabs button")]
    .find(button => button.textContent === "Tasks")!);
  const search = find(".search-input") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "no-match-xyz");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await advance(200);
  expect(find(".task-card-list")).toBeNull();
  await tab();
  await click(find(".commander-card.is-current"));
  expect(find('[title="solo"] .commander-jump-title').textContent).toBe("Solo run");
  expect(find('[title="solo"] .commander-summary').textContent).toMatch(/codex.+Running/);
  await click([...container.querySelectorAll<HTMLElement>(".topbar-tabs button")]
    .find(button => button.textContent === "Tasks")!);
  expect((find(".search-input") as HTMLInputElement).value).toBe("no-match-xyz");
});

it("keeps the last snapshot on failure and retries with the global refresh", async () => {
  const { client } = fixture();
  await mount(client);
  await tab();
  client.listCommanders.mockRejectedValueOnce(new Error("offline"));
  await advance(4000);
  expect(find('[role="alert"]').textContent).toContain("offline");
  expect(find(".commander-card.is-current")).toBeTruthy();
  await click(find('[aria-label="Refresh current view"]'));
  expect(find('[role="alert"]')).toBeNull();
});

it.each(["mcp", "http"])("requests the Commander rollup over %s", async mode => {
  const data = { commanders: [], server_mode: mode };
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => data });
  vi.stubGlobal("fetch", fetch);
  const host = mode === "mcp" ? mockMcpHost() : null;
  host?.request.mockReturnValue({ structuredContent: data });
  const client = await createDashboardClient();
  try {
    expect(await client.listCommanders()).toEqual(data);
    if (host) expect(host.request).toHaveBeenCalledWith("tools/call", { name: "marshai_app_commanders", arguments: {} });
    else expect(fetch).toHaveBeenCalledWith("/api/commanders", { cache: "no-store" });
  } finally {
    client.dispose();
  }
});

it("renders terminal outcome badges and truthful progress_pct in Commanders detail cards while keeping Finished Legions idle", async () => {
  const { client } = fixture();
  const now = new Date().toISOString();
  const base = { cwd: "/repo", createdAt: now, updatedAt: now, maxAutoWakeHops: 1, channels: [] };
  saveLegion({ ...base, legionId: "done-m", title: "Done Mission", status: "finished", outcome: "completed", commander: other }, home);
  saveLegion({ ...base, legionId: "part-m", title: "Partial Mission", status: "finished", outcome: "partial", commander: other }, home);
  saveLegion({ ...base, legionId: "canc-m", title: "Cancelled Mission", status: "finished", outcome: "cancelled", commander: other }, home);
  saveLegion({ ...base, legionId: "leg-m", title: "Legacy Mission", status: "finished", commander: other }, home);
  savePlan("done-m", { goal: "G", updatedAt: now, steps: [{ title: "A", status: "done" }] }, home);
  savePlan("part-m", { goal: "G", updatedAt: now, steps: [{ title: "A", status: "done" }, { title: "B", status: "pending" }] }, home);
  savePlan("canc-m", { goal: "G", updatedAt: now, steps: Array.from({ length: 6 }, (_, i) => ({ title: `S${i + 1}`, status: "pending" })) }, home);
  savePlan("leg-m", { goal: "G", updatedAt: now, steps: [{ title: "A", status: "in_progress" }] }, home);
  // Mark South finished too so session-b is Idle in lobby
  saveLegion({ ...base, legionId: "south", title: "South", status: "finished", outcome: "cancelled", commander: other }, home);

  await mount(client);
  await tab();
  const otherCard = [...container.querySelectorAll<HTMLElement>(".commander-card")].find(c => c.textContent?.includes(other.id))!;
  expect(otherCard.querySelector(".commander-status")?.textContent).toBe("Idle");
  await click(otherCard);

  const doneCard = find('[title="done-m"]');
  expect(doneCard.textContent).toContain("100%");
  expect(doneCard.querySelector(".chip.ok")?.textContent).toBe("Completed");

  const partCard = find('[title="part-m"]');
  expect(partCard.textContent).toContain("50%");
  expect(partCard.querySelector(".chip.warn")?.textContent).toBe("Partial");

  const cancCard = find('[title="canc-m"]');
  expect(cancCard.textContent).toContain("0%");
  expect(cancCard.textContent).not.toContain("100%");
  expect(cancCard.querySelector(".chip.subtle")?.textContent).toBe("Cancelled");

  const legCard = find('[title="leg-m"]');
  expect(legCard.textContent).toContain("0%");
  expect(legCard.querySelector(".chip.subtle")?.textContent).toBe("Finished");
});

it("reads persisted groups through the native Antigravity Sidecar route table", async () => {
  const { service } = fixture(false);
  const { buildRouteHandlers } = createRequire(import.meta.url)("../plugins/antigravity/sidecars/dashboard/main.mjs");
  const routes = buildRouteHandlers(service);
  vi.stubGlobal("sidecar", {
    fetch: async (url: string, init?: RequestInit) => {
      const route = routes.find((entry: { path: string; method: string }) =>
        entry.path === url && entry.method === (init?.method ?? "GET"));
      return route ? Response.json(await route.handler()) : new Response(null, { status: 404 });
    },
  });
  const client = await createDashboardClient();
  try {
    expect((await client.listCommanders()).commanders).toEqual(service.listCommanders().commanders);
  } finally {
    client.dispose();
  }
});
