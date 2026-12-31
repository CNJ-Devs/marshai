// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../ui/src/App";
import { createDashboardClient, type DashboardClient } from "../ui/src/client";
import { formatResetCountdown, QuotaControl } from "../ui/src/components/QuotaPanel";
import type { DashboardQuotasResponse, ExecutorQuotaEntry } from "../ui/src/types";
import { mockMcpHost } from "./ui-mcp-host";

const FIXED_NOW = Date.parse("2026-12-31T12:00:00.000Z");

function makeQuotasPayload(
  entries: ExecutorQuotaEntry[],
  overrides: Partial<DashboardQuotasResponse> = {}
): DashboardQuotasResponse {
  const checkedAt = new Date(Date.now()).toISOString();
  let ok = 0;
  let exhausted = 0;
  let warning = 0;
  let needsAuth = 0;
  let unavailable = 0;
  let worst: number | null = null;
  for (const e of entries) {
    if (e.result.status === "ok") {
      ok += 1;
      if (e.result.kind === "quota") {
        let maxUsed: number | undefined;
        let isEx = e.result.exhausted === true;
        for (const w of e.result.windows) {
          const used =
            w.usedPercent ?? (w.remainingPercent !== undefined ? 100 - w.remainingPercent : undefined);
          if (w.remainingPercent !== undefined && w.remainingPercent <= 0) isEx = true;
          if (used !== undefined) {
            if (used >= 100) isEx = true;
            maxUsed = maxUsed === undefined ? used : Math.max(maxUsed, used);
          }
        }
        if (maxUsed !== undefined) worst = worst === null ? maxUsed : Math.max(worst, maxUsed);
        if (isEx) exhausted += 1;
        else if (maxUsed !== undefined && maxUsed >= 80) warning += 1;
      }
    } else if (e.result.status === "needs_auth") {
      needsAuth += 1;
    } else if (e.result.status === "unavailable" || e.result.status === "error") {
      unavailable += 1;
    }
  }
  return {
    generated_at: checkedAt,
    checked_at: checkedAt,
    cached: false,
    ttl_ms: 60_000,
    summary: {
      total: entries.length,
      ok,
      exhausted,
      warning,
      needs_auth: needsAuth,
      unavailable,
      worst_used_percent: worst,
    },
    entries,
    ...overrides,
  };
}

function makeRichEntries(): ExecutorQuotaEntry[] {
  const in14h12m = new Date(FIXED_NOW + (14 * 60 + 12) * 60_000).toISOString();
  const in4d3h = new Date(FIXED_NOW + (4 * 24 + 3) * 60 * 60_000).toISOString();
  const in30s = new Date(FIXED_NOW + 30_000).toISOString();

  return [
    {
      key: "claude",
      adapter: "claude",
      display_name: "Claude Code",
      command: "claude",
      isolated: false,
      executors: ["claude", "claude-readonly"],
      result: {
        adapter: "claude",
        status: "ok",
        kind: "plan_only",
        checkedAt: new Date(FIXED_NOW).toISOString(),
        plan: "Max",
        windows: [],
        note: "CLI reports subscription tier only.",
      },
    },
    {
      key: "codex:codex-work",
      adapter: "codex",
      display_name: "Codex",
      command: "codex",
      isolated: true,
      executors: ["codex-work"],
      result: {
        adapter: "codex",
        status: "ok",
        kind: "quota",
        checkedAt: new Date(FIXED_NOW).toISOString(),
        plan: "Pro",
        windows: [
          { id: "5h", label: "5-hour limit", usedPercent: 84, remainingPercent: 16, resetsAt: in30s },
          { id: "weekly", label: "Weekly limit", usedPercent: 40, remainingPercent: 60, resetsAt: in4d3h },
        ],
        credits: { hasCredits: true, unlimited: false, balance: "18.5" },
      },
    },
    {
      key: "antigravity",
      adapter: "antigravity",
      display_name: "Antigravity",
      command: "agy",
      isolated: false,
      executors: ["antigravity", "antigravity-readonly"],
      result: {
        adapter: "antigravity",
        status: "ok",
        kind: "quota",
        checkedAt: new Date(FIXED_NOW).toISOString(),
        plan: "Ultra",
        exhausted: true,
        windows: [
          {
            id: "gem-pro",
            label: "Gemini 3 Pro",
            group: "Gemini Models",
            usedPercent: 25,
            remainingPercent: 75,
            resetsAt: in14h12m,
          },
          {
            id: "claude-sonnet",
            label: "Claude Sonnet",
            group: "Claude and GPT models",
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: in14h12m,
          },
        ],
      },
    },
    {
      key: "opencode",
      adapter: "opencode",
      display_name: "OpenCode",
      command: "opencode",
      isolated: false,
      executors: ["opencode"],
      result: {
        adapter: "opencode",
        status: "ok",
        kind: "usage_stats",
        checkedAt: new Date(FIXED_NOW).toISOString(),
        windows: [],
        usageStats: {
          periodDays: 7,
          sessions: 12,
          prompts: 98,
          costUsd: 4.82,
          tokens: { input: 900_000, output: 500_000, total: 1_400_000 },
          models: [
            { id: "openai/gpt-5", costUsd: 2.1, tokens: { input: 500_000, output: 200_000, total: 700_000 } },
            { id: "anthropic/claude-4", costUsd: 1.5, tokens: { input: 200_000, output: 150_000, total: 350_000 } },
            { id: "google/gemini-3", costUsd: 0.9, tokens: { input: 150_000, output: 100_000, total: 250_000 } },
            { id: "xai/grok-4", costUsd: 0.32, tokens: { input: 50_000, output: 50_000, total: 100_000 } },
          ],
        },
      },
    },
    {
      key: "cursor",
      adapter: "cursor",
      display_name: "Cursor",
      command: "cursor-agent",
      isolated: false,
      executors: ["cursor"],
      result: {
        adapter: "cursor",
        status: "needs_auth",
        kind: "quota",
        checkedAt: new Date(FIXED_NOW).toISOString(),
        windows: [],
        error: "Run cursor-agent login",
      },
    },
    {
      key: "cursor:grok",
      adapter: "cursor",
      display_name: "Grok Build",
      command: "grok",
      isolated: false,
      executors: ["grok"],
      result: {
        adapter: "cursor",
        status: "unavailable",
        kind: "quota",
        checkedAt: new Date(FIXED_NOW).toISOString(),
        windows: [],
        error: "CLI unavailable.",
      },
    },
  ];
}

function makeMockAppClient(getQuotasImpl: DashboardClient["getQuotas"]): DashboardClient {
  const counts = { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0, messages: 0, doneCount: 0 };
  return {
    capabilities: {
      mode: "http",
      editorScheme: "copy",
      canOpenFileInPane: false,
      canUpdateModelContext: false,
      canSendMessage: false,
      canOpenExternalLink: false,
      canCancelTasks: false,
      canMutateLegions: false,
      canToggleFullscreen: false,
    },
    getDisplayMode: () => "inline",
    onDisplayModeChange: () => () => undefined,
    onCapabilitiesChange: () => () => undefined,
    onBootstrap: () => undefined,
    dispose: () => undefined,
    listTasks: vi.fn(async () => ({
      generated_at: new Date(FIXED_NOW).toISOString(),
      server_mode: "http",
      total_matching: 0,
      status_counts: { all: 0, running: 0, completed: 0, failed: 0, cancelled: 0, timed_out: 0 },
      facets: { executors: [], cwds: [] },
      corrupt_count: 0,
      tasks: [],
    })),
    listLegions: vi.fn(async () => ({
      generated_at: new Date(FIXED_NOW).toISOString(),
      server_mode: "http",
      can_mutate_legions: false,
      legions: [],
    })),
    getLegionOverview: vi.fn(async () => ({ counts })),
    getExecutors: vi.fn(async () => ({
      server: { version: "0.4.1", entrypoint: "", package_root: "", stale: false },
      strategy: { name: "edd", definition_path: null, workspace_path: null, installed: false },
      executors: [],
      default_executor: "codex",
    })),
    getStats: vi.fn(async () => ({
      summary: { total_tasks: 0, by_status: {}, by_kind: {}, duration_ms: {}, tokens: {}, reviews: {}, worktrees: {} },
      by_executor: [],
    })),
    listCommanders: vi.fn(async () => ({
      generated_at: new Date(FIXED_NOW).toISOString(),
      server_mode: "http",
      commanders: [],
    })),
    getQuotas: getQuotasImpl,
  } as unknown as DashboardClient;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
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

describe("QuotaControl & App Topbar Quota Panel UI", () => {
  it("renders the Quota trigger directly left of .live-ping-pill inside .topbar-actions and reflects warning/exhausted severity", async () => {
    const getQuotas = vi.fn(async () => makeQuotasPayload(makeRichEntries()));
    const client = makeMockAppClient(getQuotas);

    await act(async () => {
      root.render(createElement(App, { client }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    const actions = container.querySelector(".topbar-actions");
    expect(actions).not.toBeNull();
    const quotaControl = actions!.querySelector(".quota-control");
    const livePill = actions!.querySelector(".live-ping-pill");
    expect(quotaControl).not.toBeNull();
    expect(livePill).not.toBeNull();
    expect(quotaControl!.nextElementSibling).toBe(livePill);

    const trigger = quotaControl!.querySelector<HTMLButtonElement>(".quota-trigger-pill");
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger!.getAttribute("aria-expanded")).toBe("false");
    expect(trigger!.getAttribute("aria-controls")).toBe("marshai-quota-panel");
    expect(trigger!.classList.contains("severity-err")).toBe(true);
    expect(trigger!.querySelector(".quota-status-dot.severity-err")).not.toBeNull();
    expect(getQuotas).toHaveBeenCalledTimes(1);
    expect(getQuotas).toHaveBeenCalledWith(undefined);
  });

  it("opens #marshai-quota-panel with ordered provider cards, grouped Antigravity windows, countdowns, Plan only, 7d stats, Needs auth, Unavailable, and isolated badges", async () => {
    const getQuotas = vi.fn(async () => makeQuotasPayload(makeRichEntries()));
    const client = makeMockAppClient(getQuotas);

    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 0 }));
    });

    const trigger = container.querySelector<HTMLButtonElement>(".quota-trigger-pill")!;
    await act(async () => {
      trigger.click();
    });

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const panel = container.querySelector("#marshai-quota-panel");
    expect(panel).not.toBeNull();
    expect(panel!.getAttribute("role")).toBe("dialog");
    expect(panel!.getAttribute("aria-label")).toBe("Executor Quotas");

    // Stable tier ordering: active quota first (codex-work, antigravity), then plan_only/usage_stats (claude, opencode), then needs_auth/unavailable (cursor, grok).
    const cardKeys = [...panel!.querySelectorAll<HTMLElement>(".quota-card")].map(
      (el) => el.dataset.quotaKey
    );
    expect(cardKeys).toEqual([
      "codex:codex-work",
      "antigravity",
      "claude",
      "opencode",
      "cursor",
      "cursor:grok",
    ]);

    const panelText = panel!.textContent ?? "";
    expect(panelText).toContain("1 exhausted");
    expect(panelText).toContain("Updated just now");
    // Grouped Antigravity windows
    expect(panelText).toContain("Gemini Models");
    expect(panelText).toContain("Claude and GPT models");
    expect(panelText).toContain("75% left");
    expect(panelText).toContain("Exhausted");
    expect(panelText).toContain("Resets in 14h 12m");
    // Codex isolated + credits + countdowns
    expect(panelText).toContain("isolated");
    expect(panelText).toContain("16% left");
    expect(panelText).toContain("Resets in <1m");
    expect(panelText).toContain("Resets in 4d 3h");
    expect(panelText).toContain("Credits: $18.50");
    // Claude Code Plan only (no fabricated percentages)
    const claudeCard = panel!.querySelector('[data-quota-key="claude"]')!;
    expect(claudeCard.textContent).toContain("Plan only");
    expect(claudeCard.textContent).toContain("Max");
    expect(claudeCard.textContent).toContain("CLI reports subscription tier only.");
    expect(claudeCard.querySelector('[role="progressbar"]')).toBeNull();
    // OpenCode 7d stats (capped to 3 models)
    const ocCard = panel!.querySelector('[data-quota-key="opencode"]')!;
    expect(ocCard.textContent).toContain("7d stats");
    expect(ocCard.textContent).toContain("12");
    expect(ocCard.textContent).toContain("98");
    expect(ocCard.textContent).toContain("1.40M");
    expect(ocCard.textContent).toContain("$4.82");
    expect(ocCard.querySelectorAll(".quota-model-row")).toHaveLength(3);
    // Needs auth & Unavailable
    expect(panel!.querySelector('[data-quota-key="cursor"]')!.textContent).toContain("Needs auth");
    expect(panel!.querySelector('[data-quota-key="cursor:grok"]')!.textContent).toContain("Unavailable");
    // Progress bars present for quota windows
    const bars = [...panel!.querySelectorAll<HTMLElement>('[role="progressbar"]')];
    expect(bars.map((b) => b.getAttribute("aria-valuenow"))).toEqual(["84", "40", "25", "100"]);
  });

  it("handles manual Refresh, Escape dismissal, outside click dismissal, open auto-refresh lifecycle, and liveCount drop refresh", async () => {
    const okEntry: ExecutorQuotaEntry = {
      key: "codex",
      adapter: "codex",
      display_name: "Codex",
      command: "codex",
      isolated: false,
      executors: ["codex"],
      result: {
        adapter: "codex",
        status: "ok",
        kind: "quota",
        checkedAt: new Date(FIXED_NOW).toISOString(),
        windows: [{ id: "5h", label: "5h", usedPercent: 82, remainingPercent: 18 }],
      },
    };
    const getQuotas = vi.fn(async () => makeQuotasPayload([okEntry]));
    const client = makeMockAppClient(getQuotas);

    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 2 }));
    });
    expect(getQuotas).toHaveBeenCalledTimes(1);
    const trigger = container.querySelector<HTMLButtonElement>(".quota-trigger-pill")!;
    // Warning severity (82% >= 80%)
    expect(trigger.classList.contains("severity-warn")).toBe(true);

    // Open panel (fresh data < 30s -> no redundant probe)
    await act(async () => {
      trigger.click();
    });
    expect(container.querySelector("#marshai-quota-panel")).not.toBeNull();
    expect(getQuotas).toHaveBeenCalledTimes(1);

    // Clicking inside panel keeps it open
    await act(async () => {
      container.querySelector(".quota-panel-head")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("#marshai-quota-panel")).not.toBeNull();

    // Manual Refresh triggers force: true
    const refreshBtn = container.querySelector<HTMLButtonElement>(".quota-refresh-btn")!;
    await act(async () => {
      refreshBtn.click();
    });
    expect(getQuotas).toHaveBeenCalledTimes(2);
    expect(getQuotas).toHaveBeenLastCalledWith({ force: true });

    // Periodic auto-refresh while open (45s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(getQuotas).toHaveBeenCalledTimes(3);
    expect(getQuotas).toHaveBeenLastCalledWith({ force: true });

    // Escape closes the panel
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("#marshai-quota-panel")).toBeNull();

    // While closed, advancing 120s must NOT run background auto-refresh probes
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(getQuotas).toHaveBeenCalledTimes(3);

    // Opening again after > 30s triggers a forced refresh
    await act(async () => {
      trigger.click();
    });
    expect(container.querySelector("#marshai-quota-panel")).not.toBeNull();
    expect(getQuotas).toHaveBeenCalledTimes(4);
    expect(getQuotas).toHaveBeenLastCalledWith({ force: true });

    // Outside click dismisses the panel
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("#marshai-quota-panel")).toBeNull();

    // Dropping liveCount (2 -> 1 -> 0 rapidly) coalesces into ONE forced refresh after debounce
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 1 }));
    });
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 0 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(getQuotas).toHaveBeenCalledTimes(5);
    expect(getQuotas).toHaveBeenLastCalledWith({ force: true });
  });

  it("renders error + Retry state and empty state cleanly", async () => {
    const getQuotas = vi
      .fn<DashboardClient["getQuotas"]>()
      .mockRejectedValueOnce(new Error("Quota endpoint unreachable"))
      .mockRejectedValueOnce(new Error("Quota endpoint unreachable"))
      .mockResolvedValueOnce(makeQuotasPayload([]));
    const client = makeMockAppClient(getQuotas);

    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 0 }));
    });

    const trigger = container.querySelector<HTMLButtonElement>(".quota-trigger-pill")!;
    await act(async () => {
      trigger.click();
    });

    expect(container.querySelector("#marshai-quota-panel")?.textContent).toContain(
      "Quota endpoint unreachable"
    );
    const retryBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Retry"
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });
    expect(container.querySelector("#marshai-quota-panel")?.textContent).toContain(
      "No enabled executors configured."
    );
  });

  it("wires getQuotas across HttpDashboardClient (/api/quotas) and McpAppDashboardClient (marshai_app_quotas)", async () => {
    const payload = makeQuotasPayload([]);
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/health") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify(payload), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const httpClient = await createDashboardClient();
    try {
      await httpClient.getQuotas();
      await httpClient.getQuotas({ force: true });
      const fetchedUrls = fetchMock.mock.calls.map(([u]) => u);
      expect(fetchedUrls).toContain("/api/quotas");
      expect(fetchedUrls).toContain("/api/quotas?force=true");
    } finally {
      httpClient.dispose();
    }

    const { request } = mockMcpHost();
    request.mockImplementation((method, params) => {
      expect(method).toBe("tools/call");
      return { structuredContent: payload };
    });
    const mcpClient = await createDashboardClient();
    try {
      await mcpClient.getQuotas();
      expect(request).toHaveBeenLastCalledWith("tools/call", {
        name: "marshai_app_quotas",
        arguments: {},
      });
      await mcpClient.getQuotas({ force: true });
      expect(request).toHaveBeenLastCalledWith("tools/call", {
        name: "marshai_app_quotas",
        arguments: { force: true },
      });
    } finally {
      mcpClient.dispose();
    }
  });

  it("queues a follow-up forced probe when liveCount drops while a forced probe is already in flight (P1-1)", async () => {
    const okPayload = makeQuotasPayload([
      {
        key: "codex",
        adapter: "codex",
        display_name: "Codex",
        command: "codex",
        isolated: false,
        executors: ["codex"],
        result: {
          adapter: "codex",
          status: "ok",
          kind: "quota",
          checkedAt: new Date(FIXED_NOW).toISOString(),
          windows: [{ id: "5h", label: "5h", usedPercent: 30, remainingPercent: 70 }],
        },
      },
    ]);
    const exhaustedPayload = makeQuotasPayload([
      {
        key: "codex",
        adapter: "codex",
        display_name: "Codex",
        command: "codex",
        isolated: false,
        executors: ["codex"],
        result: {
          adapter: "codex",
          status: "ok",
          kind: "quota",
          checkedAt: new Date(FIXED_NOW).toISOString(),
          exhausted: true,
          windows: [{ id: "5h", label: "5h", usedPercent: 100, remainingPercent: 0 }],
        },
      },
    ]);

    let resolveProbe2!: (val: DashboardQuotasResponse) => void;
    const probe2Promise = new Promise<DashboardQuotasResponse>((resolve) => {
      resolveProbe2 = resolve;
    });
    let resolveProbe3!: (val: DashboardQuotasResponse) => void;
    const probe3Promise = new Promise<DashboardQuotasResponse>((resolve) => {
      resolveProbe3 = resolve;
    });

    const getQuotas = vi
      .fn<DashboardClient["getQuotas"]>()
      .mockResolvedValueOnce(okPayload)
      .mockImplementationOnce(() => probe2Promise)
      .mockImplementationOnce(() => probe3Promise);
    const client = makeMockAppClient(getQuotas);

    // Probe 1 on mount
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 2 }));
    });
    const trigger = container.querySelector<HTMLButtonElement>(".quota-trigger-pill")!;
    expect(getQuotas).toHaveBeenCalledTimes(1);
    expect(trigger.classList.contains("severity-ok")).toBe(true);

    // Open panel to also assert Refresh button stays disabled through queued follow-up (P2-G)
    await act(async () => {
      trigger.click();
    });
    const refreshBtn = () =>
      container.querySelector<HTMLButtonElement>(".quota-refresh-btn")!;
    expect(refreshBtn().disabled).toBe(false);

    // Drop 2 -> 1 triggers probe 2 (forced, deferred)
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 1 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(getQuotas).toHaveBeenCalledTimes(2);
    expect(getQuotas).toHaveBeenLastCalledWith({ force: true });
    expect(refreshBtn().disabled).toBe(true);

    // While probe 2 is STILL pending, drop 1 -> 0 queues a pending follow-up force refresh
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 0 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(getQuotas).toHaveBeenCalledTimes(2);
    expect(refreshBtn().disabled).toBe(true);

    // Completing probe 2 immediately launches probe 3; Refresh remains disabled until probe 3 settles
    await act(async () => {
      resolveProbe2(okPayload);
      await Promise.resolve();
    });
    expect(getQuotas).toHaveBeenCalledTimes(3);
    expect(getQuotas).toHaveBeenLastCalledWith({ force: true });
    expect(trigger.classList.contains("severity-ok")).toBe(true);
    expect(refreshBtn().disabled).toBe(true);

    // Completing probe 3 transitions the topbar trigger to severity-err and re-enables Refresh
    await act(async () => {
      resolveProbe3(exhaustedPayload);
      await Promise.resolve();
    });
    expect(trigger.classList.contains("severity-err")).toBe(true);
    expect(refreshBtn().disabled).toBe(false);
  });

  it("runs queued forced follow-up even after a rejected probe and skips it after unmount (P2-G)", async () => {
    const okPayload = makeQuotasPayload([]);
    let rejectProbe2!: (err: Error) => void;
    const probe2 = new Promise<DashboardQuotasResponse>((_res, rej) => {
      rejectProbe2 = rej;
    });
    let resolveProbe3!: (val: DashboardQuotasResponse) => void;
    const probe3 = new Promise<DashboardQuotasResponse>((res) => {
      resolveProbe3 = res;
    });
    let resolveProbe4!: (val: DashboardQuotasResponse) => void;
    const probe4 = new Promise<DashboardQuotasResponse>((res) => {
      resolveProbe4 = res;
    });

    const getQuotas = vi
      .fn<DashboardClient["getQuotas"]>()
      .mockResolvedValueOnce(okPayload)
      .mockImplementationOnce(() => probe2)
      .mockImplementationOnce(() => probe3)
      .mockImplementationOnce(() => probe4);
    const client = makeMockAppClient(getQuotas);

    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 3 }));
    });
    // Drop 3 -> 2 starts probe 2 (will reject); drop 2 -> 1 queues follow-up probe 3
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 2 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 1 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(getQuotas).toHaveBeenCalledTimes(2);

    // Rejecting probe 2 still launches queued probe 3
    await act(async () => {
      rejectProbe2(new Error("transient timeout"));
      await Promise.resolve();
    });
    expect(getQuotas).toHaveBeenCalledTimes(3);

    // Queue another follow-up while probe 3 is in flight, then unmount before probe 3 settles
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 0 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      resolveProbe3(okPayload);
      await Promise.resolve();
    });
    // Must not start probe 4 after unmount
    expect(getQuotas).toHaveBeenCalledTimes(3);
    void resolveProbe4;
  });

  it("distinguishes partial exhaustion, hides redundant single group title, aligns 80/95% bar tones, renders plan_only credits, hides zero credits, preserves non-ISO resetsAt, and keys duplicate OpenCode models cleanly (P2-4, P2-9, P2-10, P2-11, P2-12)", async () => {
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(formatResetCountdown("Jan 5, 3:00 PM", FIXED_NOW)).toEqual({
      label: "Resets Jan 5, 3:00 PM",
      exactTitle: "Jan 5, 3:00 PM",
    });
    expect(formatResetCountdown("Resets next Monday", FIXED_NOW)).toEqual({
      label: "Resets next Monday",
      exactTitle: "Resets next Monday",
    });
    // P2-E: Impossible calendar date must not silently roll over to March 2
    expect(formatResetCountdown("2026-02-30T10:00:00Z", FIXED_NOW)).toEqual({
      label: "Resets 2026-02-30T10:00:00Z",
      exactTitle: "2026-02-30T10:00:00Z",
    });

    const entries: ExecutorQuotaEntry[] = [
      {
        key: "antigravity",
        adapter: "antigravity",
        display_name: "Antigravity",
        command: "agy",
        isolated: false,
        executors: ["antigravity"],
        result: {
          adapter: "antigravity",
          status: "ok",
          kind: "quota",
          checkedAt: new Date(FIXED_NOW).toISOString(),
          exhausted: false,
          windows: [
            { id: "gem", label: "Gemini 3 Pro", group: "Gemini Models", usedPercent: 10, remainingPercent: 90 },
            { id: "cld", label: "Claude Sonnet", group: "Claude and GPT models", usedPercent: 100, remainingPercent: 0 },
          ],
        },
      },
      {
        key: "cursor",
        adapter: "cursor",
        display_name: "Grok Build",
        command: "grok",
        isolated: false,
        executors: ["cursor"],
        result: {
          adapter: "cursor",
          status: "ok",
          kind: "quota",
          checkedAt: new Date(FIXED_NOW).toISOString(),
          exhausted: false,
          // P2-D: Single rounded-100% window with explicit exhausted: false must NOT say "Partially exhausted"
          windows: [{ id: "monthly", label: "Monthly", usedPercent: 100, remainingPercent: 0 }],
        },
      },
      {
        key: "codex",
        adapter: "codex",
        display_name: "Codex",
        command: "codex",
        isolated: false,
        executors: ["codex"],
        result: {
          adapter: "codex",
          status: "ok",
          kind: "quota",
          checkedAt: new Date(FIXED_NOW).toISOString(),
          windows: [
            { id: "w72", label: "5-hour limit", group: "codex", usedPercent: 72, remainingPercent: 28, resetsAt: "Jan 5, 3:00 PM" },
            { id: "w84", label: "Weekly limit", group: "codex", usedPercent: 84, remainingPercent: 16 },
            { id: "w96", label: "Monthly limit", group: "codex", usedPercent: 96, remainingPercent: 4 },
          ],
          credits: { hasCredits: false, unlimited: false, balance: "0" },
        },
      },
      {
        key: "claude",
        adapter: "claude",
        display_name: "Claude Code",
        command: "claude",
        isolated: false,
        executors: ["claude"],
        result: {
          adapter: "claude",
          status: "ok",
          kind: "plan_only",
          checkedAt: new Date(FIXED_NOW).toISOString(),
          plan: "Max",
          windows: [],
          credits: { hasCredits: true, unlimited: false, balance: "18.5" },
          note: "Plan detected.",
        },
      },
      {
        key: "opencode",
        adapter: "opencode",
        display_name: "OpenCode",
        command: "opencode",
        isolated: false,
        executors: ["opencode"],
        result: {
          adapter: "opencode",
          status: "ok",
          kind: "usage_stats",
          checkedAt: new Date(FIXED_NOW).toISOString(),
          windows: [],
          usageStats: {
            periodDays: 7,
            sessions: 4,
            prompts: 19,
            models: [
              { provider: "openai", id: "gpt-5", costUsd: 1.25 },
              { provider: "openrouter", id: "gpt-5", costUsd: 0.75 },
            ],
          },
        },
      },
    ];

    const getQuotas = vi.fn(async () => makeQuotasPayload(entries));
    const client = makeMockAppClient(getQuotas);
    await act(async () => {
      root.render(createElement(QuotaControl, { client, liveCount: 0 }));
    });
    const trigger = container.querySelector<HTMLButtonElement>(".quota-trigger-pill")!;
    expect(trigger.classList.contains("severity-err")).toBe(true);

    await act(async () => {
      trigger.click();
    });

    const panel = container.querySelector("#marshai-quota-panel")!;
    const agyCard = panel.querySelector('[data-quota-key="antigravity"]')!;
    expect(agyCard.classList.contains("is-exhausted")).toBe(true);
    expect(agyCard.querySelector(".quota-card-status")?.textContent).toContain("Partially exhausted");
    expect(agyCard.querySelectorAll(".quota-group-title")).toHaveLength(2);

    // P2-D: Single rounded-100% window with exhausted: false displays Low rather than Partially exhausted
    const grokCard = panel.querySelector('[data-quota-key="cursor"]')!;
    expect(grokCard.querySelector(".quota-card-status")?.textContent).toContain("Low");
    expect(grokCard.querySelector(".quota-card-status")?.textContent).not.toContain("Partially exhausted");

    const codexCard = panel.querySelector('[data-quota-key="codex"]')!;
    // Redundant single group matching adapter ("codex") is hidden
    expect(codexCard.querySelector(".quota-group-title")).toBeNull();
    // Bar tone alignment: 72% -> ok, 84% -> warn, 96% -> err
    const barFills = [...codexCard.querySelectorAll(".quota-bar-fill")];
    expect(barFills[0]!.classList.contains("tone-ok")).toBe(true);
    expect(barFills[1]!.classList.contains("tone-warn")).toBe(true);
    expect(barFills[2]!.classList.contains("tone-err")).toBe(true);
    // Non-ISO resetsAt displayed verbatim
    expect(codexCard.textContent).toContain("Resets Jan 5, 3:00 PM");
    expect(codexCard.textContent).not.toContain("Resets soon");
    // Empty/zero credits omitted
    expect(codexCard.querySelector(".quota-credits")).toBeNull();

    // Plan-only credits rendered
    const claudeCard = panel.querySelector('[data-quota-key="claude"]')!;
    expect(claudeCard.querySelector(".quota-credits")?.textContent).toBe("Credits: $18.50");

    // Duplicate model IDs across distinct providers render cleanly without React key warnings
    const ocCard = panel.querySelector('[data-quota-key="opencode"]')!;
    const modelIds = [...ocCard.querySelectorAll(".quota-model-id")].map((el) => el.textContent);
    expect(modelIds).toEqual(["openai/gpt-5", "openrouter/gpt-5"]);
    expect(consoleErr).not.toHaveBeenCalled();
  });

  it("does not trigger spurious quota refreshes when switching topbar views in App (P2-8)", async () => {
    const getQuotas = vi.fn(async () => makeQuotasPayload([]));
    const client = makeMockAppClient(getQuotas);
    // Simulate a Commanders view with active items vs Legions/Tasks with 0 running
    vi.mocked(client.listCommanders).mockResolvedValue({
      generated_at: new Date(FIXED_NOW).toISOString(),
      server_mode: "http",
      commanders: [
        {
          id: "cmd_1",
          is_current: true,
          mission_ids: ["lgn_1"],
          wargame_ids: [],
          standalone_task_ids: [],
          missions: 1,
          wargames: 0,
          standalone_tasks: 0,
          active_missions: 1,
          active_wargames: 0,
          active_standalone_tasks: 0,
          waiting_for_human_count: 0,
          stalls_count: 0,
        },
      ],
    });

    await act(async () => {
      root.render(createElement(App, { client }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(getQuotas).toHaveBeenCalledTimes(1);

    const clickTab = async (name: string) => {
      const tab = [...container.querySelectorAll<HTMLButtonElement>(".topbar-tabs button")].find((b) =>
        b.textContent?.includes(name)
      )!;
      expect(tab, name).toBeDefined();
      await act(async () => {
        tab.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
    };

    await clickTab("Commanders");
    await clickTab("Tasks");
    await clickTab("Stats");
    await clickTab("Legions");

    expect(getQuotas).toHaveBeenCalledTimes(1);
  });
});
