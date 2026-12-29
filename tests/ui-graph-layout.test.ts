// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import type { Window as HappyWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { LegionGraphTab } from "../ui/src/components/LegionGraphTab.js";
import type { LegionBoardMessage, LegionMember, LegionOverview } from "../ui/src/types.js";

declare const window: HappyWindow;

const quiet = "worker-with-no-recent-handoffs";
const members: LegionMember[] = ["coordinator", "coder", quiet].map((name) => ({
  name,
  role: name === "coordinator" ? "coordinator" : "worker",
  status: "working",
  cwd: ".",
  workspaceMode: "inherit",
  taskIds: [],
  createdAt: "",
  updatedAt: "",
}));
const messages: LegionBoardMessage[] = [1, 2, 3, 4].map((seq) => ({
  seq,
  author: "coordinator",
  mentions: ["coder"],
  text: `@coder Task ${seq}`,
  legionId: "lgn_test",
  channel: "main",
  channelMentions: [],
  citations: [],
  tags: [],
  screenshots: [],
  timestamp: "",
}));

function renderGraph(width = 1024, board = messages) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.happyDOM.setViewport({ width });
  const style = document.createElement("style");
  style.textContent = readFileSync("ui/src/styles.css", "utf8");
  document.head.append(style);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    container.remove();
    style.remove();
  });

  const onJumpToMember = vi.fn();
  const props = {
    overview: { counts: { working: members.length, doneCount: 0 } } as LegionOverview,
    members,
    messages: board,
    liveByTaskId: {},
    onJumpToMember,
    onJumpToTask: vi.fn(),
    onToast: vi.fn(),
  };
  act(() => root.render(createElement(LegionGraphTab, props)));
  return { container, onJumpToMember };
}

function mouse(node: Element, type: "mouseover" | "mouseout" | "click") {
  act(() => {
    node.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  });
}

describe.each([360, 1024])("Legion Flow at %ipx", (width) => {
  it("keeps the same fixed inspector through hover, pin, preview and clear", () => {
    const { container, onJumpToMember } = renderGraph(width);
    const [busy, idle] = container.querySelectorAll(".ws-piece-btn");
    const strip = container.querySelector(".ws-handoff-strip")!;
    const list = strip.querySelector(".ws-handoff-list")!;
    const height = getComputedStyle(strip).height;
    expect(height).toMatch(/^[1-9]\d*(?:px|rem)$/);
    expect(getComputedStyle(list).overflowY).toBe("auto");

    const checkTrail = (rows: number) => {
      expect(container.querySelector(".ws-handoff-strip")).toBe(strip);
      expect(strip.querySelector(".ws-handoff-list")).toBe(list);
      expect(getComputedStyle(strip).height).toBe(height);
      expect(list.querySelectorAll(".ws-handoff-row")).toHaveLength(rows);
      if (rows === 0) expect(list.textContent).toMatch(/no handoffs/i);
    };

    checkTrail(4);
    mouse(idle!, "mouseover");
    checkTrail(0);
    mouse(idle!, "click");
    mouse(idle!, "mouseout");
    checkTrail(0);
    mouse(busy!, "mouseover");
    checkTrail(4);
    mouse(busy!, "mouseout");
    checkTrail(0);
    mouse(strip.querySelector(`[aria-label="Inspect @${quiet}"]`)!, "click");
    expect(onJumpToMember).toHaveBeenCalledWith(quiet);
    mouse(strip.querySelector(".ws-handoff-head button:last-child")!, "click");
    checkTrail(4);
    mouse(list.querySelector(".ws-handoff-row:last-child")!, "click");
    checkTrail(1);
  });

  it("keeps Mentions mounted without letting the tracing hint wrap", () => {
    const { container } = renderGraph(width);
    mouse(container.querySelector(".segmented button:last-child")!, "click");
    const svg = container.querySelector(".mentions-svg")!;
    const node = svg.querySelector(`[aria-label="Trace handoffs for @${quiet}"]`)!;
    const hint = container.querySelector(".flow-legend-hint")!;
    mouse(node, "mouseover");
    mouse(node, "click");
    mouse(node, "mouseout");
    expect(hint.textContent).toContain(quiet);
    const style = getComputedStyle(hint);
    expect(style.display === "none" || style.whiteSpace === "nowrap").toBe(true);
    mouse(node, "click");
    expect(hint.textContent).not.toContain(quiet);
    expect(container.querySelector(".mentions-svg")).toBe(svg);
  });
});

it("reserves the inspector before the first handoff", () => {
  const { container } = renderGraph(360, []);
  const list = container.querySelector(".ws-handoff-strip .ws-handoff-list");
  expect(list?.textContent).toMatch(/no handoffs/i);
});

it("keeps worker keyboard activation separate from expanding a cluster", () => {
  const { container } = renderGraph();
  const worker = container.querySelector(".ws-piece-btn")!;
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  act(() => {
    worker.dispatchEvent(enter);
  });
  expect(enter.defaultPrevented).toBe(false);
  expect(container.querySelector(".ws-detail-card")).toBeNull();
});

it("remeasures ports on resize using the current focus without re-observing the map", () => {
  const observe = vi.fn();
  let resize: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) {
      resize = callback;
    }
    observe = observe;
    disconnect() {}
  });
  const { container } = renderGraph();
  const [busy, idle] = container.querySelectorAll(".ws-piece-btn");
  const hub = container.querySelector(".ws-hub-card")!;
  const box = vi.spyOn(hub, "getBoundingClientRect");
  box.mockReturnValue(new DOMRect(100, 10, 120, 40));
  mouse(idle!, "mouseover");
  act(() => resize());
  expect(container.querySelector(".ws-beam-path")).toBeNull();

  mouse(busy!, "mouseover");
  const port = () => container.querySelector(".ws-beam-port")?.getAttribute("cx");
  expect(port()).toBe("160");
  box.mockReturnValue(new DOMRect(200, 10, 120, 40));
  act(() => resize());
  expect(port()).toBe("260");
  expect(observe).toHaveBeenCalledTimes(1);
});
