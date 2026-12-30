// @vitest-environment happy-dom
import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../ui/src/App";
import type { DashboardClient } from "../ui/src/client";
import { LegionView } from "../ui/src/components/LegionView";

function dashboard(working = 0, running = 0) {
  const counts = { total: 1, working, waiting: 0, stopped: 0, killed: 0, messages: 0, doneCount: 0 };
  const client = {
    capabilities: { canMutateLegions: false },
    getDisplayMode: () => "inline",
    onDisplayModeChange: vi.fn(),
    onCapabilitiesChange: vi.fn(),
    onBootstrap: vi.fn(),
    dispose: vi.fn(),
    listTasks: vi.fn(async () => ({
      tasks: [],
      status_counts: { running },
      facets: { executors: [], cwds: [] },
    })),
    listLegions: vi.fn(async () => ({
      can_mutate_legions: false,
      legions: [{ legion_id: "alpha", title: "Alpha", status: "active", counts: { ...counts } }],
    })),
    getLegionOverview: vi.fn(async () => ({
      legion: { legionId: "alpha", title: "Alpha", status: "active" },
      counts: { ...counts },
      members: [],
      recentScreenshots: [],
      stalls: [],
      latestMessages: [],
    })),
    getLegionBoard: vi.fn(async () => ({ messages: [] })),
  };
  return { client: client as unknown as DashboardClient, counts };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function advance(ms: number) {
  // Commit each second separately so React can't batch away the parent's clock ticks.
  while (ms > 0) {
    const step = Math.min(ms, 1000);
    await act(async () => {
      vi.advanceTimersByTime(step);
    });
    ms -= step;
  }
}

async function mountLegion(working = 0) {
  const { client, counts } = dashboard(working);
  const onRefreshingChange = vi.fn();
  const onMeta = vi.fn();
  function Parent() {
    const [nowMs, setNowMs] = useState(0);
    useEffect(() => {
      const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
      return () => window.clearInterval(timer);
    }, []);
    return createElement(LegionView, {
      client,
      nowMs,
      isNarrow: false,
      liveByTaskId: {},
      onRefreshingChange,
      onLegionsMeta: () => onMeta(nowMs),
      onJumpToTask: vi.fn(),
      onToast: vi.fn(),
    });
  }
  await act(async () => root.render(createElement(Parent)));
  expect(client.listLegions).toHaveBeenCalledTimes(1);
  vi.mocked(client.listLegions).mockClear();
  vi.mocked(client.getLegionOverview).mockClear();
  vi.mocked(client.getLegionBoard).mockClear();
  onRefreshingChange.mockClear();
  onMeta.mockClear();
  return { client, counts, onRefreshingChange, onMeta };
}

async function focusWindow() {
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
}

async function visibilityChange() {
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

describe("LegionView refresh", () => {
  it("pauses while hidden and silently shows newly working members on return, even with a focus burst", async () => {
    const { client, counts, onRefreshingChange } = await mountLegion();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await visibilityChange();
    await focusWindow();
    await advance(4000);
    expect(client.listLegions).not.toHaveBeenCalled();

    counts.working = 1;
    visibility.mockReturnValue("visible");
    await visibilityChange();
    expect(client.listLegions).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".legion-detail-pane")?.textContent).toContain("1 active");

    await advance(50);
    await focusWindow();
    expect(client.listLegions).toHaveBeenCalledTimes(1);
    expect(client.getLegionOverview).toHaveBeenCalledTimes(1);
    expect(client.getLegionBoard).toHaveBeenCalledTimes(1);
    expect(onRefreshingChange).not.toHaveBeenCalledWith(true);
  });

  it("refreshes on a quick tab return within the previous focus burst", async () => {
    const { client } = await mountLegion();
    await focusWindow();
    await advance(50);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await visibilityChange();
    visibility.mockReturnValue("visible");
    await visibilityChange();
    await focusWindow();
    expect(client.listLegions).toHaveBeenCalledTimes(2);
  });

  it("refreshes silently on focus alone and serializes a slow request with later events and polls", async () => {
    const { client, onRefreshingChange } = await mountLegion();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const list = vi.mocked(client.listLegions);
    const respond = list.getMockImplementation()!;
    list.mockImplementationOnce(async () => {
      await pending;
      return respond();
    });

    await focusWindow();
    expect(list).toHaveBeenCalledTimes(1);
    await advance(4000);
    await focusWindow();
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(list).toHaveBeenCalledTimes(1);
    expect(onRefreshingChange).not.toHaveBeenCalledWith(true);
    await advance(1000);
    await focusWindow();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it.each([[0, 4000], [1, 2500]])(
    "keeps polling with %i working at %ims despite a new parent callback every second",
    async (working, interval) => {
      const { client, onMeta, onRefreshingChange } = await mountLegion(working);
      await advance(interval - 1);
      expect(client.listLegions).not.toHaveBeenCalled();
      await advance(1);
      expect(client.listLegions).toHaveBeenCalledTimes(1);
      expect(onMeta).toHaveBeenCalledWith(expect.any(Number));
      expect(onMeta).not.toHaveBeenCalledWith(0);
      await advance(interval);
      expect(client.listLegions).toHaveBeenCalledTimes(2);
      expect(onRefreshingChange).not.toHaveBeenCalledWith(true);
    }
  );

  it("removes both listeners and stops polling on unmount", async () => {
    const addVisibility = vi.spyOn(document, "addEventListener");
    const addFocus = vi.fn(window.addEventListener);
    vi.stubGlobal("addEventListener", addFocus);
    const { client } = await mountLegion();
    const visibility = addVisibility.mock.calls.find(([name]) => name === "visibilitychange");
    const focus = addFocus.mock.calls.find(([name]) => name === "focus");
    expect(visibility).toBeDefined();
    expect(focus).toBeDefined();
    const removeVisibility = vi.spyOn(document, "removeEventListener");
    const removeFocus = vi.fn(window.removeEventListener);
    vi.stubGlobal("removeEventListener", removeFocus);
    act(() => root.render(null));
    expect(removeVisibility).toHaveBeenCalledWith("visibilitychange", visibility![1]);
    expect(removeFocus).toHaveBeenCalledWith("focus", focus![1]);
    expect(vi.getTimerCount()).toBe(0);
    await visibilityChange();
    await focusWindow();
    await advance(4000);
    expect(client.listLegions).not.toHaveBeenCalled();
  });
});

it.each([[0, 15000], [1, 2500]])(
  "refreshes Tasks only while active, coalesces focus and visibility, and polls with %i running at %ims",
  async (running, interval) => {
    const { client } = dashboard(0, running);
    await act(async () => root.render(createElement(App, { client })));
    await advance(1);
    vi.mocked(client.listTasks).mockClear();
    await focusWindow();
    expect(client.listTasks).not.toHaveBeenCalled();

    const tabs = container.querySelectorAll<HTMLButtonElement>(".topbar-tabs button");
    const tasks = Array.from(tabs).find((tab) => tab.textContent.includes("Tasks"))!;
    await act(async () => tasks.click());
    await focusWindow();
    expect(client.listTasks).toHaveBeenCalledTimes(1);
    await visibilityChange();
    await advance(interval - 1);
    expect(client.listTasks).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(client.listTasks).toHaveBeenCalledTimes(2);
  }
);
