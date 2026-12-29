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
    attachContextToChat: vi.fn<DashboardClient["attachContextToChat"]>().mockResolvedValue(true),
    clearAttachedContext: vi.fn(async () => true),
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
    summary: () => client.attachContextToChat.mock.lastCall![1],
  };
}

it("pins all four kinds across views without changing focus, tracing, filters or host turns", async () => {
  const { client, summary, render, messages, onToast } = await mount();
  expect(tray()).toBeNull();
  expect(client.clearAttachedContext).not.toHaveBeenCalled();
  await click('.crew-filter-row [aria-label="Pin @dev"]');
  expect(find(".filter-banner")).toBeNull();
  expect(client.attachContextToChat).toHaveBeenCalledExactlyOnceWith("MarshAI Legion Refs", expect.any(String));
  for (const value of ["Team alpha", "alpha", "Worker @dev", "working", "codex", "fast", "t1", "/repo/dev"]) {
    expect(summary()).toContain(value);
  }
  expect(await rightClick(".deck-lead")).toBe(true);
  expect(summary()).toContain("Commander @coordinator");
  await click(".attention-bar-head");
  await click(".attention-row .ref-pin");
  expect(summary()).toMatch(/Stall @dev.*silent_working.*2m.*Inspect the worker log/);
  expect(find('[role="tab"][aria-selected="true"]').textContent).toContain("Overview");

  await tab("Members");
  expect(find(".mrow.is-coord .ref-pin").getAttribute("aria-pressed")).toBe("true");
  await click(".mrow.status-working .ref-pin");
  expect(summary()).not.toContain("Worker @dev");
  expect(await rightClick(".mrow.status-working")).toBe(true);
  expect(summary()).toContain("Worker @dev");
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
  expect(summary()).toMatch(/Board #42.*#ops.*@dev.*Review results/);
  expect(summary()).not.toContain("hidden tail");
  messages.length = 0;
  await render(1);
  expect(client.attachContextToChat).toHaveBeenCalledTimes(6);
  await click('[aria-label="Remove @dev reference"]');
  expect(summary()).not.toContain("Worker @dev");
  expect(summary()).toContain("Board #42");
  expect(client.clearAttachedContext).not.toHaveBeenCalled();
  await click('[aria-label="Clear refs"]');
  expect(tray()).toBeNull();
  expect(client.clearAttachedContext).toHaveBeenCalledTimes(1);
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
  expect(summary()).toContain("Commander @coordinator");
  expect(await rightClick(".ws-piece-btn.status-working")).toBe(true);
  expect(find(".ws-handoff-head").textContent).toContain("Recent Handoffs");
  expect(find(".ws-detail-card")).toBeNull();
  await click(".ws-piece-btn.status-working");
  const strip = find(".ws-handoff-strip");
  await click(".ws-handoff-head .ref-pin");
  expect(summary()).not.toContain("Worker @dev");
  expect(await rightClick(".ws-handoff-head")).toBe(true);
  expect(summary()).toContain("Worker @dev");
  expect(strip.textContent).toContain("Handoffs · @dev");
  expect(getComputedStyle(strip).height).toBe("172px");
  await click(".ws-cluster-pieces [aria-label='Unpin @dev']");
  expect(find(".ws-detail-card")).toBeNull();
  await click(".player-row .segmented button:last-child");
  await click('.mentions-svg [aria-label="Pin @dev"]');
  expect(summary()).toContain("Worker @dev");
  expect(await rightClick('.mentions-svg [aria-label="Trace handoffs for @dev"]')).toBe(true);
  expect(summary()).not.toContain("Worker @dev");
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
  await click(".legion-ref-tray .btn.primary");
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("Board #42"));
  expect(onToast).toHaveBeenCalledWith("Copied Legion refs", "success");
  await click(".board-msg-head .ref-pin");
  expect(tray()).toBeNull();
  expect(client.attachContextToChat).not.toHaveBeenCalled();
  expect(client.clearAttachedContext).not.toHaveBeenCalled();
  expect(client.startBackgroundConversation).not.toHaveBeenCalled();
});

it("refreshes worker and alert badges, preserves removability and resets on Legion switch", async () => {
  const { render, members, stalls, client, summary } = await mount();
  await click('[aria-label="Pin @dev"]');
  await click(".attention-bar-head");
  await rightClick(".attention-row");
  stalls[0].ageMs += 2500;
  await render(1);
  expect(client.attachContextToChat).toHaveBeenCalledTimes(2);
  stalls[0].ageMs = 180000;
  await render(2);
  expect(tray().textContent).toContain("3m");
  stalls.length = 0;
  members[1].status = "waiting";
  await render(3);
  expect(tray().textContent).toMatch(/done.*resolved/);
  expect(summary()).toContain("status=waiting");
  members[1].status = "stopped";
  await render(4);
  expect(tray().textContent).toContain("stopped");
  members[1].status = "killed";
  await render(5);
  expect(tray().textContent).toContain("killed");
  members.splice(1, 1);
  await render(6);
  expect(tray().textContent).toContain("ended");
  await click('[aria-label="Remove @dev reference"]');
  expect(summary()).not.toContain("Worker @dev");
  await click(".legion-card:not(.selected)");
  expect(tray()).toBeNull();
  expect(client.clearAttachedContext).toHaveBeenCalledTimes(1);
  await click('[aria-label="Pin @coordinator"]');
  expect(summary()).toContain("Team beta");
  expect(summary()).not.toMatch(/alpha|Stall/);
  await click('[aria-label="Unpin @coordinator"]');
  expect(client.clearAttachedContext).toHaveBeenCalledTimes(2);
});

it("orders a slow host write before a clear and keeps copy available after a failed sync", async () => {
  const { client, summary } = await mount();
  const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
  let finish!: (ok: boolean) => void;
  client.attachContextToChat.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await click('[aria-label="Pin @dev"]');
  await click(".legion-ref-tray .btn");
  expect(copy).toHaveBeenCalledWith(summary());
  await click('[aria-label="Clear refs"]');
  expect(client.clearAttachedContext).not.toHaveBeenCalled();
  await act(async () => finish(true));
  expect(client.clearAttachedContext).toHaveBeenCalledTimes(1);
  client.attachContextToChat.mockResolvedValueOnce(false);
  await click('[aria-label="Pin @coordinator"]');
  await click(".legion-ref-tray .btn.primary");
  expect(copy).toHaveBeenLastCalledWith(summary());
});

it("previews board delivery and wake effects using actual mention and channel rules", async () => {
  const { client, onToast } = await mount();
  await tab("Board");
  const preview = () => find(".board-composer-semantics").textContent;
  expect(preview()).toMatch(/#main.*@coordinator.*aren't sent to the host Commander chat.*Pin refs/);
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
  expect(client.attachContextToChat).not.toHaveBeenCalled();
});

it("clears the MCP attachment with empty content while retaining the existing labeled payload", async () => {
  vi.spyOn(window, "parent", "get").mockReturnValue({} as Window);
  vi.spyOn(App.prototype, "connect").mockResolvedValue(undefined);
  const caps = vi.spyOn(App.prototype, "getHostCapabilities").mockReturnValue({ updateModelContext: {} });
  const update = vi.spyOn(App.prototype, "updateModelContext").mockResolvedValue({});
  const client = await createDashboardClient();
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
  expect(await unsupported.clearAttachedContext()).toBe(false);
  expect(update).toHaveBeenCalledTimes(3);
  unsupported.dispose();
});

it("leaves HTTP and OpenAI host context untouched", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  const http = await createDashboardClient();
  expect(http.capabilities.mode).toBe("http");
  expect(await http.clearAttachedContext()).toBe(false);
  http.dispose();
  const sendFollowUpMessage = vi.fn();
  vi.stubGlobal("openai", { callTool: vi.fn(), sendFollowUpMessage });
  const widget = await createDashboardClient();
  expect(widget.capabilities.mode).toBe("openai");
  expect(await widget.clearAttachedContext()).toBe(false);
  expect(sendFollowUpMessage).not.toHaveBeenCalled();
  widget.dispose();
});
