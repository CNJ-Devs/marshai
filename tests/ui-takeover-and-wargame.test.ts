// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { App as McpApp } from "@modelcontextprotocol/ext-apps";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDashboardClient, type DashboardClient } from "../ui/src/client";
import { LegionView } from "../ui/src/components/LegionView";
import { TaskDetail } from "../ui/src/components/TaskDetail";
import type {
  DashboardTaskItem, LegionActionRequest, LegionHumanIntervention, LegionMember, LegionOverview,
  WargameMatrixRow, WargameVerdict,
} from "../ui/src/types";
import * as utils from "../ui/src/utils";

let root: Root;
let container: HTMLDivElement;
const now = "2026-12-29T10:00:00Z";
const find = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function button(label: string, scope = "button") {
  const result = [...container.querySelectorAll<HTMLButtonElement>(scope)].find((node) =>
    (node.role === "tab" ? node.firstElementChild : node)?.textContent?.trim() === label
  );
  expect(result, label).toBeDefined();
  return result!;
}

async function click(label: string | HTMLElement) {
  await act(async () => (typeof label === "string" ? button(label) : label).click());
}

async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function poll() {
  await act(async () => { vi.advanceTimersByTime(4000); });
}

const reply: LegionHumanIntervention = {
  member: "dev", taskId: "reply-task", tier: "inline_reply", status: "waiting_for_human",
  reasonCode: "blocked", reason: "Which branch?", remediation: { message: "Reply with a branch." },
  cwd: "/repo", activeTakeover: true, updatedAt: now,
};
const auth: LegionHumanIntervention = {
  ...reply, member: "qa", taskId: "auth-task", tier: "lightweight_auth_trust", reasonCode: "needs_auth",
  reason: "Sign in first", remediation: { message: "Authenticate locally.", command: "codex login" },
};
const deep: LegionHumanIntervention = {
  ...reply, member: "ops", taskId: "deep-task", tier: "deep_takeover", reasonCode: "human_takeover",
  reason: "Edit the settings", remediation: { message: "Review edits.", command: "marshai takeover resume deep-task" },
  worktreePath: "/repo/checkout", editorUrl: "vscode://file/repo/checkout",
};

function worker(name: string, status: LegionMember["status"], id: string): LegionMember {
  return {
    name, status, role: "worker", cwd: "/repo", workspaceMode: "branch", taskIds: [id],
    lastTaskId: id, currentTaskId: status === "working" ? id : undefined, createdAt: now, updatedAt: now,
  };
}

function mission(items: LegionHumanIntervention[] = [reply, auth, deep]): LegionOverview {
  return {
    legion: {
      legionId: "team", kind: "mission", title: "Team", cwd: "/repo", status: "active", maxAutoWakeHops: 1,
      createdAt: now, updatedAt: now, channels: [{ name: "main", createdAt: now, members: [] }],
    },
    counts: {
      total: items.length, working: 0, waiting: 0, waitingForHuman: items.length, stopped: 0,
      killed: 0, messages: 0, doneCount: 0,
    },
    members: items.map(({ member, taskId }) => worker(member, "waiting_for_human", taskId)),
    humanInterventions: items, progressPct: 0, plan: null, view: null, latestMessages: [], stalls: [], recentScreenshots: [],
  };
}

function replyTask(): DashboardTaskItem {
  return {
    task_id: reply.taskId, kind: "run", status: "completed", title: "Choose a branch", executor: "codex",
    adapter: "codex", cwd: "/repo", cwd_name: "repo", created_at: now, updated_at: now, resume_children_count: 0,
    worktree: false, worktree_path: null, blockers_count: 1, changed_files_count: 0, has_raw_output: false,
    log_path: "/repo/output.log", log_bytes: 0, last_activity_at: null, liveness: "terminal",
    is_active: false, cancellable: false,
    human_intervention: {
      tier: reply.tier, reason_code: reply.reasonCode, reason: reply.reason,
      remediation: reply.remediation, active_takeover: true,
    },
  };
}

function harness(overview: LegionOverview, mutable = true) {
  const { legion, counts } = overview;
  const client = {
    capabilities: {
      canMutateLegions: mutable, canOpenExternalLink: true, canOpenFileInPane: true, canUpdateModelContext: false,
    },
    listLegions: vi.fn(async () => ({
      can_mutate_legions: mutable,
      legions: [{
        legion_id: legion.legionId, title: legion.title, kind: legion.kind, status: legion.status, counts,
        waiting_for_human_count: counts.waitingForHuman, updated_at: now, progress_pct: 0,
      }],
    })),
    getLegionOverview: vi.fn(async () => structuredClone(overview)),
    getLegionBoard: vi.fn(async () => ({ channels: legion.channels, messages: [] })),
    getExecutors: async () => ({ executors: [], default_executor: "" }),
    getLegionRaw: vi.fn(async (legion_id: string, file: string) => ({
      legion_id, file, exists: true, content: `raw ${file}`, bytes: 8, truncated: false,
    })),
    runLegionAction: vi.fn<DashboardClient["runLegionAction"]>(async () => ({ ok: true })),
    openFileInPane: vi.fn(async () => false),
    openExternalLink: vi.fn(async () => false),
    attachContextToChat: vi.fn(async () => true),
    startBackgroundConversation: vi.fn(),
  };
  const onToast = vi.fn();
  const onJumpToTask = vi.fn();
  const render = async (refreshTick = 0) => {
    await act(async () => root.render(createElement(LegionView, {
      client: client as unknown as DashboardClient, isNarrow: true, nowMs: Date.parse(now),
      liveByTaskId: {}, onJumpToTask, onToast, refreshTick,
    })));
  };
  return { client, render, onToast, onJumpToTask };
}

function taskHarness(overview: LegionOverview) {
  const { client, onToast } = harness(overview);
  const task = replyTask();
  const onTaskChanged = vi.fn();
  const getTaskDetail = vi.fn(async () => ({
    task: structuredClone(task), lineage: { parent: null, children: [] },
  }));
  const taskClient = {
    ...client, getTaskDetail,
    getTaskDiff: async () => ({ available: false, error: "Unavailable" }),
  } as unknown as DashboardClient;
  const render = async (listed = true) => {
    await act(async () => root.render(createElement(TaskDetail, {
      client: taskClient, taskId: task.task_id, taskSummary: listed ? structuredClone(task) : null,
      isNarrow: false, nowMs: Date.parse(now), onToast, onTaskChanged, onBack: vi.fn(), onSelectTask: vi.fn(),
    })));
  };
  return { client, task, render, getTaskDetail, onTaskChanged, onToast };
}

function trigger(label: string) {
  const el = [...container.querySelectorAll<HTMLButtonElement>(".intervention-trigger")]
    .find((node) => node.textContent?.includes(label));
  expect(el, label).toBeDefined();
  return el!;
}

describe("Inline human intervention", () => {
  it("keeps the Board, scroll, focused composer and reply draft intact across polling", async () => {
    const overview = mission([]);
    const { client, render } = harness(overview);
    await render();
    await click("Board");
    const composer = find<HTMLTextAreaElement>(".board-composer textarea");
    const feed = find(".board-feed");
    await type(composer, "Board draft");
    await act(async () => { vi.advanceTimersByTime(20); });
    composer.focus();
    feed.scrollTop = 57;
    const focus = vi.spyOn(window, "focus");
    overview.humanInterventions = [reply, auth, deep];
    await poll();
    expect(document.activeElement).toBe(composer);
    expect(composer.value).toBe("Board draft");
    expect(find(".board-feed")).toBe(feed);
    expect(feed.scrollTop).toBe(57);
    expect(container.querySelectorAll(".intervention-trigger")).toHaveLength(3);
    expect(find(".intervention-banner").textContent).toContain("Which branch?");
    expect(find(".intervention-drawer")).toBeNull();
    await click(trigger("Reply needed"));
    expect(button("Send & Resume").disabled).toBe(true);
    const input = find<HTMLInputElement>(".intervention-drawer input");
    input.focus();
    await type(input, "  use main  ");
    await poll();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("  use main  ");
    expect(focus).not.toHaveBeenCalled();
    expect(find('[role="dialog"], .modal-backdrop')).toBeNull();
    await click("Send & Resume");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "dev", instruction: "use main",
    });
    overview.humanInterventions = [];
    await poll();
    expect(find(".intervention-banner")).toBeNull();
    expect(find(".sw-utab.active").textContent).toContain("Board");
    expect(find(".board-composer textarea")).toBe(composer);
    expect(feed.scrollTop).toBe(57);
  });

  it("copies the auth command and resumes without fabricating an instruction", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render } = harness(mission());
    await render();
    await click(trigger("Auth or trust"));
    expect(find(".intervention-code").textContent).toBe("codex login");
    await click("Copy command");
    expect(copy).toHaveBeenCalledExactlyOnceWith("codex login");
    await click("Done — Resume");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "qa",
    });
  });

  it("uses the checkout, then the editor link, then copy, and keeps a failed handoff editable", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render, onToast } = harness(mission());
    await render();
    await click(trigger("Human takeover"));
    expect(find(".intervention-code").textContent).toBe(deep.worktreePath);
    client.openFileInPane.mockResolvedValueOnce(true);
    await click("Open checkout");
    expect(client.openFileInPane).toHaveBeenCalledWith(deep.worktreePath);
    expect(client.openExternalLink).not.toHaveBeenCalled();
    client.openExternalLink.mockResolvedValueOnce(true);
    await click("Open checkout");
    expect(client.openExternalLink).toHaveBeenCalledWith(deep.editorUrl);
    expect(copy).not.toHaveBeenCalled();
    await click("Open checkout");
    expect(copy).toHaveBeenCalledWith(deep.worktreePath);
    const note = find<HTMLInputElement>(".intervention-drawer input");
    await type(note, "Inspect my edits");
    client.runLegionAction.mockRejectedValueOnce(new Error("Handoff failed"));
    await click("Resume & Continue");
    expect(onToast).toHaveBeenCalledWith("Handoff failed", "error");
    expect(note.value).toBe("Inspect my edits");
    await click("Resume & Continue");
    expect(client.runLegionAction).toHaveBeenLastCalledWith({
      action: "resume_takeover", legion_id: "team", name: "ops", instruction: "Inspect my edits",
    });
  });

  it("copies the displayed checkout instead of opening an unrelated editor target", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render } = harness(mission([{ ...deep, editorUrl: "vscode://file/other/project" }]));
    await render();
    await click(trigger("Human takeover"));
    await click("Open checkout");
    expect(client.openExternalLink).not.toHaveBeenCalled();
    expect(copy).toHaveBeenCalledWith(deep.worktreePath);
  });

  it.each([reply, auth, deep])("releases $tier without sending a draft or launching another run", async (item) => {
    const { client, render } = harness(mission([item]));
    await render();
    await click(trigger(`@${item.member}`));
    const input = find<HTMLInputElement>(".intervention-drawer input");
    if (input) await type(input, "unsent draft");
    await click(item === deep ? "Release Lease" : "Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: item.member, continue_run: false,
    });
  });

  it("limits read-only drawers to command and checkout helpers", async () => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render } = harness(mission([reply, auth, { ...deep, worktreePath: undefined, editorUrl: "javascript:bad" }]), false);
    await render();
    await click(trigger("Reply needed"));
    await type(find(".intervention-drawer input"), "use trunk");
    await click("Copy reply command");
    expect(copy).toHaveBeenCalledWith(expect.stringMatching(/resume_takeover.*team.*dev.*use trunk/));
    await click(trigger("Auth or trust"));
    await click("Copy command");
    expect(copy).toHaveBeenCalledWith("codex login");
    await click(trigger("Human takeover"));
    await click("Open checkout");
    expect(client.openExternalLink).not.toHaveBeenCalled();
    expect(copy).toHaveBeenCalledWith("/repo");
    expect(find(".intervention-banner").textContent).not.toMatch(/Release|Resume & Continue|Send & Resume|Done — Resume/);
    await click("Members");
    expect(find(".legion-members-pane").textContent).not.toMatch(/Take Over|Steer|Resume/);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it("offers only the first release when a member has more than one active takeover", async () => {
    const overview = mission([reply]);
    overview.humanInterventions!.push({ ...deep, member: "dev" });
    const { client, render } = harness(overview);
    await render();
    await click(trigger("Human takeover"));
    expect(find(".intervention-drawer").textContent).not.toContain("Release Lease");
    expect(find(".intervention-drawer").textContent).not.toContain("Resume & Continue");
    await click(trigger("Reply needed"));
    expect(find(".intervention-drawer input")).toBeNull();
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "dev", continue_run: false,
    });
  });

  it.each(["Send & Resume", "Release"])("does not %s a replacement takeover between polls", async (action) => {
    const overview = mission([reply]);
    const { client, render, onToast } = harness(overview);
    await render();
    await click(trigger("Reply needed"));
    await type(find(".intervention-drawer input"), "only for this task");
    overview.humanInterventions = [{ ...reply, taskId: "another-task", reason: "New question" }];
    await click(action);
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(trigger("New question").getAttribute("aria-expanded")).toBe("false");
  });

  it("matches a task-only intervention to its active mission and preserves the selected task tab", async () => {
    const { client, task, render, onTaskChanged } = taskHarness(mission());
    await render();
    await click("Git Diff");
    expect(client.listLegions).not.toHaveBeenCalled();
    await click(trigger("Reply needed"));
    await type(find(".intervention-drawer input"), "Use main");
    client.runLegionAction.mockImplementationOnce(async () => {
      delete task.human_intervention;
      return { ok: true };
    });
    await click("Send & Resume");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: reply.member, instruction: "Use main",
    });
    expect(onTaskChanged).toHaveBeenCalledOnce();
    expect(find(".detail-tabs .active").textContent).toContain("Git Diff");
    expect(find(".intervention-banner")).toBeNull();
  });

  it.each([true, false])("keeps an unmatched task copy-only (active takeover=%s)", async (active) => {
    const { client, task, render } = taskHarness(mission([auth]));
    task.human_intervention!.active_takeover = active;
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    await render();
    await click(trigger("Reply needed"));
    expect(client.listLegions).toHaveBeenCalledTimes(active ? 1 : 0);
    await type(find(".intervention-drawer input"), "It's ready");
    await click("Copy reply command");
    expect(copy).toHaveBeenCalledWith(active
      ? "marshai takeover resume reply-task -- 'It'\\''s ready'"
      : `marshai_resume({"task_id":"reply-task","prompt":"It's ready"})`);
    expect(find(".intervention-drawer").textContent).not.toMatch(/Release|Send & Resume/);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it("resolves historical holds even if the member no longer contributes to the waiting count", async () => {
    const overview = mission([reply]);
    overview.counts.waitingForHuman = 0;
    overview.members[0]!.status = "waiting";
    const { render, client } = taskHarness(overview);
    await render();
    await click(trigger("Reply needed"));
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: reply.member, continue_run: false,
    });
  });

  it("shows the current mission question when the task preview predates expansion", async () => {
    const overview = mission([reply]);
    const { render, client, task } = taskHarness(overview);
    await render();
    const cached = trigger("Which branch?");
    overview.humanInterventions = [{
      ...reply, updatedAt: "2026-12-29T11:15:00Z", reason: "Which package?",
      remediation: { message: "Reply with a package name." },
    }];
    await click(cached);
    const panel = find(".intervention-banner");
    expect(panel.textContent).toContain("Which package?");
    expect(panel.textContent).toContain("Reply with a package name.");
    expect(panel.textContent).not.toMatch(/Which branch|Reply with a branch/);
    const field = find<HTMLInputElement>(".intervention-drawer input");
    await type(field, "app-core");
    field.focus();
    task.human_intervention!.reason = "Which package?";
    await render();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("app-core");
    await click("Send & Resume");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: "dev", instruction: "app-core",
    });
  });

  it("refreshes an open task drawer when a new question arrives through the task list", async () => {
    const overview = mission([reply]);
    const { render, task } = taskHarness(overview);
    await render();
    await click(trigger("Reply needed"));
    await type(find(".intervention-drawer input"), "Answer for the first hold");
    task.human_intervention!.reason = "Which package?";
    overview.humanInterventions = [{ ...reply, updatedAt: "2026-12-29T11:15:00Z", reason: "Which package?" }];
    await render();
    expect(find(".intervention-drawer").textContent).toContain("Which package?");
    expect(find<HTMLInputElement>(".intervention-drawer input").value).toBe("");
    expect(button("Send & Resume").disabled).toBe(true);
  });

  it("uses the resolved tier, checkout and handoff controls together after a takeover escalates", async () => {
    const overview = mission([reply]);
    const { render, client } = taskHarness(overview);
    await render();
    overview.humanInterventions = [{
      ...deep, taskId: reply.taskId, member: reply.member, updatedAt: "2026-12-29T11:15:00Z",
    }];
    await click(trigger("Reply needed"));
    expect(find(".intervention-banner").textContent).toMatch(/Human takeover.*Edit the settings.*Resume & Continue/);
    expect(find(".intervention-banner").textContent).not.toMatch(/Reply needed|Which branch|Send & Resume/);
    expect(find(".intervention-code").textContent).toBe(deep.worktreePath);
    client.openFileInPane.mockResolvedValueOnce(true);
    await click("Open checkout");
    expect(client.openFileInPane).toHaveBeenCalledWith(deep.worktreePath);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it.each(["listLegions", "getLegionOverview"] as const)("reports %s failure and retries without suggesting a standalone resume", async (call) => {
    const { render, client } = taskHarness(mission([reply]));
    client[call].mockRejectedValueOnce(new Error("Disconnected"));
    await render();
    await click(trigger("Reply needed"));
    expect(find(".intervention-drawer").textContent).toContain("Could not check mission membership");
    expect(find(".intervention-drawer").textContent).not.toMatch(/Copy reply command|Release/);
    await click("Retry");
    expect(button("Release").disabled).toBe(false);
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it.each(["mission", "task"])("binds the %s draft and preflight to one takeover of the same task", async (screen) => {
    const overview = mission([{ ...reply, updatedAt: "2026-12-29T10:01:00Z" }]);
    const { client, render, onToast } = screen === "task" ? taskHarness(overview) : harness(overview);
    await render();
    await click(trigger("Reply needed"));
    await type(find(".intervention-drawer input"), "Earlier answer");
    overview.humanInterventions![0]!.updatedAt = "2026-12-29T10:02:00Z";
    await click("Send & Resume");
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(find<HTMLInputElement>(".intervention-drawer input").value).toBe("");
    await click("Release");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "resume_takeover", legion_id: "team", name: reply.member, continue_run: false,
    });
  });

  it("discards a draft when polling finds a fresh hold with the same task and tier", async () => {
    const overview = mission([reply]);
    const { render } = harness(overview);
    await render();
    await click(trigger("Reply needed"));
    await type(find(".intervention-drawer input"), "Earlier answer");
    overview.humanInterventions = [{ ...reply, updatedAt: "2026-12-29T11:02:00Z" }];
    await poll();
    expect(find<HTMLInputElement>(".intervention-drawer input").value).toBe("");
    expect(button("Send & Resume").disabled).toBe(true);
  });

  it("only checks for new takeovers on an off-list terminal task while visible", async () => {
    const { task, render, getTaskDetail } = taskHarness(mission());
    delete task.human_intervention;
    await render(false);
    await click("Git Diff");
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    task.human_intervention = replyTask().human_intervention;
    await act(async () => { vi.advanceTimersByTime(15000); });
    expect(getTaskDetail).toHaveBeenCalledTimes(1);
    visible.mockReturnValue("visible");
    await act(async () => { vi.advanceTimersByTime(15000); });
    expect(getTaskDetail).toHaveBeenCalledTimes(2);
    expect(trigger("Reply needed").getAttribute("aria-expanded")).toBe("false");
    expect(find(".detail-tabs .active").textContent).toContain("Git Diff");
  });

  it("uses a fresh listed intervention while a failed detail refresh retries", async () => {
    const { task, render, getTaskDetail } = taskHarness(mission());
    delete task.human_intervention;
    await render();
    getTaskDetail.mockRejectedValueOnce(new Error("Disconnected"));
    task.human_intervention = replyTask().human_intervention;
    await render();
    expect(trigger("Reply needed").getAttribute("aria-expanded")).toBe("false");
    expect(find(".detail-body").textContent).toContain("Disconnected");
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(getTaskDetail).toHaveBeenCalledTimes(3);
    expect(find(".detail-body").textContent).not.toContain("Disconnected");
    expect(find(".intervention-banner")).toBeTruthy();
  });
});

const base = "a1b2c3d4".repeat(5);

function game(): LegionOverview {
  const overview = mission([]);
  overview.legion.kind = "wargame";
  overview.members = [{ ...worker("cand-1", "waiting", "t1"), role: "candidate" }];
  const first: WargameMatrixRow = {
    candidate: "cand-1", task_id: "t1", status: "completed", result: { status: "partial" },
    duration_ms: 41500, tokens_used: 5400, quota_hit: true, commands_run: { total: 5, passed: 4, failed: 1 },
    files_changed: 3, dirty_files: 2, insertions: 21, deletions: 6, changed_files_count: 8, summary: "Updated the parser.",
  };
  const second: WargameMatrixRow = {
    candidate: "cand-2", task_id: null, status: "queued", result: null, duration_ms: null, tokens_used: null,
    quota_hit: false, commands_run: { total: 0, passed: 0, failed: 0 }, files_changed: null, dirty_files: null,
    insertions: null, deletions: null, changed_files_count: 0, summary: null,
  };
  overview.wargame = {
    base_commit: base, max_concurrency: 3, judge: true, verdict: null,
    matrix: { legion_id: "team", base_commit: base, rows: [first, second] },
  };
  return overview;
}

function verdict(): WargameVerdict {
  return {
    verdict_id: "decision", legion_id: "team", base_commit: base, created_at: now, snapshot_digest: "digest",
    panel_size: 1, consensus: "single", same_family_judge: true, verification_executed: false,
    winner: "cand-1", stale_snapshot: true, rankings: [{ candidate: "cand-1", votes: 1, score: 88.5 }],
    judges: [{
      judge_executor: "reviewer", model: "model-a", adapter: "codex", same_family_judge: true,
      task_id: "judge-task", verification_executed: false, verification_note: "No commands recorded.",
      blind_order: [], winner: "cand-1", rationale: "Simpler implementation.",
      ranking: [{ candidate: "cand-1", score: 88.5, strengths: ["Clear tests"], risks: ["New dependency"] }],
    }],
  };
}

describe("Wargame matrix and verdict", () => {
  it("renders observed metrics separately from missing facts, links the task and requests blind judging", async () => {
    const { render, client, onJumpToTask } = harness(game());
    await render();
    expect(find(".legion-ov-scroll .legion-col").firstElementChild).toBe(find(".wargame-matrix"));
    expect(container.querySelectorAll(".sw-utab")).toHaveLength(5);
    expect(find(".matrix-heading").textContent).toMatch(/2 candidates.*a1b2c3d4.*Max concurrency 3/);
    const first = find('.candidate-row[aria-label="cand-1"]');
    expect(first.textContent).toMatch(/completed.*Result · partial.*Quota hit/);
    expect(first.textContent).toMatch(/3 files.*\+21.*-6.*2 dirty.*4\/5.*41s.*5.4k.*Updated the parser/);
    expect(first.querySelector(".commands-failed")?.textContent).toBe("4/5");
    const queued = find('.candidate-row[aria-label="cand-2"]');
    expect(queued.textContent).toContain("queued");
    expect(queued.querySelector("dd")?.textContent).toBe("—");
    expect(queued.textContent).not.toMatch(/0 dirty|0 files|Revise|Quota hit/);
    expect(queued.querySelector(".candidate-task")).toBeNull();
    await click(find(".candidate-task"));
    expect(onJumpToTask).toHaveBeenCalledExactlyOnceWith("t1");
    await click("Run Blind Judge");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({ action: "wargame_judge", legion_id: "team" });
  });

  it("reports stale, static, same-family results, per-judge evidence and a split with no winner", async () => {
    const overview = game();
    const decision = verdict();
    overview.wargame!.verdict = decision;
    const { client, render } = harness(overview);
    await render();
    const panel = () => find(".wargame-verdict");
    const badges = () => [...panel().querySelectorAll(":scope > .inline-action-row .chip")].map((el) => el.textContent?.trim());
    expect(panel().textContent).toMatch(/Winner · cand-1.*single.*1 judge/);
    expect(badges()).toEqual(expect.arrayContaining(["Stale snapshot", "Same-family judge", "Static review only"]));
    expect(panel().querySelector(".verdict-ranking")?.textContent).toContain("cand-1 · 88.5 pts · 1 vote");
    const details = find<HTMLDetailsElement>(".judge-details");
    expect(details.open).toBe(false);
    await click(find(".judge-details summary"));
    expect(details.open).toBe(true);
    expect(details.textContent).toMatch(/reviewer.*model-a.*No commands recorded.*Simpler implementation.*Clear tests.*New dependency/);
    await poll();
    expect(find<HTMLDetailsElement>(".judge-details").open).toBe(true);
    await click("Re-judge");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({ action: "wargame_judge", legion_id: "team" });
    Object.assign(decision, {
      verdict_id: "new", verification_executed: true, stale_snapshot: false, same_family_judge: false,
      consensus: "split", panel_size: 2, winner: null,
    });
    decision.judges[0]!.same_family_judge = false;
    decision.judges.push({
      ...decision.judges[0]!, task_id: "judge-2", winner: null, verification_executed: true,
      verification_note: "Commands recorded.",
    });
    await poll();
    expect(panel().textContent).toMatch(/No winner.*split.*2 judges/);
    expect(badges()).toEqual(["split", "Verified"]);
    expect(panel().textContent).not.toMatch(/Same-family judge|Stale snapshot|Winner ·/);
  });

  it("resubmits private feedback after a failed revision and never sends a stale draft to a replacement task", async () => {
    const overview = game();
    const { client, render, onToast } = harness(overview);
    await render();
    await click("Revise");
    expect(button("Send feedback").disabled).toBe(true);
    const input = find<HTMLInputElement>(".revision-drawer input");
    await type(input, "  Cover empty input  ");
    await poll();
    expect(find(".revision-drawer input")).toBe(input);
    client.runLegionAction.mockRejectedValueOnce(new Error("Requires confirmation via marshai_wargame."));
    await click("Send feedback");
    expect(onToast).toHaveBeenCalledWith("Requires confirmation via marshai_wargame.", "error");
    expect(input.value).toBe("  Cover empty input  ");
    await click("Send feedback");
    expect(client.runLegionAction).toHaveBeenLastCalledWith({
      action: "wargame_revise", legion_id: "team", candidate: "cand-1", feedback: "Cover empty input",
    });
    expect(find(".revision-drawer")).toBeNull();
    await click("Revise");
    await type(find(".revision-drawer input"), "old draft");
    overview.wargame!.matrix.rows[0]!.task_id = "new-task";
    await click("Send feedback");
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(find(".revision-drawer")).toBeNull();
    expect(client.runLegionAction).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("only attaches or copies confirmation prompts (attach=%s)", async (attach) => {
    const copy = vi.spyOn(utils, "copyText").mockResolvedValue(true);
    const { client, render } = harness(game(), attach);
    client.capabilities.canUpdateModelContext = attach;
    await render();
    if (!attach) expect(find(".wargame-matrix").textContent).not.toMatch(/Run Blind Judge|Revise/);
    const buttons = '.candidate-row[aria-label="cand-1"] button';
    await click(button("Promote", buttons));
    client.attachContextToChat.mockRejectedValueOnce(new Error("Host disconnected"));
    await click(button("Dismiss", buttons));
    const promote = expect.stringMatching(/marshai_wargame promote.*cand-1.*team.*t1.*explicit confirmation.*merging or pushing/);
    if (attach) expect(client.attachContextToChat).toHaveBeenCalledWith("Promote cand-1", promote);
    else expect(copy).toHaveBeenCalledWith(promote);
    expect(copy).toHaveBeenLastCalledWith(expect.stringMatching(/marshai_wargame dismiss.*cand-1.*team.*explicit confirmation.*Never force/));
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(client.startBackgroundConversation).not.toHaveBeenCalled();
    expect(find('[role="dialog"]')).toBeNull();
  });

  it("does not claim a skipped or disabled judge ran", async () => {
    const overview = game();
    const { client, render, onToast } = harness(overview);
    await render();
    client.runLegionAction.mockResolvedValueOnce({ ok: true, skipped: true, reason: "Judging disabled" });
    await click("Run Blind Judge");
    expect(onToast).toHaveBeenCalledExactlyOnceWith("Judging disabled", "info");
    overview.wargame!.judge = false;
    await poll();
    expect(button("Run Blind Judge").disabled).toBe(true);
    expect(find(".wargame-verdict")).toBeNull();
  });
});

describe("Mission roster and raw inspection", () => {
  it("scrolls only the intervention strip to reveal a selected member’s drawer", async () => {
    const { render } = harness(mission());
    await render();
    await click("Members");
    const roster = find(".legion-members-pane");
    const banner = find(".intervention-banner");
    const row = trigger("Human takeover").parentElement!;
    roster.scrollTop = 81;
    vi.spyOn(banner, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 30, 320, 90));
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 165, 320, 85));
    const ops = [...container.querySelectorAll<HTMLElement>(".mrow")].find((r) => r.textContent?.includes("@ops"))!;
    await click([...ops.querySelectorAll("button")].find((b) => b.textContent === "Resume")!);
    expect(banner.scrollTop).toBe(135);
    expect(roster.scrollTop).toBe(81);
    expect(find(".sw-utab.active").textContent).toContain("Members");
    await poll();
    expect(banner.scrollTop).toBe(135);
  });

  it("does not take over a new hold that arrived before the member status changed", async () => {
    const overview = mission([]);
    overview.members = [worker(reply.member, "waiting", reply.taskId)];
    const { render, client } = harness(overview);
    await render();
    await click("Members");
    overview.humanInterventions = [reply];
    await click("Take Over");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    await click("Resume");
    expect(trigger("Reply needed").getAttribute("aria-expanded")).toBe("true");
  });

  it("does not resume an unseen hold from the member status alone", async () => {
    const overview = mission([reply]);
    overview.humanInterventions = [];
    const { render, client } = harness(overview);
    await render();
    await click("Members");
    expect(button("Resume").disabled).toBe(true);
    overview.humanInterventions = [reply];
    await poll();
    await click("Resume");
    expect(trigger("Reply needed").getAttribute("aria-expanded")).toBe("true");
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it.each(["Take Over", "Steer"])("rejects %s when a new task starts between polls", async (action) => {
    const overview = mission([]);
    overview.members = [worker("build", "working", "first")];
    const { client, render, onToast } = harness(overview);
    await render();
    await click("Members");
    if (action === "Steer") {
      await click("Steer");
      await type(find(".steer-drawer input"), "First task only");
    }
    overview.members = [worker("build", "working", "second")];
    await click(action === "Steer" ? "Send instruction" : "Take Over");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining("task changed"), "info");
    expect(find(".steer-drawer")).toBeNull();
  });

  it("shows human waits, opens their inline drawer, and steers or takes over a running worker", async () => {
    const overview = mission([reply]);
    overview.members.push(worker("build", "working", "running-job"));
    const { client, render } = harness(overview);
    await render();
    expect(find(".legion-card .chip.warn").textContent).toContain("1");
    expect(find(".deck-horizon-btn").textContent).toContain("1 waiting for human");
    await click("Members");
    expect(find(".mrow.status-waiting_for_human").textContent).toContain("waiting for human");
    await click("Resume");
    expect(trigger("Reply needed").getAttribute("aria-expanded")).toBe("true");
    expect(client.runLegionAction).not.toHaveBeenCalled();
    await click("Steer");
    expect(button("Send instruction").disabled).toBe(true);
    await type(find(".steer-drawer input"), "  Run the tests  ");
    await click("Send instruction");
    expect(client.runLegionAction).toHaveBeenCalledExactlyOnceWith({
      action: "steer", legion_id: "team", name: "build", instruction: "Run the tests",
    });
    await click("Take Over");
    expect(client.runLegionAction).toHaveBeenLastCalledWith({ action: "take_over", legion_id: "team", name: "build" });
    expect(find(".sw-utab.active").textContent).toContain("Members");
    expect(find(".modal-backdrop")).toBeNull();
    await click("Raw");
    await click("dag.json");
    expect(client.getLegionRaw).toHaveBeenLastCalledWith("team", "dag");
    expect(find(".legion-raw-pre").textContent).toBe("raw dag");
  });

  it("keeps mission actions away from candidates and prioritizes Wargame raw files", async () => {
    const { client, render } = harness(game());
    await render();
    await click("Members");
    expect(find(".legion-members-pane").textContent).not.toMatch(/Take Over|Steer|Resume|Add Worker|Kill|Model/);
    await click("Raw");
    expect(find(".raw-files button.active").textContent).toBe("wargame.json");
    expect(client.getLegionRaw).toHaveBeenCalledWith("team", "wargame");
    await click("verdict.json");
    expect(client.getLegionRaw).toHaveBeenLastCalledWith("team", "verdict");
    expect(find(".legion-raw-pre").textContent).toBe("raw verdict");
    expect(client.runLegionAction).not.toHaveBeenCalled();
  });

  it("uses the compact height tokens for the banner, roster, matrix and feedback controls", async () => {
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = readFileSync("ui/src/styles.css", "utf8");
    try {
      const { render } = harness(mission([reply]));
      await render();
      await click("Members");
      await click("Resume");
      expect(getComputedStyle(trigger("Reply needed")).height).toBe("30px");
      for (const control of [button("Resume"), button("Send & Resume"), find(".intervention-drawer input")]) {
        expect(getComputedStyle(control).height).toBe("26px");
      }
      await click("Overview");
      await harness(game()).render();
      await click("Revise");
      for (const control of [button("Run Blind Judge"), button("Revise"), find(".revision-drawer input")]) {
        expect(getComputedStyle(control).height).toBe("26px");
      }
    } finally {
      style.remove();
    }
  });
});

const actions: LegionActionRequest[] = [
  { action: "take_over", legion_id: "team", name: "dev", tier: "lightweight_auth_trust", reason: "Sign in" },
  { action: "resume_takeover", legion_id: "team", name: "dev", continue_run: false, wait_ms: 0, timeout_ms: 0 },
  { action: "steer", legion_id: "team", name: "dev", instruction: "Try again", wait_ms: 0, timeout_ms: 8000 },
  {
    action: "wargame_judge", legion_id: "team", judges: ["codex", { executor: "claude", model: "review" }],
    judge_executor: "custom", instructions: "Check edge cases", wait_ms: 0, timeout_ms: 4000,
  },
  { action: "wargame_revise", legion_id: "team", candidate: "cand-1", feedback: "Test the parser" },
];

it.each(["http", "mcp", "openai"])("forwards all control fields and raw names through %s", async (mode) => {
  const requests: unknown[] = [];
  const files: unknown[] = [];
  if (mode === "http") {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url === "/api/legions/action" && init.method === "POST") requests.push(JSON.parse(String(init.body)));
      if (url.startsWith("/api/legions/team/raw?")) files.push(new URL(url, "http://localhost").searchParams.get("file"));
      return { ok: true, json: async () => ({ ok: true }) };
    }));
  } else {
    const record = (name: string, args?: Record<string, unknown>) => {
      if (name === "marshai_app_legion_action") requests.push(args);
      if (name === "marshai_app_legion_raw" && args?.legion_id === "team") files.push(args.file);
      return { structuredContent: { ok: true }, content: [] };
    };
    if (mode === "mcp") {
      vi.spyOn(window, "parent", "get").mockReturnValue({} as Window);
      vi.spyOn(McpApp.prototype, "connect").mockResolvedValue(undefined);
      vi.spyOn(McpApp.prototype, "callServerTool").mockImplementation(async (req) => record(req.name, req.arguments));
    } else {
      vi.stubGlobal("openai", { callTool: record });
    }
  }
  const client = await createDashboardClient();
  try {
    expect(client.capabilities.mode).toBe(mode);
    for (const req of actions) await client.runLegionAction(req);
    for (const file of ["dag", "wargame", "verdict"] as const) await client.getLegionRaw("team", file);
    expect(requests).toEqual(actions);
    expect(files).toEqual(["dag", "wargame", "verdict"]);
  } finally {
    client.dispose();
  }
});
