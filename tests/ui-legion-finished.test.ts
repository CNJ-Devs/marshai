// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DashboardClient } from "../ui/src/client";
import { LegionGraphTab } from "../ui/src/components/LegionGraphTab";
import { LegionOverviewTab } from "../ui/src/components/LegionOverviewTab";
import type { LegionHumanIntervention, LegionOutcome, LegionOverview, LegionPlan } from "../ui/src/types";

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

function makeOverview(
  items: LegionHumanIntervention[],
  status: "active" | "finished" = "finished",
  latestMessages: LegionOverview["latestMessages"] = [],
  opts?: { outcome?: LegionOutcome; plan?: LegionPlan | null; progressPct?: number }
): LegionOverview {
  const defaultPlan: LegionPlan = {
    goal: "Release", updatedAt: now, steps: [
      { title: "Compile", status: "in_progress", owner: "dev" },
      { title: "Deploy", status: "pending", owner: "dev" },
    ],
  };
  const plan = opts?.plan === undefined ? defaultPlan : opts.plan;
  return {
    legion: {
      legionId: "team", title: "Team", cwd: "/repo", status,
      ...(opts?.outcome ? { outcome: opts.outcome } : {}),
      maxAutoWakeHops: 1, createdAt: now, updatedAt: now, channels: [],
    },
    members: [
      {
        name: "coordinator", role: "coordinator", status: "waiting", taskIds: [],
        cwd: "/repo", workspaceMode: "inherit", createdAt: now, updatedAt: now,
      },
      ...items.map(({ member, taskId }) => ({
        name: member, role: "worker" as const, status: "waiting_for_human" as const, taskIds: [taskId], lastTaskId: taskId,
        cwd: "/repo", workspaceMode: "branch" as const, createdAt: now, updatedAt: now,
      })),
    ],
    counts: {
      total: items.length, working: 0, waiting: 0, waitingForHuman: items.length,
      stopped: 0, killed: 0, messages: 0, doneCount: 0,
    },
    humanInterventions: items, progressPct: opts?.progressPct ?? 0, latestMessages, stalls: [], recentScreenshots: [],
    plan,
    view: { updatedAt: now, groups: [{ id: "code", label: "Build", members: ["dev"], status: "active" }] },
  };
}

function render(
  items: LegionHumanIntervention[], status: "active" | "finished" = "finished",
  latestMessages: LegionOverview["latestMessages"] = [],
  opts?: { outcome?: LegionOutcome; plan?: LegionPlan | null; progressPct?: number }
) {
  const overview = makeOverview(items, status, latestMessages, opts);
  act(() => root.render(createElement(LegionOverviewTab, {
    client: {} as DashboardClient, canMutate: false, isNarrow: false, overview, nowMs: Date.parse(now), liveByTaskId: {},
    onRefresh: vi.fn(), onJumpToBoard: vi.fn(), onJumpToMember: vi.fn(), onJumpToTask: vi.fn(), onToast: vi.fn(),
  })));
  return overview;
}

it("settles active indicators on finish while reporting truthful plan progress and workstream counts", () => {
  render([prompt], "active");
  expect(find(".deck-horizon-btn").textContent).toContain("0%");
  expect(find(".deck-horizon-btn").textContent).toContain("0/2 done");
  expect(find(".deck-horizon-track .is-running")).toBeTruthy();
  expect(find(".ov-thread-state").textContent).toBe("Moving");
  expect(find(".deck-mini-tag").textContent).toContain("1 waiting for human");

  // Legacy finished record (no outcome) keeps truthful 0% / 0/2 done and renders neutral Finished badge.
  render([prompt]);
  const horizon = find(".deck-horizon-btn");
  expect(horizon.textContent).toContain("0%");
  expect(horizon.textContent).toContain("0/2 done");
  expect(horizon.textContent).toContain("Finished");
  expect(horizon.textContent).not.toContain("100%");
  expect(horizon.querySelector(".chip.subtle")?.textContent).toBe("Finished");
  expect(container.textContent).not.toMatch(/Moving|waiting for human/);
  expect(find(".deck-horizon-track .is-done")).toBeNull();
  expect(find(".is-running")).toBeNull();
  expect(find(".ov-thread-state").textContent).toBe("Incomplete");
  expect(find(".ov-thread-head").textContent).toContain("0/2");
  expect(find(".ov-thread .ov-mbar .is-done")).toBeNull();
  act(() => horizon.click());
  expect(horizon.getAttribute("aria-expanded")).toBe("true");
  const steps = [...container.querySelectorAll(".deck-checklist .ov-step-row")];
  expect(steps.map(step => step.querySelector(".ov-step-title")?.textContent)).toEqual(["Compile", "Deploy"]);
  expect(steps[0].textContent).toContain("in progress");
  expect(steps[1].textContent).toContain("pending");
});

it.each([
  ["completed" as const, "Completed", "ok"],
  ["partial" as const, "Partial", "warn"],
  ["cancelled" as const, "Cancelled", "subtle"],
  [undefined, "Finished", "subtle"],
])("reports truthful 0% / 0/6 done across Overview and Flow tabs for finished outcome=%s", (outcome, label, tone) => {
  const sixStepPlan: LegionPlan = {
    goal: "Ship 6 slices",
    updatedAt: now,
    steps: Array.from({ length: 6 }, (_, i) => ({
      title: `Slice ${i + 1}`,
      status: i === 0 ? "in_progress" : "pending",
      owner: "dev",
    })),
  };
  const overview = render([prompt], "finished", [], { outcome, plan: sixStepPlan, progressPct: 0 });
  const horizon = find(".deck-horizon-btn");
  expect(horizon.textContent).toContain("0%");
  expect(horizon.textContent).toContain("0/6 done");
  expect(horizon.textContent).not.toContain("100%");
  expect(horizon.querySelector(`.chip.${tone}`)?.textContent).toBe(label);
  expect(find(".ov-thread-state").textContent).toBe("Incomplete");
  expect(find(".ov-thread-head").textContent).toContain("0/6");
  expect(find(".attention-bar")).toBeNull();

  // Verify Flow tab (LegionGraphTab) matches Overview 100%.
  act(() => root.render(createElement(LegionGraphTab, {
    overview,
    members: overview.members,
    messages: [],
    liveByTaskId: {},
    onJumpToMember: vi.fn(),
    onJumpToTask: vi.fn(),
    onToast: vi.fn(),
  })));
  const hub = find(".ws-hub-card");
  expect(hub.textContent).toContain("0 of 6 done");
  expect(hub.textContent).not.toContain("working");
  expect(hub.querySelector(`.chip.${tone}`)?.textContent).toBe(label);
  expect(find(".ws-cluster").classList.contains("status-pending")).toBe(true);
  expect(find(".ws-cluster-head").textContent).toContain("0/6");
});

it("marks completed workstreams Done and incomplete workstreams Incomplete on a 3/6 partial Mission", () => {
  const partialPlan: LegionPlan = {
    goal: "Partial Ship",
    updatedAt: now,
    steps: [
      { title: "A1", status: "done", owner: "dev" },
      { title: "A2", status: "done", owner: "dev" },
      { title: "A3", status: "skipped", owner: "dev" },
      { title: "B1", status: "in_progress", owner: "ops" },
      { title: "B2", status: "pending", owner: "ops" },
      { title: "B3", status: "blocked", owner: "ops" },
    ],
  };
  const overview = makeOverview([prompt, deep], "finished", [], {
    outcome: "partial",
    plan: partialPlan,
    progressPct: 50,
  });
  overview.view = {
    updatedAt: now,
    groups: [
      { id: "a", label: "Track A", members: ["dev"], status: "active" },
      { id: "b", label: "Track B", members: ["ops"], status: "active" },
    ],
  };
  act(() => root.render(createElement(LegionOverviewTab, {
    client: {} as DashboardClient, canMutate: false, isNarrow: false, overview, nowMs: Date.parse(now), liveByTaskId: {},
    onRefresh: vi.fn(), onJumpToBoard: vi.fn(), onJumpToMember: vi.fn(), onJumpToTask: vi.fn(), onToast: vi.fn(),
  })));
  expect(find(".deck-horizon-btn").textContent).toContain("50%");
  expect(find(".deck-horizon-btn").textContent).toContain("3/6 done");
  expect(find(".deck-horizon-btn .chip.warn").textContent).toBe("Partial");
  expect(find(".deck-horizon-track .is-done").style.width).toBe("50%");

  const threads = [...container.querySelectorAll<HTMLElement>(".ov-thread")];
  expect(threads).toHaveLength(2);
  expect(threads[0].querySelector(".ov-thread-state")?.textContent).toBe("Done");
  expect(threads[0].querySelector(".ov-thread-head")?.textContent).toContain("3/3");
  expect(threads[1].querySelector(".ov-thread-state")?.textContent).toBe("Incomplete");
  expect(threads[1].querySelector(".ov-thread-head")?.textContent).toContain("0/3");
});

it("displays overview.progressPct cleanly for planless finished completed vs cancelled Missions", () => {
  render([prompt], "finished", [], { outcome: "completed", plan: null, progressPct: 100 });
  expect(find(".deck-horizon-btn").textContent).toContain("100%");
  expect(find(".deck-horizon-btn .chip.ok").textContent).toBe("Completed");
  expect(find(".deck-horizon-frac")).toBeNull();

  render([prompt], "finished", [], { outcome: "cancelled", plan: null, progressPct: 0 });
  expect(find(".deck-horizon-btn").textContent).toContain("0%");
  expect(find(".deck-horizon-btn .chip.subtle").textContent).toBe("Cancelled");
  expect(find(".deck-horizon-track .is-done")).toBeNull();
});

it.each(["cancelled" as const, "partial" as const])(
  "keeps truthful legion plan progress when filtering a settled worker with no owned steps (%s)",
  (outcome) => {
    const unownedSixStepPlan: LegionPlan = {
      goal: "Unowned steps",
      updatedAt: now,
      steps: Array.from({ length: 6 }, (_, i) => ({
        title: `Step ${i + 1}`,
        status: "pending",
      })),
    };
    const overview = makeOverview([], "finished", [], {
      outcome,
      plan: unownedSixStepPlan,
      progressPct: 0,
    });
    overview.members.push({
      name: "dev",
      role: "worker",
      status: "waiting",
      taskIds: ["t1"],
      lastTaskId: "t1",
      cwd: "/repo",
      workspaceMode: "branch",
      createdAt: now,
      updatedAt: now,
    });
    overview.counts = { ...overview.counts, total: 1, waiting: 1, waitingForHuman: 0 };
    act(() => root.render(createElement(LegionOverviewTab, {
      client: {} as DashboardClient, canMutate: false, isNarrow: false, overview, nowMs: Date.parse(now), liveByTaskId: {},
      onRefresh: vi.fn(), onJumpToBoard: vi.fn(), onJumpToMember: vi.fn(), onJumpToTask: vi.fn(), onToast: vi.fn(),
    })));
    expect(find(".deck-horizon-btn").textContent).toContain("0%");
    expect(find(".deck-horizon-btn").textContent).toContain("0/6 done");
    expect(find(".deck-horizon-track .is-done")).toBeNull();
    expect(find(".ov-thread-state").textContent).toBe("Incomplete");
    expect(find(".ov-thread .ov-mbar .is-done")).toBeNull();

    // Clicking @dev (who owns 0 plan steps but ran task t1) must NOT fall back to 1/1 = 100%,
    // must keep .ov-mbar free of green .is-done, and must expand the 6 legion plan steps matching 0/6 done.
    act(() => find('[title^="Filter by @dev"]').click());
    expect(find(".deck-horizon-btn").textContent).toContain("0%");
    expect(find(".deck-horizon-btn").textContent).toContain("0/6 done");
    expect(find(".deck-horizon-btn").textContent).not.toContain("100%");
    expect(find(".deck-horizon-track .is-done")).toBeNull();
    expect(find(".ov-thread-state").textContent).toBe("Incomplete");
    expect(find(".ov-thread .ov-mbar .is-done")).toBeNull();

    act(() => find(".deck-horizon-btn").click());
    const expandedSteps = [...container.querySelectorAll(".deck-checklist .ov-step-row")];
    expect(expandedSteps).toHaveLength(6);
    expect(container.querySelector(".deck-checklist")?.textContent).not.toContain("No recorded steps");

    // Verify Flow tab (LegionGraphTab) maintains parity: pending cluster with 0% bar (never green status-done).
    act(() => root.render(createElement(LegionGraphTab, {
      overview,
      members: overview.members,
      messages: [],
      liveByTaskId: {},
      onJumpToMember: vi.fn(),
      onJumpToTask: vi.fn(),
      onToast: vi.fn(),
    })));
    const cluster = find(".ws-cluster");
    expect(cluster.classList.contains("status-pending")).toBe(true);
    expect(cluster.classList.contains("status-done")).toBe(false);
    expect(find(".ws-cluster-bar i").classList.contains("status-done")).toBe(false);
    expect(find(".ws-cluster-bar i").style.width).toBe("0%");
  }
);

it.each(["cancelled" as const, "partial" as const])(
  "keeps the 99% cap when filtering a settled worker on a planless %s legion",
  (outcome) => {
    const overview = makeOverview([], "finished", [], {
      outcome,
      plan: null,
      progressPct: 99,
    });
    overview.members.push({
      name: "dev",
      role: "worker",
      status: "waiting",
      taskIds: ["t1"],
      lastTaskId: "t1",
      cwd: "/repo",
      workspaceMode: "branch",
      createdAt: now,
      updatedAt: now,
    });
    overview.counts = { ...overview.counts, total: 1, waiting: 1, waitingForHuman: 0 };
    act(() => root.render(createElement(LegionOverviewTab, {
      client: {} as DashboardClient, canMutate: false, isNarrow: false, overview, nowMs: Date.parse(now), liveByTaskId: {},
      onRefresh: vi.fn(), onJumpToBoard: vi.fn(), onJumpToMember: vi.fn(), onJumpToTask: vi.fn(), onToast: vi.fn(),
    })));
    expect(find(".deck-horizon-btn").textContent).toContain("99%");
    expect(find(".deck-horizon-btn").textContent).not.toContain("100%");
    expect(find(".ov-thread-state").textContent).toBe("Incomplete");
    expect(find(".ov-thread .ov-mbar .is-done")).toBeNull();

    act(() => find('[title^="Filter by @dev"]').click());
    expect(find(".deck-horizon-btn").textContent).toContain("99%");
    expect(find(".deck-horizon-btn").textContent).not.toContain("100%");
    expect(find(".ov-thread .ov-mbar .is-done")).toBeNull();

    // Flow cluster also stays status-pending with 0% bar (never green status-done).
    act(() => root.render(createElement(LegionGraphTab, {
      overview,
      members: overview.members,
      messages: [],
      liveByTaskId: {},
      onJumpToMember: vi.fn(),
      onJumpToTask: vi.fn(),
      onToast: vi.fn(),
    })));
    expect(find(".ws-cluster").classList.contains("status-pending")).toBe(true);
    expect(find(".ws-cluster-bar i").style.width).toBe("0%");
  }
);

it("never rounds an incomplete 199/200 plan to 100% in Overview", () => {
  const nearlyDone: LegionPlan = {
    goal: "200 steps",
    updatedAt: now,
    steps: Array.from({ length: 200 }, (_, i) => ({
      title: `Step ${i + 1}`,
      status: i < 199 ? "done" : "pending",
      owner: "dev",
    })),
  };
  render([prompt], "finished", [], { outcome: "partial", plan: nearlyDone, progressPct: 99 });
  const horizon = find(".deck-horizon-btn");
  expect(horizon.textContent).toContain("99%");
  expect(horizon.textContent).toContain("199/200 done");
  expect(horizon.textContent).not.toContain("100%");
  expect(find(".deck-horizon-track .is-done").style.width).toBe("99%");
  expect(find(".ov-thread-state").textContent).toBe("Incomplete");
});

it("counts only live deep takeovers, including when filtering workers", () => {
  render([prompt, deep]);
  expect(find(".deck-mini-tag").textContent).toBe("1 waiting for human");
  act(() => find('[title^="Filter by @dev"]').click());
  expect(find(".deck-mini-tag")).toBeNull();
  expect(find(".ov-thread-state").textContent).toBe("Incomplete");
  expect(find(".deck-horizon-btn").textContent).toContain("0%");
  act(() => find('[title^="Filter by @ops"]').click());
  expect(find(".deck-mini-tag").textContent).toBe("1 waiting for human");
  expect(find(".deck-horizon-btn").textContent).toContain("0%");
  expect(find(".deck-horizon-btn").textContent).toContain("Finished");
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
