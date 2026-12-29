import { memberInterventions } from "./intervention.js";
import { detectLegionStall } from "./monitor.js";
import {
  loadMembers, loadPlan, loadView, loadWargame, loadWargameVerdict, readBoardMessages,
} from "./store.js";
import type {
  LegionBoardMessage, LegionMember, LegionOverview, LegionRecord, LegionScreenshotRef,
} from "./types.js";
import { buildMatrix, verdictSummary } from "./wargame.js";

export function computeCounts(
  members: readonly LegionMember[], messages: readonly LegionBoardMessage[]
): LegionOverview["counts"] {
  const workers = members.filter(m => m.role !== "coordinator");
  return {
    total: workers.length,
    working: workers.filter(m => m.status === "working").length,
    waiting: workers.filter(m => m.status === "waiting").length,
    waitingForHuman: workers.filter(m => m.status === "waiting_for_human").length,
    stopped: workers.filter(m => m.status === "stopped").length,
    killed: workers.filter(m => m.status === "killed").length,
    messages: messages.length,
    doneCount: messages.filter(m => m.tags.includes("done")).length,
  };
}

export function readLegionSummary(legion: LegionRecord, home: string) {
  const { legionId } = legion;
  const members = loadMembers(legionId, home);
  const plan = loadPlan(legionId, home);
  const messages = readBoardMessages(legionId, undefined, home);
  const counts = computeCounts(members, messages);
  const stalls = detectLegionStall({ marshaiHome: home, members, messages, channels: legion.channels });
  let progressPct = 0;
  if (plan && plan.steps.length > 0) {
    const done = plan.steps.filter(s => s.status === "done" || s.status === "skipped").length;
    progressPct = Math.round((done / plan.steps.length) * 100);
  } else if (legion.status === "finished") {
    progressPct = 100;
  } else if (counts.total > 0) {
    const inactive = counts.waiting + counts.stopped + counts.killed;
    progressPct = Math.min(99, Math.round((inactive / counts.total) * 100));
  }
  return { legion, members, plan, messages, counts, stalls, progressPct };
}

export function readLegionOverview(legion: LegionRecord, home: string, editorScheme?: string): LegionOverview {
  const { messages, ...summary } = readLegionSummary(legion, home);
  const recentScreenshots: LegionScreenshotRef[] = [];
  for (let i = messages.length - 1; i >= 0 && recentScreenshots.length < 12; i--) {
    for (const shot of messages[i].screenshots) {
      recentScreenshots.push(shot);
      if (recentScreenshots.length >= 12) break;
    }
  }
  const overview: LegionOverview = {
    ...summary, view: loadView(legion.legionId, home), recentScreenshots, latestMessages: messages.slice(-20),
    humanInterventions: memberInterventions(summary.members, home, editorScheme),
  };
  if (legion.kind === "wargame") {
    const game = loadWargame(legion.legionId, home);
    if (game) {
      const verdict = loadWargameVerdict(legion.legionId, home);
      overview.wargame = {
        base_commit: game.baseCommit, max_concurrency: game.config.maxConcurrency, judge: game.config.judge,
        matrix: buildMatrix(legion, game, home, verdictSummary(verdict)), verdict,
      };
    }
  }
  return overview;
}
