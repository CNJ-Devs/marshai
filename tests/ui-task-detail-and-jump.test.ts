// @vitest-environment happy-dom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readTaskLogWindow } from "../src/ui/log-reader.js";
import { App } from "../ui/src/App";
import type { DashboardClient } from "../ui/src/client";
import { TaskDetail } from "../ui/src/components/TaskDetail";
import type { DashboardTaskItem, DashboardTasksResponse, TaskLogResponse, TaskStatus } from "../ui/src/types";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function task(id: string, status: TaskStatus = "running"): DashboardTaskItem {
  return {
    task_id: id, title: `Task ${id}`, status, kind: "run", adapter: "codex", executor: "codex",
    cwd: "/repo", cwd_name: "repo", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    resume_children_count: 0, worktree: false, worktree_path: null, blockers_count: 0, changed_files_count: 0,
    has_raw_output: false, log_path: "output.log", log_bytes: 0, last_activity_at: null,
    liveness: status === "running" ? "working" : "terminal", is_active: status === "running", cancellable: false,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function snapshot(tasks: DashboardTaskItem[]): DashboardTasksResponse {
  return {
    tasks: tasks.map((t) => ({ ...t })), total_matching: tasks.length, corrupt_count: 0,
    generated_at: new Date().toISOString(), server_mode: "http",
    status_counts: {
      all: tasks.length, running: tasks.filter((t) => t.status === "running").length,
      completed: tasks.filter((t) => t.status === "completed").length, failed: 0, cancelled: 0, timed_out: 0,
    },
    facets: { executors: ["codex", "other"], cwds: ["/repo", "/else"].map((p) => ({ path: p, name: p, count: 1 })) },
  };
}

function detail(item: DashboardTaskItem) {
  return { task: { ...item }, lineage: { parent: null, children: [] } };
}

function log(id: string, text: string, cursor: number): TaskLogResponse {
  return {
    task_id: id, status: "running", is_active: true, exists: true, file_size: cursor,
    mtime_ms: null, start_byte: 0, end_byte: cursor, next_cursor_byte: cursor,
    has_more_before: false, incremental: false, mode: "both", events_truncated: false,
    in_flight_count: 0, raw_truncated: false, raw_lines: [{ line_number: 1, text }],
    events: [{ id: text, kind: "commentary", title: text, detail: text, line_number: 1, status: "completed" }],
  };
}

function dashboard(tasks: DashboardTaskItem[], legionStatus: "active" | "finished" | "empty" = "active") {
  const working = legionStatus === "active" ? 1 : 0;
  const counts = { total: 1, working, waiting: 0, stopped: 1 - working, killed: 0, messages: 0, doneCount: 0 };
  const client = {
    capabilities: { canOpenExternalLink: true, canMutateLegions: false },
    getDisplayMode: () => "inline", onDisplayModeChange: vi.fn(), onCapabilitiesChange: vi.fn(),
    onBootstrap: vi.fn(), dispose: vi.fn(), openExternalLink: vi.fn(),
    getExecutors: vi.fn(async () => ({ executors: [] })),
    listTasks: vi.fn(async () => snapshot(tasks)),
    getTaskDetail: vi.fn(async (id: string) => detail(tasks.find((t) => t.task_id === id) ?? task(id))),
    getTaskLog: vi.fn(async ({ taskId }: { taskId: string }) => log(taskId, `log ${taskId}`, 10)),
    listLegions: vi.fn(async () => ({
      legions: legionStatus === "empty" ? [] : ["Alpha", "Beta"].map((title) => ({
        legion_id: title, title, status: legionStatus, counts,
      })),
    })),
    getLegionOverview: vi.fn(async (id: string) => ({
      legion: { legionId: id, title: id, status: legionStatus, channels: [] }, counts,
      members: [{ name: "worker", role: "worker", status: "working", currentTaskId: `${id}-job`, taskIds: [] }],
      recentScreenshots: [], stalls: [], latestMessages: [],
    })),
    getLegionBoard: vi.fn(async () => ({ messages: [] })),
  };
  return client as unknown as DashboardClient;
}

async function advance(ms: number) {
  await act(async () => { vi.advanceTimersByTime(ms); });
}

async function click(label: string, selector = "button") {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>(selector))
    .find((b) => b.textContent.trim().startsWith(label));
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function mountApp(client: DashboardClient) {
  await act(async () => root.render(createElement(App, { client })));
  await advance(1);
}

async function renderDetail(client: DashboardClient, item: DashboardTaskItem) {
  await act(async () => root.render(createElement(TaskDetail, {
    client, taskSummary: item, nowMs: Date.now(), isNarrow: false,
    onBack: vi.fn(), onSelectTask: vi.fn(), onTaskChanged: vi.fn(), onToast: vi.fn(),
  })));
}

describe("Dashboard initial view", () => {
  const activeTab = () => container.querySelector('.topbar-tabs [aria-selected="true"]')?.textContent;

  it.each([
    ["empty", false, "Legions"],
    ["empty", true, "Tasks"],
    ["finished", false, "Legions"],
    ["finished", true, "Tasks"],
    ["active", true, "Legions"],
    ["unavailable", true, "Tasks"],
  ] as const)("opens the expected tab with %s Legions and tasks=%s", async (state, hasTasks, expected) => {
    const client = dashboard(hasTasks ? [task("first")] : [], state === "unavailable" ? "empty" : state);
    const list = vi.mocked(client.listLegions);
    if (state === "unavailable") list.mockRejectedValue(new Error("Cannot read Legions"));
    await mountApp(client);
    expect(activeTab()).toContain(expected);
    expect(list).toHaveBeenCalledExactlyOnceWith(50);
    expect(client.listTasks).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicit Legions selection when the initial task list arrives late", async () => {
    const client = dashboard([], "empty");
    const pending = deferred<DashboardTasksResponse>();
    vi.mocked(client.listTasks).mockReturnValueOnce(pending.promise);
    await mountApp(client);
    await click("Legions", ".topbar-tabs button");
    await act(async () => pending.resolve(snapshot([task("late")])));
    expect(activeTab()).toContain("Legions");
  });

  it("waits for the active Legion list across StrictMode effect replay", async () => {
    const client = dashboard([task("first")]);
    const list = vi.mocked(client.listLegions);
    const page = await list.getMockImplementation()!();
    const pending = deferred<typeof page>();
    list.mockReturnValue(pending.promise);
    await act(async () => root.render(createElement(StrictMode, null, createElement(App, { client }))));
    await advance(1);
    expect(client.listTasks).toHaveBeenCalled();
    expect(activeTab()).toContain("Legions");
    await act(async () => pending.resolve(page));
    expect(activeTab()).toContain("Legions");
    expect(container.querySelector(".legion-title")?.textContent).toBe("Alpha");
  });

  it("respects a host bootstrap while the initial Legion list is pending", async () => {
    const client = dashboard([task("first")]);
    const list = vi.mocked(client.listLegions);
    const page = await list.getMockImplementation()!();
    const pending = deferred<typeof page>();
    list.mockReturnValueOnce(pending.promise);
    await mountApp(client);
    const [bootstrap] = vi.mocked(client.onBootstrap).mock.calls[0]!;
    await act(async () => bootstrap({
      initial_view: "tasks", initial_task_id: "first", initial_status: "all", initial_cwd: null,
      server_mode: "mcp", snapshot: snapshot([task("first")]),
    }));
    await act(async () => pending.resolve(page));
    expect(activeTab()).toContain("Tasks");
    expect(container.querySelector(".detail-title")?.textContent).toBe("Task first");
  });
});

describe("Legion task navigation", () => {
  it("opens an off-list worker before refresh resolves and returns to the same Legion and tab", async () => {
    const tasks = Array.from({ length: 80 }, (_, i) => task(`listed-${i}`));
    const client = dashboard(tasks);
    await mountApp(client);
    await click("Beta", ".legion-card");
    await click("Members", ".sw-utab");
    const refresh = deferred<DashboardTasksResponse>();
    vi.mocked(client.listTasks).mockReturnValueOnce(refresh.promise);
    await click("Log", ".mrow-act-btn");
    expect(container.querySelector(".detail-title")?.textContent).toBe("Task Beta-job");
    expect(client.getTaskDetail).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".tl-title")?.textContent).toBe("log Beta-job");
    await act(async () => refresh.resolve(snapshot(tasks)));
    await advance(2500);
    expect(container.querySelector(".detail-title")?.textContent).toBe("Task Beta-job");
    await click("← Back to Legion");
    expect(container.querySelector(".legion-title")?.textContent).toBe("Beta");
    expect(container.querySelector(".sw-utab.active")?.textContent).toContain("Members");
    expect(container.querySelector(".detail-header")).toBeNull();
  });

  it("clears conflicting filters and ignores a late response from the old search", async () => {
    const client = dashboard([task("unrelated", "completed")]);
    await mountApp(client);
    await click("Tasks", ".topbar-tabs button");
    await click("Done", ".filter-chip");
    const list = vi.mocked(client.listTasks);
    const pending = deferred<void>();
    list.mockImplementationOnce(async () => {
      await pending.promise;
      return snapshot([task("stale")]);
    });
    const input = container.querySelector<HTMLInputElement>(".search-input")!;
    for (const trigger of container.querySelectorAll<HTMLElement>('.filter-panel [role="combobox"]')) {
      await act(async () => trigger.click());
      const list = document.getElementById(trigger.getAttribute("aria-controls")!)!;
      await act(async () => list.querySelectorAll<HTMLElement>('[role="option"]')[2]!.click());
    }
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "missing");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await advance(181);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({
      status: "completed", executor: "other", cwd: "/else", query: "missing",
    }));
    await click("Legions", ".topbar-tabs button");
    await click("@worker", ".worker-mini-chip");
    await advance(1);
    expect(list).toHaveBeenLastCalledWith({ status: "all", limit: 80 });
    await act(async () => pending.resolve());
    expect(container.querySelector(".detail-title")?.textContent).toBe("Task Alpha-job");
    expect(container.querySelector(".task-card-list .task-card:not(.legion-card)")?.textContent).toContain("unrelated");
    await click("Task unrelated", ".task-card:not(.legion-card)");
    expect(container.querySelector(".detail-title")?.textContent).toBe("Task unrelated");
    expect(container.textContent).not.toContain("← Back to Legion");
  });

  it("polls active headlines independently of Tasks and deduplicates foreground refreshes", async () => {
    const worker = task("Alpha-job");
    const client = dashboard([worker]);
    await mountApp(client);
    const list = vi.mocked(client.listTasks);
    list.mockClear();
    worker.live_headline = "Testing changes";
    await advance(2500);
    expect(list).toHaveBeenCalledExactlyOnceWith({ status: "running", limit: 80 });
    expect(container.querySelector(".ov-run-note")?.textContent).toBe("Testing changes");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await advance(5000);
    expect(list).toHaveBeenCalledTimes(1);
    worker.live_headline = "Writing summary";
    visibility.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(list).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".ov-run-note")?.textContent).toBe("Writing summary");
  });
});

it("replaces both Task header pagers with the Commander capsule only for a drilled task", async () => {
  const item = task("selected");
  const props = {
    client: dashboard([item]), taskSummary: item, nowMs: Date.now(), isNarrow: false,
    onPrev: vi.fn(), onNext: vi.fn(), onBack: vi.fn(), onSelectTask: vi.fn(), onTaskChanged: vi.fn(), onToast: vi.fn(),
  };
  const onReturn = vi.fn();
  const returnToCommander = { commander: { key: "session:b", label: "Release", isCurrent: false, host: "Codex" }, onReturn };
  await act(async () => root.render(createElement(TaskDetail, { ...props, returnToCommander })));
  expect(container.querySelectorAll('.detail-header [title$="task (k)"], .detail-header [title$="task (j)"]')).toHaveLength(0);
  const capsule = container.querySelector<HTMLButtonElement>(".detail-nav-row .commander-return-capsule")!;
  expect(capsule.getAttribute("aria-label")).toContain("Release (Codex)");
  expect(capsule.querySelector(".capsule-label-wrap > .capsule-label-clip > .capsule-label")?.textContent).toBe("Release");
  await act(async () => capsule.click());
  expect(onReturn).toHaveBeenCalledOnce();
  expect(props.onPrev).not.toHaveBeenCalled();
  expect(props.onNext).not.toHaveBeenCalled();
  await act(async () => root.render(createElement(TaskDetail, props)));
  expect(container.querySelector(".commander-return-capsule")).toBeNull();
  const buttons = container.querySelectorAll<HTMLButtonElement>(".detail-nav-right button");
  expect([...buttons].map(button => button.title)).toEqual(["Previous task (k)", "Next task (j)"]);
  await act(async () => buttons.forEach(button => button.click()));
  expect(props.onPrev).toHaveBeenCalledOnce();
  expect(props.onNext).toHaveBeenCalledOnce();
});

describe("TaskDetail log windows", () => {
  async function mountLiveLog(initial: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-drain-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const logPath = path.join(dir, "output.log");
    fs.writeFileSync(logPath, initial);
    const item = task("drain");
    const client = dashboard([item]);
    const logs = vi.mocked(client.getTaskLog).mockImplementation(async ({ cursorByte, beforeByte }) => ({
      task_id: item.task_id, status: item.status, is_active: item.status === "running",
      ...readTaskLogWindow({ logPath, cursorByte, beforeByte, isRunning: item.status === "running" }),
    }));
    await renderDetail(client, item);
    const finish = async (backlog: string) => {
      fs.appendFileSync(logPath, backlog);
      item.status = "completed";
      await renderDetail(client, { ...item });
    };
    return { logs, finish };
  }

  it("keeps evicted activity and raw rows reachable after draining a 600-row burst", async () => {
    const { logs, finish } = await mountLiveLog("");
    const rows = Array.from({ length: 600 }, (_, i) => `message ${i}`);
    await finish(rows.join("\n") + "\n");
    expect(logs).toHaveBeenCalledTimes(4);
    const titles = () => Array.from(container.querySelectorAll(".tl-title"), (node) => node.textContent);
    expect(titles().at(-1)).toBe(rows.at(-1));
    expect(titles().length).toBeLessThanOrEqual(400);
    await click("Load earlier events");
    expect(titles()).toEqual(rows);
    await click("Raw Log");
    expect(Array.from(container.querySelectorAll(".raw-tx"), (node) => node.textContent)).toEqual(rows);
    expect(container.querySelector(".raw-ln")?.textContent).toBe("1");
    expect(container.querySelector(".load-earlier-row")).toBeNull();
  });

  it("drains all 335,872 terminal bytes from the last live cursor without another poll", async () => {
    const { logs, finish } = await mountLiveLog("live\n");
    const rows = Array.from({ length: 82 }, (_, i) => `terminal ${i}`.padEnd(i === 81 ? 4096 : 4095, "."));
    const backlog = rows.join("\n");
    expect(Buffer.byteLength(backlog)).toBe(335_872);
    await finish(backlog);
    expect(logs.mock.calls.map(([args]) => args.cursorByte)).toEqual([undefined, 5, 5 + 256 * 1024]);
    await click("Raw Log");
    expect(Array.from(container.querySelectorAll(".raw-tx"), (node) => node.textContent)).toEqual(["live", ...rows]);
    await advance(5000);
    expect(logs).toHaveBeenCalledTimes(3);
  });

  it("stops draining if a terminal window cannot advance", async () => {
    const item = task("stalled");
    const client = dashboard([item]);
    const logs = vi.mocked(client.getTaskLog);
    await renderDetail(client, item);
    logs.mockResolvedValueOnce({
      ...log(item.task_id, "", 10), status: "completed", start_byte: 10, file_size: 20,
      raw_lines: [], events: [], incremental: true,
    });
    item.status = "completed";
    await renderDetail(client, { ...item });
    await advance(5000);
    expect(logs).toHaveBeenCalledTimes(2);
  });

  it("ignores stale logs and cursors after jumping backwards and forwards with j/k", async () => {
    const client = dashboard([task("a"), task("b")]);
    const logs = vi.mocked(client.getTaskLog);
    const first = deferred<TaskLogResponse>();
    const second = deferred<TaskLogResponse>();
    logs.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await mountApp(client);
    await click("Tasks", ".topbar-tabs button");
    for (const key of ["j", "k"]) {
      await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key })));
    }
    expect(container.querySelector(".tl-title")?.textContent).toBe("log a");
    await act(async () => {
      second.reject(new Error("old error"));
      first.resolve(log("a", "obsolete", 999));
    });
    expect(container.querySelector(".tl-title")?.textContent).toBe("log a");
    expect(container.textContent).not.toContain("old error");
    await advance(2000);
    expect(logs).toHaveBeenLastCalledWith(expect.objectContaining({ taskId: "a", cursorByte: 10 }));
  });

  it.each([4096, 256 * 1024])("keeps earlier events and consecutive raw lines across %i-byte windows", async (maxBytes) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-history-"));
    try {
      const logPath = path.join(dir, "output.log");
      const lines = Array.from({ length: 520 }, (_, i) => `worker message ${i + 1}`);
      fs.writeFileSync(logPath, lines.join("\n") + "\n");
      const item = task("history");
      const client = dashboard([item]);
      vi.mocked(client.getTaskLog).mockImplementation(async ({ beforeByte, cursorByte }) => ({
        task_id: item.task_id, status: item.status, is_active: false,
        ...readTaskLogWindow({ logPath, beforeByte, cursorByte, maxBytes, isRunning: true }),
      }));
      await renderDetail(client, item);
      await click("Load earlier events");
      await click("Load earlier events");
      lines.push("next live event");
      fs.appendFileSync(logPath, "next live event\n");
      await advance(2000);
      expect(Array.from(container.querySelectorAll(".tl-title"), (node) => node.textContent)).toEqual(lines);
      await click("Raw Log");
      expect(Array.from(container.querySelectorAll(".raw-ln"), (node) => Number(node.textContent)))
        .toEqual(lines.map((_, i) => i + 1));
      expect(Array.from(container.querySelectorAll(".raw-tx"), (node) => node.textContent)).toEqual(lines);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flushes an off-list task when it finishes while Overview is open", async () => {
    const client = dashboard([]);
    await mountApp(client);
    await click("@worker", ".worker-mini-chip");
    await click("Overview", ".detail-tabs button");
    const logs = vi.mocked(client.getTaskLog);
    logs.mockResolvedValueOnce(log("Alpha-job", "last line", 20));
    vi.mocked(client.getTaskDetail).mockResolvedValueOnce({
      ...detail(task("Alpha-job", "completed")), prompt_truncated: false, prompt_bytes: 0,
      raw_output_truncated: false, raw_output_bytes: 0, is_markdown_output: false,
    });
    await advance(2500);
    expect(logs).toHaveBeenLastCalledWith(expect.objectContaining({ taskId: "Alpha-job", cursorByte: 10 }));
    await click("Activity", ".detail-tabs button");
    expect(container.querySelector(".tl-list")?.textContent).toContain("last line");
    await advance(5000);
    expect(logs).toHaveBeenCalledTimes(2);
    expect(client.getTaskDetail).toHaveBeenCalledTimes(2);
  });

  it("flushes once from the latest cursor if completion races an outstanding poll", async () => {
    const item = task("finishing");
    const client = dashboard([item]);
    const logs = vi.mocked(client.getTaskLog);
    await renderDetail(client, item);
    const poll = deferred<TaskLogResponse>();
    logs.mockReturnValueOnce(poll.promise).mockResolvedValueOnce(log(item.task_id, "final error", 30));
    await advance(2000);
    item.status = "failed";
    await renderDetail(client, { ...item });
    expect(logs).toHaveBeenCalledTimes(2);
    await act(async () => poll.resolve(log(item.task_id, "penultimate", 20)));
    expect(logs).toHaveBeenLastCalledWith(expect.objectContaining({ cursorByte: 20 }));
    expect(container.querySelector(".tl-list")?.textContent).toContain("final error");
    await advance(4000);
    expect(logs).toHaveBeenCalledTimes(3);
    await click("Raw Log");
    expect(Array.from(container.querySelectorAll(".raw-ln"), (node) => node.textContent)).toEqual(["1", "2", "3"]);
  });

  it("keeps a revealed final message visible in rendered mode and delegates Activity links", async () => {
    const item = task("report", "completed");
    const client = dashboard([item]);
    vi.mocked(client.getTaskDetail).mockResolvedValue({
      ...detail(item), prompt_truncated: false, prompt_bytes: 0,
      raw_output: "**Final message**", raw_output_truncated: false, raw_output_bytes: 17, is_markdown_output: false,
      result: { status: "completed", summary: "Result", blockers: [], commands_run: [], next_steps: [], changed_files: [] },
    });
    vi.mocked(client.getTaskLog).mockResolvedValue(log(item.task_id, "[Details](https://example.org/report)", 10));
    await renderDetail(client, item);
    await click("Show raw final message");
    expect(container.querySelector(".mono-pre")?.textContent).toBe("**Final message**");
    await click("Rendered");
    expect(container.querySelector(".card-body strong")?.textContent).toBe("Final message");
    expect(container.querySelector(".result-summary")?.textContent).toBe("Result");
    await click("Activity");
    await click("[Details]", ".tl-head");
    await act(async () => container.querySelector<HTMLAnchorElement>(".tl-detail a")!.click());
    expect(client.openExternalLink).toHaveBeenCalledExactlyOnceWith("https://example.org/report");
  });
});
