// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DashboardClient } from "../ui/src/client";
import { LegionOverviewTab } from "../ui/src/components/LegionOverviewTab";
import type { LegionHumanIntervention, LegionOverview } from "../ui/src/types";

const now = "2026-12-30T00:00:00Z";
let container: HTMLDivElement;
let root: Root;
const find = (selector: string) => container.querySelector<HTMLElement>(selector)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const prompt: LegionHumanIntervention = {
  member: "dev", taskId: "reply", tier: "inline_reply", status: "waiting_for_human", activeTakeover: true,
  reasonCode: "blocked", remediation: { message: "Confirm" }, cwd: "/repo", updatedAt: now,
};
const deep: LegionHumanIntervention = {
  ...prompt, member: "ops", taskId: "edit", tier: "deep_takeover", reasonCode: "human_takeover",
};

function render(
  items: LegionHumanIntervention[], status: "active" | "finished" = "finished",
  latestMessages: LegionOverview["latestMessages"] = []
) {
  const overview: LegionOverview = {
    legion: {
      legionId: "team", title: "Team", cwd: "/repo", status, maxAutoWakeHops: 1,
      createdAt: now, updatedAt: now, channels: [],
    },
    members: items.map(({ member, taskId }) => ({
      name: member, role: "worker", status: "waiting_for_human", taskIds: [taskId], lastTaskId: taskId,
      cwd: "/repo", workspaceMode: "branch", createdAt: now, updatedAt: now,
    })),
    counts: {
      total: items.length, working: 0, waiting: 0, waitingForHuman: items.length,
      stopped: 0, killed: 0, messages: 0, doneCount: 0,
    },
    humanInterventions: items, progressPct: 0, latestMessages, stalls: [], recentScreenshots: [],
    plan: {
      goal: "Release", updatedAt: now, steps: [
        { title: "Compile", status: "in_progress", owner: "dev" },
        { title: "Deploy", status: "pending", owner: "dev" },
      ],
    },
    view: { updatedAt: now, groups: [{ id: "code", label: "Build", members: ["dev"], status: "active" }] },
  };
  act(() => root.render(createElement(LegionOverviewTab, {
    client: {} as DashboardClient, canMutate: false, overview, nowMs: Date.parse(now), liveByTaskId: {},
    onRefresh: vi.fn(), onJumpToBoard: vi.fn(), onJumpToMember: vi.fn(), onJumpToTask: vi.fn(), onToast: vi.fn(),
  })));
}

it("settles live progress and workstreams while keeping the recorded plan inspectable", () => {
  render([prompt], "active");
  expect(find(".deck-horizon-btn").textContent).toContain("0/2 done");
  expect(find(".deck-horizon-track .is-running")).toBeTruthy();
  expect(find(".ov-thread-state").textContent).toBe("Moving");
  expect(find(".deck-mini-tag").textContent).toContain("1 waiting for human");

  render([prompt]);
  const horizon = find(".deck-horizon-btn");
  expect(horizon.textContent).toContain("100%");
  expect(horizon.textContent).toContain("Finished");
  expect(container.textContent).not.toMatch(/0\/2|Moving|waiting for human/);
  expect(find(".deck-horizon-track .is-done").style.width).toBe("100%");
  expect(find(".ov-thread-state").textContent).toBe("Finished");
  expect(find(".is-running")).toBeNull();
  act(() => horizon.click());
  expect(horizon.getAttribute("aria-expanded")).toBe("true");
  const steps = [...container.querySelectorAll(".deck-checklist .ov-step-row")];
  expect(steps.map(step => step.querySelector(".ov-step-title")?.textContent)).toEqual(["Compile", "Deploy"]);
  expect(steps[0].textContent).toContain("in progress");
  expect(steps[1].textContent).toContain("pending");
});

it("counts only live deep takeovers, including when filtering workers", () => {
  render([prompt, deep]);
  expect(find(".deck-mini-tag").textContent).toBe("1 waiting for human");
  act(() => find('[title^="Filter by @dev"]').click());
  expect(find(".deck-mini-tag")).toBeNull();
  expect(find(".ov-thread-state").textContent).toBe("Finished");
  act(() => find('[title^="Filter by @ops"]').click());
  expect(find(".deck-mini-tag").textContent).toBe("1 waiting for human");
  expect(find(".deck-horizon-btn").textContent).toContain("100%");
});

it("skips settled notices in both workstream views without changing the Board history", () => {
  const update = {
    seq: 1, author: "dev", legionId: "team", channel: "main", timestamp: now, taskId: prompt.taskId,
    mentions: [], channelMentions: [], citations: [], tags: [], screenshots: [], text: "Compiled the package",
  };
  const notice = {
    ...update, seq: 2, kind: "takeover" as const, text: "@coordinator Task reply is waiting for human input (blocked).",
  };
  const history = [update, notice];
  const before = structuredClone(history);
  render([prompt], "active", history);
  expect(find(".ov-thread-now").textContent).toContain("waiting for human input");
  render([prompt], "finished", history);
  expect(find(".ov-thread-now").textContent).toBe(update.text);
  act(() => find(".ov-thread-head").click());
  expect(find(".ov-thread-body").textContent).toContain(update.text);
  expect(find(".ov-thread-body").textContent).not.toContain("waiting for human input");
  expect(history).toEqual(before);
});

it.each([
  "Waiting for human input",
  "Reply here with the requested answer or confirmation.",
  "Review the checkout first and confirm workspace trust.",
  "Run codex login and sign in to the executor, then retry.",
  "Check the configured executor with marshai doctor.",
])("hides historical DAG prompt activity after finish — %s", text => {
  const update = {
    seq: 1, author: "dev", legionId: "team", channel: "main", timestamp: now, taskId: prompt.taskId,
    mentions: [], channelMentions: [], citations: [], tags: [], screenshots: [], kind: "completion" as const,
    text: "[done] DAG node compile (completed) — Compiled the package",
  };
  const notice = {
    ...update, seq: 2, text: `[checkpoint] @coordinator DAG node deploy (blocked) — ${text}`,
    ...(text.includes("marshai doctor") && { dagEventKey: "completion:reply", mentions: ["coordinator"] }),
  };
  const history = [update, notice];
  const before = structuredClone(history);
  render([prompt], "active", history);
  expect(find(".ov-thread-now").textContent).toContain(text);
  render([prompt], "finished", history);
  expect(find(".ov-thread-now").textContent).toContain("Compiled the package");
  act(() => find(".ov-thread-head").click());
  expect(find(".ov-thread-body").textContent).not.toContain(text);
  expect(history).toEqual(before);
});
