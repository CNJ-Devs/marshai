// @vitest-environment happy-dom
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Window as HappyWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveLegion, saveMembers } from "../src/legion/store.js";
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

it.each([1024, 320])("renders persisted sessions and live attention, then jumps to work at %ipx", async width => {
  const { client, task } = fixture();
  await mount(client, width);
  await tab();
  const cards = container.querySelectorAll(".commander-card");
  expect(cards).toHaveLength(3);
  expect(cards[0].matches(".is-current")).toBe(true);
  expect(cards[0].textContent).toContain("Current session");
  expect(cards[0].textContent).toContain(current.id);
  expect(cards[1].textContent).toContain(other.id);
  expect(cards[1].textContent).not.toContain("Current session");
  expect(cards[1].textContent).toContain("South");
  expect(cards[2].querySelector("h2")?.textContent).toBe("Legacy / Unassigned");
  expect(cards[2].textContent).toContain("historical");
  expect(cards[2].textContent).toContain("Archive");
  expect(getComputedStyle(find(".commander-columns")).gridTemplateColumns)
    .toBe(width < 780 ? "minmax(0, 1fr)" : "repeat(3, minmax(0, 1fr))");
  expect([...cards[0].querySelectorAll("h3")].map(el => el.textContent))
    .toEqual(["Missions (1) 1 active", "Wargames (1) 1 active", "Standalone Tasks (1) 1 active"]);
  expect(cards[0].textContent).toContain("1 waiting for human");
  expect(cards[0].textContent).toContain("1 stall");
  expect(cards[0].textContent).not.toContain("child");
  expect(find('[title="north"]').textContent).toMatch(/North\d+%/);
  expect(find('[title="solo"]').textContent).toBe("Solo run");
  saveMembers("north", [], home);
  saveTask({ ...task, taskId: "solo", commander: current }, home);
  await advance(4000);
  expect(cards[0].textContent).toContain("0 waiting for human");
  expect(cards[0].textContent).toContain("0 stalls");
  expect(cards[0].querySelector('[aria-label="Standalone Tasks"] h3')?.textContent).toContain("0 active");
  await click(find('[title="game"]'));
  expect(find(".legion-title").textContent).toBe("Match");
  await tab();
  await click(find('[title="solo"]'));
  expect(client.getTaskDetail).toHaveBeenCalledWith("solo");
  expect(find(".detail-title").textContent).toBe("solo");
  await advance(4000);
  expect(client.listCommanders).toHaveBeenCalledTimes(3);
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
  await click(find('[title="north"]'));
  expect(find(".legion-title").textContent).toBe("North");
  await tab();
  const legacy = service.listCommanders().commanders.find(c => c.id === null)!;
  const last = legacy.standalone_task_ids.at(-1)!;
  expect(find(`[title="${last}"]`)).toBeNull();
  await click(find(".commander-work .btn"));
  await click(find(`[title="${last}"]`));
  expect(find(".detail-title").textContent).toBe(last);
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
