// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DashboardClient } from "../ui/src/client";
import { LegionView } from "../ui/src/components/LegionView";
import { StatsHealthView } from "../ui/src/components/StatsHealthView";
import type { DashboardLegionRawResponse, LegionMember, LegionPlanStep } from "../ui/src/types";

let root: Root;
let container: HTMLDivElement;
const find = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!;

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
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function button(label: string, scope = "button") {
  const match = [...container.querySelectorAll<HTMLButtonElement>(scope)].find((el) =>
    (el.role === "tab" ? el.firstElementChild : el)?.textContent?.trim() === label
  );
  expect(match, label).toBeDefined();
  return match!;
}

const click = (el: HTMLElement | string) => act(async () => {
  (typeof el === "string" ? button(el) : el).click();
});

async function choose(trigger: HTMLElement, value: string) {
  await click(trigger);
  const list = document.getElementById(trigger.getAttribute("aria-controls")!)!;
  await click(list.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`)!);
}

const worker = (name: string, status: LegionMember["status"], extra: Partial<LegionMember> = {}) => ({
  name, status, role: "worker", taskIds: [], executor: "codex", adapter: "codex", ...extra,
});

async function mountLegion(members = [worker("dev", "waiting")], steps: LegionPlanStep[] = []) {
  const counts = { total: members.length, working: 3, stopped: 2, messages: 12, doneCount: 8 };
  const channels = [{ name: "main", members: [] }];
  const client = {
    capabilities: { canMutateLegions: true, canOpenExternalLink: false },
    listLegions: async () => ({
      can_mutate_legions: true,
      legions: [{ legion_id: "alpha", title: "Alpha", status: "active", counts }],
    }),
    getLegionOverview: async () => ({
      legion: { legionId: "alpha", title: "Alpha", status: "active", channels },
      counts, members, plan: { steps }, stalls: [], latestMessages: [],
      recentScreenshots: [{ path: "/tmp/shot.png" }],
    }),
    getLegionBoard: async () => ({
      channels, messages: [{
        seq: 1, channel: "main", author: "dev", text: "[Details](https://example.org/report)",
        tags: [], screenshots: [], mentions: [], channelMentions: [], citations: [],
      }],
    }),
    getLegionRaw: vi.fn<DashboardClient["getLegionRaw"]>(),
    getExecutors: async () => ({
      default_executor: "codex",
      executors: [
        { name: "codex", adapter: "codex", enabled: true },
        { name: "readonly", adapter: "codex", enabled: true },
        { name: "claude", adapter: "claude", enabled: true },
        { name: "retired", adapter: "codex", enabled: false },
      ],
    }),
    runLegionAction: vi.fn(async () => ({})),
    openExternalLink: vi.fn(),
  };
  const onToast = vi.fn();
  const render = (refreshTick = 0) => act(async () => {
    root.render(createElement(LegionView, {
      client: client as unknown as DashboardClient, isNarrow: false, refreshTick,
      nowMs: Date.now(), liveByTaskId: {}, onJumpToTask: vi.fn(), onToast,
    }));
  });
  await render();
  return { client, onToast, render };
}

it("counts completed workers once and scopes the fraction, activity and bars to the selected worker", async () => {
  await mountLegion([
    worker("coordinator", "working", { role: "coordinator" }), worker("old", "killed"),
    worker("dev-1", "waiting", { taskIds: ["t1", "t2"] }), worker("dev-2", "working"),
    worker("new", "waiting"), worker("paused", "stopped"),
  ]);
  const deck = () => find(".deck-horizon-btn").textContent;
  expect(deck()).toContain("1/4 done");
  expect(deck()).toContain("1 active");
  expect(deck()).toContain("1 paused");
  await click(find('[title^="Filter by @dev-1 "]'));
  expect(deck()).toContain("1/1 done");
  expect(deck()).not.toMatch(/active|paused/);
  expect(find(".ov-thread-head").textContent).toContain("1/1");
  expect(find(".ov-thread-state").textContent).toBe("Done");
  await click(find('[title^="Filter by @new "]'));
  expect(deck()).toContain("0/1 done");
  expect(deck()).not.toMatch(/active|paused/);
  expect(find(".deck-horizon-track").childElementCount).toBe(0);
  await click(find('[title^="Filter by @paused "]'));
  expect(deck()).toContain("1 paused");
  expect(deck()).not.toContain("active");
  expect(find(".deck-horizon-track .is-blocked").style.width).toBe("100%");
  await click(find('[title^="Filter by @dev-2 "]'));
  expect(deck()).toContain("1 active");
  expect(deck()).not.toContain("paused");
  expect(find(".deck-horizon-track .is-running").style.width).toBe("100%");
});

it("keeps zero plan segments empty and falls back to crew only for owners without steps", async () => {
  await mountLegion([worker("dev", "waiting"), worker("ops", "working")], [
    { owner: "dev", title: "design", status: "skipped" },
    { owner: "dev", title: "build", status: "pending" },
  ]);
  await click(find('[title^="Filter by @dev "]'));
  expect(find(".deck-horizon-frac").textContent).toBe("1/2 done");
  expect(find(".deck-horizon-track").childElementCount).toBe(1);
  expect(find(".deck-horizon-track .is-done").style.width).toBe("50%");
  await click(find('[title^="Filter by @ops "]'));
  expect(find(".deck-horizon-frac").textContent).toBe("0/1 done");
});

it("disables working members and distinguishes a preserved session from a handoff, with opt-in wake", async () => {
  const { client, onToast } = await mountLegion([
    worker("busy", "working"), worker("dev", "stopped", { model: "old", effort: "high" }),
  ]);
  await click("Members");
  const busy = button("Model", ".mrow.status-working button");
  expect(busy.disabled).toBe(true);
  expect(busy.title).toMatch(/working/i);
  await click(button("Model", ".mrow.status-stopped button"));
  await click("Apply (keeps session)");
  expect(client.runLegionAction).toHaveBeenCalledWith(expect.objectContaining({ executor: "codex", wake: false }));
  expect(onToast).toHaveBeenCalledWith(expect.stringContaining("session preserved"), "success");
  await click(button("Model", ".mrow.status-stopped button"));
  const select = find('.inline-popover [role="combobox"][aria-label="Switch executor"]');
  for (const name of ["readonly", "claude"]) {
    await choose(select, name);
    expect(button("Apply (handoff context)").disabled).toBe(false);
  }
  await click(find(".inline-popover input[type=checkbox]"));
  await click("Apply (handoff context)");
  expect(client.runLegionAction).toHaveBeenLastCalledWith({
    action: "switch_model", legion_id: "alpha", name: "dev", executor: "claude", wake: true,
  });
  expect(onToast).toHaveBeenLastCalledWith(expect.stringContaining("handoff context"), "success");
});

it.each(["retired", "unknown"])("shows unavailable executor %s without silently selecting another", async (executor) => {
  await mountLegion([worker("dev", "waiting", { executor })]);
  await click("Members");
  await click("Model");
  const select = find('.inline-popover [role="combobox"][aria-label="Switch executor"]');
  expect(select.dataset.value).toBe(executor);
  await click(select);
  const selected = document.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')!;
  expect(selected.dataset.value).toBe(executor);
  expect(selected.getAttribute("aria-disabled")).toBe("true");
  expect(button("Apply").disabled).toBe(true);
});

it("fills in same-profile defaults after a slow executor lookup without replacing edits", async () => {
  const { client } = await mountLegion([worker("dev", "waiting", { model: "current", effort: "high" })]);
  const lookup = deferred<void>();
  const getExecutors = client.getExecutors;
  client.getExecutors = async () => {
    await lookup.promise;
    return getExecutors();
  };
  await click("Members");
  await click("Model");
  expect(button("Apply").disabled).toBe(true);
  const effort = find('.inline-popover [role="combobox"][aria-label="Switch effort"]');
  await choose(effort, "low");
  await act(async () => lookup.resolve());
  expect(find<HTMLInputElement>(".inline-popover input[type=text]").value).toBe("current");
  expect(effort.dataset.value).toBe("low");
  await click("Apply (keeps session)");
  expect(client.runLegionAction).toHaveBeenCalledWith(expect.objectContaining({ model: "current", effort: "low" }));
});

it("handles a changed adapter on the same profile and a worker starting while the form is open", async () => {
  const dev = worker("dev", "waiting", { adapter: "claude", model: "previous" });
  const { render, client } = await mountLegion([dev]);
  await click("Members");
  await click("Model");
  expect(button("Apply (handoff context)").disabled).toBe(false);
  expect(find<HTMLInputElement>(".inline-popover input[type=text]").value).toBe("");
  dev.status = "working";
  await render(1);
  const apply = button("Apply (handoff context)");
  expect(apply.disabled).toBe(true);
  await click(apply);
  expect(client.runLegionAction).not.toHaveBeenCalled();
});

it("copies screenshot paths and Raw content through the sandbox fallback, reporting failed copies", async () => {
  const copied: string[] = [];
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: (command: string) => {
      expect(command).toBe("copy");
      copied.push((document.activeElement as HTMLTextAreaElement).value);
      return copied.length === 1;
    },
  });
  try {
    const { client, onToast } = await mountLegion();
    await click("Copy");
    expect(onToast).toHaveBeenCalledWith("Copied screenshot path", "success");
    client.getLegionRaw.mockResolvedValue(raw("members", "raw content"));
    await click("Raw");
    await click("Copy");
    expect(copied).toEqual(["/tmp/shot.png", "raw content"]);
    expect(onToast).toHaveBeenLastCalledWith("Copy failed", "error");
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
});

it.each([false, true])("intercepts board links only with host support (openLinks=%s)", async (supported) => {
  const { client } = await mountLegion();
  client.capabilities.canOpenExternalLink = supported;
  await click("Board");
  const link = find<HTMLAnchorElement>(".board-msg-body a");
  expect(link.href).toBe("https://example.org/report");
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  let intercepted = false;
  container.addEventListener("click", (e) => {
    intercepted = e.defaultPrevented;
    e.preventDefault();
  }, { once: true });
  link.dispatchEvent(event);
  expect(intercepted).toBe(supported);
  expect(client.openExternalLink).toHaveBeenCalledTimes(supported ? 1 : 0);
});

function raw(file: DashboardLegionRawResponse["file"], content: string): DashboardLegionRawResponse {
  return { file, content, legion_id: "alpha", exists: true, bytes: content.length, truncated: false };
}

it("ignores stale Raw success and errors and reloads the active file on a topbar refresh", async () => {
  const { client, render } = await mountLegion();
  const members = deferred<DashboardLegionRawResponse>();
  const board = deferred<DashboardLegionRawResponse>();
  client.getLegionRaw.mockReturnValueOnce(members.promise).mockReturnValueOnce(board.promise)
    .mockResolvedValueOnce(raw("meta", "current")).mockResolvedValueOnce(raw("meta", "refreshed"));
  await click("Raw");
  await click("board.jsonl");
  await click("meta.json");
  await act(async () => members.resolve(raw("members", "stale")));
  await act(async () => board.reject(new Error("stale failure")));
  expect(find(".legion-raw-pre").textContent).toBe("current");
  expect(find(".legion-raw-pane .callout.err")).toBeNull();
  await render(1);
  expect(client.getLegionRaw).toHaveBeenLastCalledWith("alpha", "meta");
  expect(find(".legion-raw-pre").textContent).toBe("refreshed");
});

function stats(total: number) {
  return {
    summary: { total_tasks: total, by_status: {}, by_kind: {}, duration_ms: {}, tokens: {}, reviews: {}, worktrees: {} },
    by_executor: [],
  };
}

it("keeps the newest stats window, refresh state and health feedback when older requests settle late", async () => {
  const initial = deferred<ReturnType<typeof stats>>();
  const check = deferred<ReturnType<typeof stats>>();
  const latest = deferred<ReturnType<typeof stats>>();
  const client = {
    getStats: vi.fn().mockReturnValueOnce(initial.promise).mockReturnValueOnce(check.promise)
      .mockReturnValueOnce(latest.promise),
    getExecutors: vi.fn(async () => ({ server: {}, strategy: {}, executors: [] })),
  };
  const onToast = vi.fn();
  const onRefreshingChange = vi.fn();
  await act(async () => root.render(createElement(StatsHealthView, {
    client: client as unknown as DashboardClient, cwds: [], onToast, onRefreshingChange,
  })));
  expect(client.getExecutors).toHaveBeenLastCalledWith(false);
  await click("Check Health");
  expect(client.getExecutors).toHaveBeenLastCalledWith({ checkHealth: true, force: true });
  await click("24h");
  expect(client.getStats).toHaveBeenLastCalledWith({ since: "24h", cwd: undefined });
  await act(async () => initial.reject(new Error("stale failure")));
  expect(onRefreshingChange).toHaveBeenLastCalledWith(true);
  expect(find(".callout.err")).toBeNull();
  await act(async () => latest.resolve(stats(24)));
  await act(async () => check.resolve(stats(99)));
  expect(find(".kpi-value").textContent).toBe("24");
  expect(onRefreshingChange).toHaveBeenLastCalledWith(false);
  expect(onToast).not.toHaveBeenCalled();
});

it("guards switch_model and kill_member against double-clicks and sets inert on collapsed panels (#110)", async () => {
  const { client } = await mountLegion(
    [worker("dev", "waiting"), worker("retired", "killed")],
    [{ owner: "dev", title: "build", status: "pending" }]
  );

  // Overview collapse-wrap panels (Horizon checklist + Workstream thread) start inert and clear inert when opened
  const horizonBtn = find(".deck-horizon-btn");
  const horizonWrap = horizonBtn.nextElementSibling as HTMLElement;
  expect(horizonWrap.classList.contains("collapse-wrap")).toBe(true);
  expect(horizonWrap.hasAttribute("inert")).toBe(true);
  await click(horizonBtn);
  expect(horizonWrap.hasAttribute("inert")).toBe(false);

  const threadHead = find(".ov-thread-head");
  const threadWrap = threadHead.closest(".ov-thread")!.querySelector<HTMLElement>(".collapse-wrap")!;
  expect(threadWrap.hasAttribute("inert")).toBe(true);
  await click(threadHead);
  expect(threadWrap.hasAttribute("inert")).toBe(false);

  // Members retired group collapse-wrap starts inert and clears inert when opened
  await click("Members");
  const retiredToggle = find(".mgroup-retired .mgroup-toggle");
  const retiredWrap = retiredToggle.nextElementSibling as HTMLElement;
  expect(retiredWrap.classList.contains("collapse-wrap")).toBe(true);
  expect(retiredWrap.hasAttribute("inert")).toBe(true);
  await click(retiredToggle);
  expect(retiredWrap.hasAttribute("inert")).toBe(false);

  // In-flight guard on switch_model
  await click("Model");
  const pendingSwitch = deferred<Record<string, unknown>>();
  client.runLegionAction.mockReturnValueOnce(pendingSwitch.promise);
  const applyBtn = button("Apply (keeps session)");
  await act(async () => {
    applyBtn.click();
    applyBtn.click();
  });
  expect(client.runLegionAction).toHaveBeenCalledTimes(1);
  expect(applyBtn.disabled).toBe(true);
  await act(async () => pendingSwitch.resolve({}));

  // In-flight guard on kill_member
  await click("Kill");
  const pendingKill = deferred<Record<string, unknown>>();
  client.runLegionAction.mockReturnValueOnce(pendingKill.promise);
  const confirmBtn = button("Confirm Kill");
  await act(async () => {
    confirmBtn.click();
    confirmBtn.click();
  });
  expect(client.runLegionAction).toHaveBeenCalledTimes(2);
  expect(confirmBtn.disabled).toBe(true);
  await act(async () => pendingKill.resolve({}));

  // Flow tab Options collapse-wrap and GIF Preview modal a11y
  await click("Flow");
  const optionsWrap = find(".graph-player .collapse-wrap");
  expect(optionsWrap.hasAttribute("inert")).toBe(true);
  await click("Options");
  expect(optionsWrap.hasAttribute("inert")).toBe(false);

  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => "blob:mock-gif");
  URL.revokeObjectURL = vi.fn();
  const fakeCtx = {
    clearRect: vi.fn(), fillRect: vi.fn(), save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(),
    roundRect: vi.fn(), fill: vi.fn(), stroke: vi.fn(), fillText: vi.fn(), translate: vi.fn(),
    scale: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), bezierCurveTo: vi.fn(), closePath: vi.fn(),
    arc: vi.fn(), rect: vi.fn(), quadraticCurveTo: vi.fn(), setLineDash: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 6 })),
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4),
    })),
  };
  const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    fakeCtx as unknown as CanvasRenderingContext2D
  );
  const windowKeyDown = vi.fn();
  window.addEventListener("keydown", windowKeyDown);
  try {
    const gifBtn = button("GIF");
    gifBtn.focus();
    await click(gifBtn);
    const modal = find('.modal-backdrop[aria-label="Exported GIF"]');
    expect(modal).toBeTruthy();
    expect(modal.contains(document.activeElement)).toBe(true);

    // keydown 'r' inside GIF modal does not bubble to window
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true }));
    });
    expect(windowKeyDown).not.toHaveBeenCalled();

    // Clicking inside modal-card keeps it open
    await click(modal.querySelector<HTMLElement>(".modal-card")!);
    expect(find('.modal-backdrop[aria-label="Exported GIF"]')).toBeTruthy();

    // Escape closes GIF modal and restores focus to GIF button
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(find('.modal-backdrop[aria-label="Exported GIF"]')).toBeNull();
    expect(document.activeElement).toBe(gifBtn);

    // Backdrop click closes GIF modal and restores focus
    await click(gifBtn);
    await click(find('.modal-backdrop[aria-label="Exported GIF"]'));
    expect(find('.modal-backdrop[aria-label="Exported GIF"]')).toBeNull();
    expect(document.activeElement).toBe(gifBtn);
  } finally {
    window.removeEventListener("keydown", windowKeyDown);
    getContextSpy.mockRestore();
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
  }
});
