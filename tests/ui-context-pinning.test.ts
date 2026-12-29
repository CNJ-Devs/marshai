// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { App } from "@modelcontextprotocol/ext-apps";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDashboardClient, type DashboardClient } from "../ui/src/client";
import { LegionView } from "../ui/src/components/LegionView";
import { describeRef } from "../ui/src/context-refs";
import type { LegionMember, LegionStallFinding } from "../ui/src/types";
import * as utils from "../ui/src/utils";

let root: Root;
let container: HTMLDivElement;
const find = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
const tray = () => find(".legion-ref-tray");
const click = (selector: string) => act(async () => find(selector).click());

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  window.getSelection()?.removeAllRanges();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function tab(title: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find((b) => b.firstElementChild?.textContent === title)!;
  await act(async () => button.click());
}

async function rightClick(selector: string, shiftKey = false) {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, shiftKey });
  await act(async () => { find(selector).dispatchEvent(event); });
  return event.defaultPrevented;
}

async function shiftClick(selector: string) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true });
  await act(async () => { find(selector).dispatchEvent(event); });
  return event.defaultPrevented;
}

async function mount(canUpdateModelContext = true) {
  const worker = (name: string, status: LegionMember["status"]) => ({
    name, status, role: name === "coordinator" ? "coordinator" : "worker",
    executor: "codex", model: "fast", taskIds: ["t1"], currentTaskId: "t1", worktreePath: "/repo/dev",
  });
  const members = [
    worker("coordinator", "waiting"), worker("dev", "working"),
    worker("qa-1", "waiting"), worker("qa-2", "stopped"), worker("old", "killed"),
  ];
  const channels = [{ name: "main", members: [] }, { name: "ops", members: ["dev", "qa-1"] }];
  const messages = [{
    seq: 42, author: "dev", channel: "ops", text: `Review\n  results ${"x".repeat(240)} hidden tail`,
    tags: [], mentions: ["qa-1"], channelMentions: [], screenshots: [], citations: [],
  }];
  const stalls: LegionStallFinding[] = [{
    kind: "silent_working", member: "dev", ageMs: 120000,
    message: "No activity", recommendedAction: "Inspect the worker log",
  }];
  const counts = { total: members.length, working: 1, messages: 1 };
  const client = {
    capabilities: { canUpdateModelContext, canSendMessage: true, canMutateLegions: true },
    listLegions: async () => ({
      can_mutate_legions: true,
      legions: ["alpha", "beta"].map((id) => ({ legion_id: id, title: id, status: "active", counts })),
    }),
    getLegionOverview: async (id: string) => ({
      legion: { legionId: id, title: `Team ${id}`, status: "active", channels },
      counts, members: structuredClone(members), stalls: structuredClone(stalls),
      latestMessages: messages, recentScreenshots: [],
    }),
    getLegionBoard: async () => ({ channels, messages }),
    getExecutors: async () => ({ executors: [], default_executor: "" }),
    runLegionAction: vi.fn(async () => ({})),
    syncAttachedContext: vi.fn<DashboardClient["syncAttachedContext"]>().mockResolvedValue(true),
    startBackgroundConversation: vi.fn(),
  };
  const dashboard = client as unknown as DashboardClient;
  const onToast = vi.fn();
  const render = (refreshTick = 0) => act(async () => {
    root.render(createElement(LegionView, {
      client: dashboard, isNarrow: false, refreshTick, nowMs: Date.now(),
      liveByTaskId: {}, onJumpToTask: vi.fn(), onToast,
    }));
  });
  await render();
  return { client, render, members, stalls, onToast, overview: () => dashboard.getLegionOverview("alpha") };
}

const legion = 'Legion "Team alpha" (alpha)';
const workerBlock = `@dev (working · codex) — ${legion}\nmodel=fast · taskId=t1 · worktreePath="/repo/dev"`;
const commanderBlock = `@coordinator (Commander) — ${legion}`;
const stallBlock = `Stall @dev (2m · silent_working) — "Inspect the worker log"\n${legion}`;
const postBlock = `#42 @dev (#ops) — "Review results ${"x".repeat(164)}…"\n${legion}`;

it("keeps outlined @ badges outside the chess squares and Commander controls in the row", async () => {
  await mount();
  const style = container.appendChild(document.createElement("style"));
  style.textContent = readFileSync("ui/src/styles.css", "utf8");
  expect(style.textContent).toContain(".ref-tile:hover > .ref-pin");
  expect(style.textContent).toContain(".ref-tile:focus-within > .ref-pin");

  for (const [tile, commander] of [[".crew-mini-btn", ".lead-strip"], [".ws-piece-btn", ".ws-hub-card"]]) {
    if (tile === ".ws-piece-btn") await tab("Flow");
    const inline = getComputedStyle(find(`${commander} + .ref-pin`));
    expect(inline.position).not.toBe("absolute");
    expect(inline.opacity).not.toBe("0");
    expect(inline.pointerEvents).not.toBe("none");

    const selector = `${tile}.status-working + .ref-pin`;
    const button = find(selector);
    expect(button.getAttribute("aria-label")).toBe("Attach @dev to chat");
    expect(button.title).toBe("Attach @dev to Commander chat (right-click, or Shift+click to copy)");
    expect(button.textContent).toBe("");
    const svg = button.querySelector("svg")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("fill")).toBe("none");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("stroke-width")).toBe("2");
    expect(svg.querySelector('circle[cx="12"][cy="12"][r="4"]')).not.toBeNull();
    expect(svg.querySelector("path")?.getAttribute("d")).toBe("M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8");

    const idle = getComputedStyle(button);
    expect([idle.opacity, idle.pointerEvents]).toEqual(["0", "none"]);
    expect([idle.position, idle.top, idle.right]).toEqual(["absolute", "2px", "2px"]);
    expect([idle.width, idle.height, idle.borderRadius]).toEqual(["18px", "18px", "999px"]);
    const piece = getComputedStyle(find(`${tile}.status-working .piece-tile`));
    const parent = getComputedStyle(button.previousElementSibling!);
    expect(parent.alignItems).toBe("center");
    const gutter = (parseFloat(parent.width) - parseFloat(piece.width)
      + parseFloat(parent.paddingRight) - parseFloat(parent.paddingLeft)) / 2;
    expect(gutter - parseFloat(idle.right) - parseFloat(idle.width)).toBeGreaterThan(2);

    await click(selector);
    expect(button.getAttribute("aria-label")).toBe("Attach @dev to chat");
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    expect(getComputedStyle(button).opacity).toBe("0");
    expect(["", "none"]).toContain(getComputedStyle(svg).fill);
  }
});

const dev = '[aria-label="Attach @dev to chat"]';
const commander = '[aria-label="Attach @coordinator to chat"]';

it("attaches one block per gesture without changing filters, tabs, draft focus or host turns", async () => {
  const { client, onToast } = await mount();
  expect(client.syncAttachedContext).not.toHaveBeenCalled();
  await click(`.crew-filter-row ${dev}`);
  expect(find(".filter-banner")).toBeNull();
  expect(client.syncAttachedContext).toHaveBeenCalledExactlyOnceWith([workerBlock]);
  expect(onToast).toHaveBeenCalledWith("Attached @dev to chat", "success");
  expect(await rightClick(".deck-lead")).toBe(true);
  await click(".attention-bar-head");
  await click(".attention-row .ref-pin");
  expect(find('[role="tab"][aria-selected="true"]').textContent).toContain("Overview");
  expect(find(".ref-pin[aria-pressed]")).toBeNull();
  expect(tray()).toBeNull();

  await tab("Members");
  await click(".mrow.status-working .ref-pin");
  expect(await rightClick(".mrow.status-working")).toBe(true);
  expect(find(".ref-pin[aria-pressed]")).toBeNull();
  await tab("Board");
  const draft = find<HTMLTextAreaElement>(".board-composer textarea");
  draft.focus();
  for (const [selector, button] of [[".board-msg-head .ref-pin", 0], [".board-author", 2]] as const) {
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button });
    find(selector).dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    if (button === 0) await click(selector);
    else expect(await rightClick(selector)).toBe(true);
    expect(document.activeElement).toBe(draft);
  }
  expect(find('[role="tab"][aria-selected="true"]').textContent).toContain("Board");
  expect(find(".ref-pin[aria-pressed]")).toBeNull();
  expect(client.syncAttachedContext.mock.calls).toEqual([
    [[workerBlock]], [[commanderBlock]], [[stallBlock]], [[workerBlock]], [[workerBlock]],
    [[postBlock]], [[postBlock]],
  ]);
  expect(onToast).toHaveBeenLastCalledWith("Attached #42 to chat", "success");
  expect(tray()).toBeNull();
  expect(client.startBackgroundConversation).not.toHaveBeenCalled();
  expect(client.runLegionAction).not.toHaveBeenCalled();
});

it("keeps Flow references separate from pinned handoffs in the fixed inspector and Mentions", async () => {
  const { client } = await mount();
  const style = container.appendChild(document.createElement("style"));
  style.textContent = readFileSync("ui/src/styles.css", "utf8");
  await tab("Flow");
  await click(".ws-hub-row .ref-pin");
  expect(client.syncAttachedContext).toHaveBeenCalledExactlyOnceWith([commanderBlock]);
  expect(await rightClick(".ws-piece-btn.status-working")).toBe(true);
  expect(find(".ws-handoff-head").textContent).toContain("Recent Handoffs");
  expect(find(".ws-detail-card")).toBeNull();
  await click(".ws-piece-btn.status-working");
  const strip = find(".ws-handoff-strip");
  await click(".ws-handoff-head .ref-pin");
  expect(await rightClick(".ws-handoff-head")).toBe(true);
  await click(`.ws-cluster-pieces ${dev}`);
  expect(strip.textContent).toContain("Handoffs · @dev");
  expect(getComputedStyle(strip).height).toBe("172px");
  expect(find(".ws-detail-card")).toBeNull();
  expect(find(".ref-pin[aria-pressed]")).toBeNull();
  await click(".player-row .segmented button:last-child");
  const trace = '.mentions-svg [aria-label="Trace handoffs for @dev"]';
  const pinned = find(trace).getAttribute("aria-pressed");
  await click(`.mentions-svg ${dev}`);
  expect(await rightClick(trace)).toBe(true);
  expect(find(trace).getAttribute("aria-pressed")).toBe(pinned);
  expect(find(".ref-pin[aria-pressed]")).toBeNull();
  expect(client.syncAttachedContext.mock.calls.slice(1)).toEqual(Array(6).fill([[workerBlock]]));
  expect(client.startBackgroundConversation).not.toHaveBeenCalled();
  expect(client.runLegionAction).not.toHaveBeenCalled();
});

it("leaves text selections and nested interactive controls to the browser", async () => {
  const { client } = await mount();
  await tab("Board");
  window.getSelection()!.selectAllChildren(find(".board-author"));
  expect(await rightClick(".board-msg-head")).toBe(false);
  expect(window.getSelection()?.toString()).toBe("@dev");
  window.getSelection()!.removeAllRanges();
  await tab("Members");
  expect(await rightClick(".mrow.status-working .mrow-act-btn")).toBe(false);
  const model = [...container.querySelectorAll<HTMLButtonElement>(".mrow-act-btn")]
    .find((button) => button.textContent?.trim() === "Model" && !button.disabled)!;
  await act(async () => model.click());
  expect(await rightClick(".inline-popover .input")).toBe(false);
  expect(await rightClick(".inline-popover .dropdown-select")).toBe(false);
  expect(client.syncAttachedContext).not.toHaveBeenCalled();
});

it("copies on Shift+click and Shift+right-click without sending context", async () => {
  const { client, onToast } = await mount();
  const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
  expect(await shiftClick(dev)).toBe(true);
  expect(find(".filter-banner")).toBeNull();
  expect(copy).toHaveBeenCalledExactlyOnceWith(workerBlock);
  expect(onToast).toHaveBeenCalledWith("Copied @dev ref", "success");
  expect(await rightClick(".deck-lead", true)).toBe(true);
  expect(copy).toHaveBeenLastCalledWith(commanderBlock);
  expect(onToast).toHaveBeenLastCalledWith("Copied @coordinator ref", "success");
  expect(client.syncAttachedContext).not.toHaveBeenCalled();
  expect(client.startBackgroundConversation).not.toHaveBeenCalled();
  expect(client.runLegionAction).not.toHaveBeenCalled();
});

it.each(["click", "right-click"])("copies alerts, posts and graph references on Shift+%s", async (gesture) => {
  const { client, onToast } = await mount();
  const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
  const invoke = (button: string, item: string) =>
    gesture === "click" ? shiftClick(button) : rightClick(item, true);

  await click(".attention-bar-head");
  expect(await invoke(".attention-row .ref-pin", ".attention-row")).toBe(true);
  expect(copy).toHaveBeenCalledExactlyOnceWith(stallBlock);
  expect(onToast).toHaveBeenLastCalledWith("Copied Stall @dev ref", "success");

  await tab("Board");
  const draft = find<HTMLTextAreaElement>(".board-composer textarea");
  draft.focus();
  expect(await invoke(".board-msg-head .ref-pin", ".board-author")).toBe(true);
  expect(copy).toHaveBeenNthCalledWith(2, postBlock);
  expect(onToast).toHaveBeenLastCalledWith("Copied #42 ref", "success");
  expect(document.activeElement).toBe(draft);

  await tab("Flow");
  expect(await invoke(`.ws-cluster-pieces ${dev}`, ".ws-piece-btn.status-working")).toBe(true);
  expect(copy).toHaveBeenNthCalledWith(3, workerBlock);
  expect(find(".ws-handoff-head").textContent).toContain("Recent Handoffs");
  await click(".player-row .segmented button:last-child");
  const trace = '.mentions-svg [aria-label="Trace handoffs for @dev"]';
  expect(await invoke(`.mentions-svg ${dev}`, trace)).toBe(true);
  expect(copy).toHaveBeenNthCalledWith(4, workerBlock);
  expect(find(trace).getAttribute("aria-pressed")).toBe("false");
  expect(onToast.mock.calls.slice(2)).toEqual([
    ["Copied @dev ref", "success"], ["Copied @dev ref", "success"],
  ]);
  expect(client.syncAttachedContext).not.toHaveBeenCalled();
});

it("attaches the latest stopped or killed status and describes a removed worker as ended", async () => {
  const { client, members, render, overview } = await mount();
  const original = (await overview()).members[1];
  await tab("Members");
  members[1].status = "stopped";
  await render(1);
  await click(`.mrow.status-stopped ${dev}`);
  expect(client.syncAttachedContext).toHaveBeenCalledExactlyOnceWith([workerBlock.replace("working", "stopped")]);
  members[1].status = "killed";
  await render(2);
  await click(".mgroup-retired .mgroup-toggle");
  await click(`.mgroup-retired ${dev}`);
  expect(client.syncAttachedContext).toHaveBeenLastCalledWith([workerBlock.replace("working", "killed")]);
  members.splice(1, 1);
  await render(3);
  expect(find(dev)).toBeNull();
  expect(describeRef(original, await overview())).toEqual({
    label: "@dev", badge: "ended", text: workerBlock.replace("working", "ended"),
  });
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(2);
});

it("attaches an unnamed stall without a member prefix", async () => {
  const { client, stalls, render, onToast } = await mount();
  stalls[0].member = undefined;
  await render(1);
  await click(".attention-bar-head");
  await click('.attention-row [aria-label="Attach Stall to chat"]');
  expect(client.syncAttachedContext).toHaveBeenCalledExactlyOnceWith([
    `Stall (2m · silent_working) — "Inspect the worker log"\n${legion}`,
  ]);
  expect(onToast).toHaveBeenCalledExactlyOnceWith("Attached Stall to chat", "success");
});

it.each([false, true])("falls back to copying when attachment is unavailable (supported=%s)", async (supported) => {
  const { client, onToast } = await mount(supported);
  client.syncAttachedContext.mockResolvedValue(false);
  const copy = vi.spyOn(utils, "copyText").mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await tab("Board");
  await rightClick(".board-msg-head");
  expect(copy).toHaveBeenCalledExactlyOnceWith(postBlock);
  expect(onToast).toHaveBeenLastCalledWith("Copied #42 ref", "success");
  await click(".board-msg-head .ref-pin");
  expect(copy).toHaveBeenCalledTimes(2);
  expect(onToast).toHaveBeenLastCalledWith(supported ? "Attach failed" : "Copy failed", "error");
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(supported ? 2 : 0);
  expect(tray()).toBeNull();
});

it("copies the selected post through execCommand when the secure clipboard rejects the write", async () => {
  const { client, onToast } = await mount();
  await tab("Board");
  const draft = find<HTMLTextAreaElement>(".board-composer textarea");
  draft.focus();
  vi.stubGlobal("isSecureContext", true);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
  const command = vi.fn(() => {
    const active = document.activeElement as HTMLTextAreaElement;
    return active !== draft && active.value.slice(active.selectionStart, active.selectionEnd) === postBlock;
  });
  Object.defineProperty(document, "execCommand", { configurable: true, value: command });
  try {
    await shiftClick(".board-msg-head .ref-pin");
    expect(write).toHaveBeenCalledExactlyOnceWith(postBlock);
    expect(command).toHaveBeenCalledExactlyOnceWith("copy");
    expect(write).toHaveBeenCalledBefore(command);
    expect(onToast).toHaveBeenCalledExactlyOnceWith("Copied #42 ref", "success");
    expect(document.activeElement).toBe(draft);
    expect(document.querySelector("body > textarea")).toBeNull();
    expect(client.syncAttachedContext).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
});

it("restores Board draft focus even if the legacy clipboard command throws", async () => {
  const { onToast } = await mount(false);
  await tab("Board");
  const draft = find<HTMLTextAreaElement>(".board-composer textarea");
  draft.focus();
  vi.stubGlobal("isSecureContext", false);
  const command = vi.fn().mockReturnValueOnce(true).mockImplementationOnce(() => { throw new Error("denied"); });
  Object.defineProperty(document, "execCommand", { configurable: true, value: command });
  try {
    for (const expected of ["Copied #42 ref", "Copy failed"]) {
      await click(".board-msg-head .ref-pin");
      expect(onToast.mock.lastCall?.[0]).toBe(expected);
      expect(document.activeElement).toBe(draft);
      expect(document.querySelector("body > textarea")).toBeNull();
    }
    expect(command).toHaveBeenCalledTimes(2);
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
});

it("does not rewrite or clear host context on polling, Legion switch or unmount", async () => {
  const { render, members, stalls, client } = await mount();
  await click(dev);
  await click(".attention-bar-head");
  await rightClick(".attention-row");
  members[1].status = "waiting";
  stalls[0].ageMs = 180000;
  await render(1);
  expect(client.syncAttachedContext.mock.calls).toEqual([[[workerBlock]], [[stallBlock]]]);
  await click(dev);
  expect(client.syncAttachedContext).toHaveBeenLastCalledWith([workerBlock.replace("working", "waiting")]);
  await click(".legion-card:not(.selected)");
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(3);
  await click(commander);
  expect(client.syncAttachedContext).toHaveBeenLastCalledWith([commanderBlock.replaceAll("alpha", "beta")]);
  await act(async () => root.render(null));
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(4);
  expect(client.syncAttachedContext).not.toHaveBeenCalledWith([]);
});

it("serializes rapid attaches and recovers after a rejected host write", async () => {
  const { client, members, render } = await mount();
  Object.assign(members[1], {
    executor: undefined, model: undefined, currentTaskId: undefined, taskIds: [], worktreePath: null,
  });
  await render(1);
  const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
  let finish!: (ok: boolean) => void;
  client.syncAttachedContext.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("disconnected"));
  const minimal = `@dev (working) — ${legion}`;
  await click(dev);
  await click(commander);
  await click(dev);
  expect(client.syncAttachedContext).toHaveBeenCalledExactlyOnceWith([minimal]);
  await act(async () => finish(true));
  expect(copy).toHaveBeenCalledExactlyOnceWith(commanderBlock);
  expect(client.syncAttachedContext.mock.calls).toEqual([[[minimal]], [[commanderBlock]], [[minimal]]]);
});

it("previews board delivery and wake effects using actual mention and channel rules", async () => {
  const { client, onToast } = await mount();
  await tab("Board");
  const preview = () => find(".board-composer-semantics").textContent;
  expect(preview()).toMatch(/#main.*@coordinator.*aren't sent to the host Commander chat.*Click @ or right-click an item to attach it there .*Shift\+click to copy/);
  const draft = find<HTMLTextAreaElement>(".board-composer textarea");
  expect(draft.placeholder).toContain("Legion board");
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(draft, text);
    draft.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(".channel-pills button:last-child");
  await type("@dev");
  expect(preview()).toMatch(/No idle workers to wake.*Already working.*@dev/);
  await type("@qa @dev @old @coordinator");
  expect(preview()).toMatch(/#ops.*Will wake.*@qa-1, @qa-2.*Already working.*@dev/);
  expect(preview()).not.toContain("@old");
  await type("mail@dev.org @#ops");
  expect(preview()).toMatch(/Will wake.*@qa-1.*Already working.*@dev/);
  expect(preview()).not.toContain("@qa-2");
  await type("mail@dev.org @old");
  expect(preview()).not.toMatch(/Will wake|Already working/);
  await type("@all");
  expect(preview()).toMatch(/Will wake.*@qa-1, @qa-2.*Already working.*@dev/);
  await click(".composer-actions input");
  expect(preview()).toContain("Board note only — no workers woken");
  await click(".composer-actions button");
  expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
    action: "post", legion_id: "alpha", channel: "ops", author: "coordinator", text: "@all", wake: false,
  });
  expect(onToast).toHaveBeenCalledWith("Posted to #ops on the Legion board as @coordinator", "success");
  expect(client.startBackgroundConversation).not.toHaveBeenCalled();
  expect(client.syncAttachedContext).not.toHaveBeenCalled();
});

it("syncs plain MCP text blocks and empty content while preserving labeled task attachments", async () => {
  vi.spyOn(window, "parent", "get").mockReturnValue({} as Window);
  vi.spyOn(App.prototype, "connect").mockResolvedValue(undefined);
  const caps = vi.spyOn(App.prototype, "getHostCapabilities").mockReturnValue({ updateModelContext: {} });
  const update = vi.spyOn(App.prototype, "updateModelContext").mockResolvedValue({});
  const client = await createDashboardClient();
  expect(await client.syncAttachedContext([workerBlock, postBlock])).toBe(true);
  expect(update.mock.lastCall).toStrictEqual([{ content: [
    { type: "text", text: workerBlock },
    { type: "text", text: postBlock },
  ] }]);
  expect(await client.syncAttachedContext([])).toBe(true);
  expect(update.mock.lastCall).toStrictEqual([{ content: [] }]);
  expect(await client.attachContextToChat("Label", "body")).toBe(true);
  expect(update).toHaveBeenCalledWith({ content: [
    { type: "text", text: "body", _meta: { "com.google.antigravity/ui": { label: "Label" } } },
  ] });
  expect(await client.clearAttachedContext()).toBe(true);
  expect(update).toHaveBeenLastCalledWith({ content: [] });
  update.mockRejectedValueOnce(new Error("disconnected"));
  expect(await client.clearAttachedContext()).toBe(false);
  client.dispose();
  caps.mockReturnValue({});
  const unsupported = await createDashboardClient();
  expect(await unsupported.syncAttachedContext([workerBlock])).toBe(false);
  expect(await unsupported.clearAttachedContext()).toBe(false);
  expect(update).toHaveBeenCalledTimes(5);
  unsupported.dispose();
});

it("leaves HTTP and OpenAI host context untouched", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  const http = await createDashboardClient();
  expect(http.capabilities.mode).toBe("http");
  expect(await http.syncAttachedContext([workerBlock])).toBe(false);
  expect(await http.clearAttachedContext()).toBe(false);
  http.dispose();
  const sendFollowUpMessage = vi.fn();
  vi.stubGlobal("openai", { callTool: vi.fn(), sendFollowUpMessage });
  const widget = await createDashboardClient();
  expect(widget.capabilities.mode).toBe("openai");
  expect(await widget.syncAttachedContext([workerBlock])).toBe(false);
  expect(await widget.clearAttachedContext()).toBe(false);
  expect(sendFollowUpMessage).not.toHaveBeenCalled();
  widget.dispose();
});
