// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { App } from "@modelcontextprotocol/ext-apps";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDashboardClient, type DashboardClient } from "../ui/src/client";
import { LegionView } from "../ui/src/components/LegionView";
import type { LegionMember } from "../ui/src/types";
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

async function rightClick(selector: string) {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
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
  const stalls = [{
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
  const onToast = vi.fn();
  const render = (refreshTick = 0) => act(async () => {
    root.render(createElement(LegionView, {
      client: client as unknown as DashboardClient, isNarrow: false, refreshTick, nowMs: Date.now(),
      liveByTaskId: {}, onJumpToTask: vi.fn(), onToast,
    }));
  });
  await render();
  return {
    client, render, members, messages, stalls, onToast,
    summary: () => client.syncAttachedContext.mock.lastCall![0].join("\n\n"),
  };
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
  const theme = getComputedStyle(document.documentElement);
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
    expect(button.getAttribute("aria-label")).toBe("Reference @dev");
    expect(button.title).toBe("Add @dev to Commander chat context (or right-click)");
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
    expect(button.getAttribute("aria-label")).toBe("Remove @dev");
    expect(button.title).toBe("Remove @dev from Commander chat context (or right-click)");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    const active = getComputedStyle(button);
    expect([active.opacity, active.pointerEvents]).toEqual(["1", "auto"]);
    expect(active.color).toBe(theme.getPropertyValue("--marsh-accent"));
    expect(active.backgroundColor).toBe(theme.getPropertyValue("--marsh-accent-bg"));
    expect(["", "none"]).toContain(getComputedStyle(svg).fill);
    await click(selector);
  }
});

it("references all four kinds across views without changing focus, tracing, filters or host turns", async () => {
  const { client, summary, render, messages, onToast } = await mount();
  expect(tray()).toBeNull();
  expect(client.syncAttachedContext).not.toHaveBeenCalled();
  await click('.crew-filter-row [aria-label="Reference @dev"]');
  expect(find(".filter-banner")).toBeNull();
  expect(client.syncAttachedContext).toHaveBeenCalledExactlyOnceWith([workerBlock]);
  expect(await rightClick(".deck-lead")).toBe(true);
  expect(summary()).toContain(commanderBlock);
  await click(".attention-bar-head");
  await click(".attention-row .ref-pin");
  expect(summary()).toContain(stallBlock);
  expect(find('[role="tab"][aria-selected="true"]').textContent).toContain("Overview");

  await tab("Members");
  expect(find(".mrow.is-coord .ref-pin").getAttribute("aria-pressed")).toBe("true");
  await click(".mrow.status-working .ref-pin");
  expect(summary()).not.toMatch(/^@dev /m);
  expect(await rightClick(".mrow.status-working")).toBe(true);
  expect(summary()).toContain(workerBlock);
  await tab("Board");
  const draft = find<HTMLTextAreaElement>(".board-composer textarea");
  draft.focus();
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  find(".board-msg-head .ref-pin").dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  await click(".board-msg-head .ref-pin");
  expect(document.activeElement).toBe(draft);
  expect(find('[role="tab"][aria-selected="true"]').textContent).toContain("Board");
  expect(tray().querySelectorAll(".legion-ref-chip")).toHaveLength(4);
  expect(client.syncAttachedContext).toHaveBeenLastCalledWith([
    commanderBlock, stallBlock, workerBlock, postBlock,
  ]);
  expect(summary()).not.toContain("hidden tail");
  messages.length = 0;
  await render(1);
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(6);
  await click('[aria-label="Remove @dev reference"]');
  expect(summary()).not.toMatch(/^@dev /m);
  expect(summary()).toContain(postBlock);
  expect(client.syncAttachedContext).not.toHaveBeenCalledWith([]);
  await click('[aria-label="Clear refs"]');
  expect(tray()).toBeNull();
  expect(client.syncAttachedContext).toHaveBeenLastCalledWith([]);
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(8);
  expect(client.startBackgroundConversation).not.toHaveBeenCalled();
  expect(client.runLegionAction).not.toHaveBeenCalled();
  expect(onToast).not.toHaveBeenCalled();
});

it("keeps Flow references separate from pinned handoffs in the fixed inspector and Mentions", async () => {
  const { client, summary } = await mount();
  const style = container.appendChild(document.createElement("style"));
  style.textContent = readFileSync("ui/src/styles.css", "utf8");
  await tab("Flow");
  await click(".ws-hub-row .ref-pin");
  expect(summary()).toContain(commanderBlock);
  expect(await rightClick(".ws-piece-btn.status-working")).toBe(true);
  expect(find(".ws-handoff-head").textContent).toContain("Recent Handoffs");
  expect(find(".ws-detail-card")).toBeNull();
  await click(".ws-piece-btn.status-working");
  const strip = find(".ws-handoff-strip");
  await click(".ws-handoff-head .ref-pin");
  expect(summary()).not.toMatch(/^@dev /m);
  expect(await rightClick(".ws-handoff-head")).toBe(true);
  expect(summary()).toContain(workerBlock);
  expect(strip.textContent).toContain("Handoffs · @dev");
  expect(getComputedStyle(strip).height).toBe("172px");
  await click(".ws-cluster-pieces [aria-label='Remove @dev']");
  expect(find(".ws-detail-card")).toBeNull();
  await click(".player-row .segmented button:last-child");
  await click('.mentions-svg [aria-label="Reference @dev"]');
  expect(summary()).toContain(workerBlock);
  expect(await rightClick('.mentions-svg [aria-label="Trace handoffs for @dev"]')).toBe(true);
  expect(summary()).not.toMatch(/^@dev /m);
  expect(client.startBackgroundConversation).not.toHaveBeenCalled();
});

it("honors selected text and offers one-click copy without host sync", async () => {
  const { client, onToast } = await mount(false);
  const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
  await tab("Board");
  window.getSelection()!.selectAllChildren(find(".board-author"));
  expect(await rightClick(".board-msg-head")).toBe(false);
  expect(window.getSelection()?.toString()).toBe("@dev");
  expect(tray()).toBeNull();
  window.getSelection()!.removeAllRanges();
  expect(await rightClick(".board-msg-head")).toBe(true);
  await tab("Members");
  await click(".mrow.status-working .ref-pin");
  await click(".legion-ref-tray .btn.primary");
  expect(copy).toHaveBeenCalledExactlyOnceWith(`${postBlock}\n\n${workerBlock}`);
  expect(onToast).toHaveBeenCalledWith("Copied Legion refs", "success");
  await click(".mrow.status-working .ref-pin");
  await tab("Board");
  await click(".board-msg-head .ref-pin");
  expect(tray()).toBeNull();
  expect(client.syncAttachedContext).not.toHaveBeenCalled();
  expect(client.startBackgroundConversation).not.toHaveBeenCalled();
});

it("refreshes worker and alert badges, preserves removability and resets on Legion switch", async () => {
  const { render, members, stalls, client, summary } = await mount();
  await click('[aria-label="Reference @dev"]');
  await click(".attention-bar-head");
  await rightClick(".attention-row");
  stalls[0].ageMs += 2500;
  await render(1);
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(2);
  stalls[0].ageMs = 180000;
  await render(2);
  expect(tray().textContent).toContain("3m");
  stalls.length = 0;
  members[1].status = "waiting";
  await render(3);
  expect(tray().textContent).toMatch(/done.*resolved/);
  expect(summary()).toContain("@dev (waiting · codex)");
  expect(summary()).toContain('Stall @dev (resolved · silent_working) — "Inspect the worker log"');
  members[1].status = "stopped";
  await render(4);
  expect(tray().textContent).toContain("stopped");
  members[1].status = "killed";
  await render(5);
  expect(tray().textContent).toContain("killed");
  members.splice(1, 1);
  await render(6);
  expect(tray().textContent).toContain("ended");
  expect(summary()).toContain("@dev (ended · codex)");
  await click('[aria-label="Remove @dev reference"]');
  expect(summary()).not.toContain("@dev (ended");
  await click(".legion-card:not(.selected)");
  expect(tray()).toBeNull();
  expect(client.syncAttachedContext).toHaveBeenLastCalledWith([]);
  await click('[aria-label="Reference @coordinator"]');
  expect(summary()).toContain("Team beta");
  expect(summary()).not.toMatch(/alpha|Stall/);
  await click('[aria-label="Remove @coordinator"]');
  expect(client.syncAttachedContext).toHaveBeenLastCalledWith([]);
  expect(client.syncAttachedContext.mock.calls.filter(([blocks]) => !blocks.length)).toHaveLength(2);
});

it("omits missing worker metadata and keeps only the latest queued selection", async () => {
  const { client, members, render } = await mount();
  Object.assign(members[1], {
    executor: undefined, model: undefined, currentTaskId: undefined, taskIds: [], worktreePath: null,
  });
  await render(1);
  let finish!: (ok: boolean) => void;
  client.syncAttachedContext.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await click('[aria-label="Reference @dev"]');
  expect(client.syncAttachedContext).toHaveBeenCalledExactlyOnceWith([`@dev (working) — ${legion}`]);
  await click('[aria-label="Reference @coordinator"]');
  await click('[aria-label="Remove @dev"]');
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(1);
  await act(async () => finish(true));
  expect(client.syncAttachedContext).toHaveBeenCalledTimes(2);
  expect(client.syncAttachedContext).toHaveBeenLastCalledWith([commanderBlock]);
});

it("orders a slow host write before a clear and keeps copy available after a failed sync", async () => {
  const { client, summary } = await mount();
  const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
  let finish!: (ok: boolean) => void;
  client.syncAttachedContext.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await click('[aria-label="Reference @dev"]');
  await click(".legion-ref-tray .btn");
  expect(copy).toHaveBeenCalledWith(summary());
  await click('[aria-label="Clear refs"]');
  expect(client.syncAttachedContext).not.toHaveBeenCalledWith([]);
  await act(async () => finish(true));
  expect(client.syncAttachedContext.mock.calls).toEqual([[[workerBlock]], [[]]]);
  client.syncAttachedContext.mockResolvedValueOnce(false);
  await click('[aria-label="Reference @coordinator"]');
  await click(".legion-ref-tray .btn.primary");
  expect(copy).toHaveBeenLastCalledWith(summary());
});

it("previews board delivery and wake effects using actual mention and channel rules", async () => {
  const { client, onToast } = await mount();
  await tab("Board");
  const preview = () => find(".board-composer-semantics").textContent;
  expect(preview()).toMatch(/#main.*@coordinator.*aren't sent to the host Commander chat.*Use @ or right-click to reference items there/);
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
