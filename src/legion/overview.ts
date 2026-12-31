import { memberInterventions, reconcileMemberHumanStatus } from "./intervention.js";
import { BoardActivity, detectLegionStall, type LegionStallThresholds } from "./monitor.js";
import {
  createBoardIndex, loadMembers, loadPlan, loadView, loadWargame, loadWargameVerdict,
} from "./store.js";
import type {
  LegionBoardMessage, LegionMember, LegionOverview, LegionRecord, LegionScreenshotRef,
} from "./types.js";
import { buildMatrix, reconcileVerdictStaleness, verdictSummary } from "./wargame.js";

const readIndex = createBoardIndex(() => ({
  messages: 0,
  doneCount: 0,
  latestMessages: [] as LegionBoardMessage[],
  recentScreenshots: [] as LegionScreenshotRef[],
  activity: new BoardActivity(),
}));

export function readBoardStats(
  legion: LegionRecord, home: string, roster: readonly LegionMember[], thresholds?: LegionStallThresholds
) {
  const finished = legion.status === "finished";
  const members = roster.map(member => reconcileMemberHumanStatus(member, home, legion));
  // Past @all, shard and channel mentions are resolved against the current roster.
  const context = JSON.stringify([members.map(m => [m.name, m.status === "killed"]), legion.channels]);
  const board = readIndex(legion.legionId, home, context, (state, message) => {
    state.messages++;
    if (message.tags?.includes("done")) state.doneCount++;
    state.latestMessages.push(message);
    if (state.latestMessages.length > 20) state.latestMessages.shift();
    if (message.screenshots?.length) {
      state.recentScreenshots = [...message.screenshots.slice(0, 12), ...state.recentScreenshots].slice(0, 12);
    }
    state.activity.observe(message, members, legion.channels);
  });
  const stalls = finished ? [] : detectLegionStall({ marshaiHome: home, members, messages: board.activity, thresholds });
  const workers = members.filter(m => m.role !== "coordinator");
  const counts: LegionOverview["counts"] = {
    total: workers.length,
    working: workers.filter(m => m.status === "working").length,
    waiting: workers.filter(m => m.status === "waiting").length,
    waitingForHuman: workers.filter(m => m.status === "waiting_for_human").length,
    stopped: workers.filter(m => m.status === "stopped").length,
    killed: workers.filter(m => m.status === "killed").length,
    messages: board.messages,
    doneCount: board.doneCount,
  };
  return { members, counts, stalls, latestMessages: board.latestMessages, recentScreenshots: board.recentScreenshots };
}

function computeProgressPct(done: number, total: number, allowFull = true): number {
  if (total <= 0) return 0;
  if (done >= total) return allowFull ? 100 : 99;
  return Math.min(99, Math.round((done / total) * 100));
}

export function readLegionSummary(legion: LegionRecord, home: string) {
  const { legionId } = legion;
  const members = loadMembers(legionId, home);
  const plan = loadPlan(legionId, home);
  const stats = readBoardStats(legion, home, members);
  const { counts } = stats;
  let progressPct = 0;
  if (plan && plan.steps.length > 0) {
    const done = plan.steps.filter(s => s.status === "done" || s.status === "skipped").length;
    progressPct = computeProgressPct(done, plan.steps.length, true);
  } else if (counts.total > 0) {
    const inactive = counts.waiting + counts.stopped + counts.killed;
    const allowFull =
      legion.status === "finished" &&
      legion.outcome !== "partial" &&
      legion.outcome !== "cancelled";
    progressPct = computeProgressPct(inactive, counts.total, allowFull);
  }
  return { legion, plan, ...stats, progressPct };
}

export function readLegionOverview(legion: LegionRecord, home: string, editorScheme?: string): LegionOverview {
  const { latestMessages, recentScreenshots, ...summary } = readLegionSummary(legion, home);
  const overview: LegionOverview = {
    ...summary, view: loadView(legion.legionId, home),
    ...structuredClone({ latestMessages, recentScreenshots }),
    humanInterventions: memberInterventions(summary.members, home, editorScheme, legion),
  };
  if (legion.kind === "wargame") {
    const game = loadWargame(legion.legionId, home);
    if (game) {
      const verdict = reconcileVerdictStaleness(
        legion,
        game,
        loadWargameVerdict(legion.legionId, home),
        home
      );
      overview.wargame = {
        base_commit: game.baseCommit, max_concurrency: game.config.maxConcurrency, judge: game.config.judge,
        matrix: buildMatrix(legion, game, home, verdictSummary(verdict)), verdict,
      };
    }
  }
  return overview;
}
