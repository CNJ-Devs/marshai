import React, { useEffect, useState } from "react";
import type { LegionOverview, WargameJudgeRunRecord, WargameMatrixRow, WargameVerdict } from "../types";
import { useLegionAction, type LegionActionProps } from "../useLegionAction";
import { copyText, formatDurationMs, formatTokens, shortTaskId } from "../utils";
import { AlertIcon, CheckIcon, CopyIcon, PinIcon, TerminalIcon } from "./Icons";

interface MatrixProps extends LegionActionProps {
  legionId: string;
  wargame: NonNullable<LegionOverview["wargame"]>;
  onJumpToTask: (taskId: string) => void;
}

function ReviewBadges({ review }: { review: WargameVerdict | WargameJudgeRunRecord }) {
  return (
    <>
      {review.same_family_judge && <span className="chip warn"><AlertIcon size={10} /> Same-family judge</span>}
      {review.verification_executed ? (
        <span className="chip ok" title="Verification commands were recorded by at least one judge.">
          <CheckIcon size={10} /> Verified
        </span>
      ) : <span className="chip subtle">Static review only</span>}
    </>
  );
}

function scoreLabel(score: number) {
  return score.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function VerdictPanel({ verdict }: { verdict: WargameVerdict }) {
  return (
    <section className="wargame-verdict" aria-label="Blind judge verdict">
      <div className="inline-action-row">
        <h4>Verdict</h4>
        {verdict.winner ? (
          <strong className={verdict.stale_snapshot ? "verdict-stale" : "verdict-winner"}>Winner · {verdict.winner}</strong>
        ) : <strong>No winner</strong>}
        <span className="chip">{verdict.consensus}</span>
        <span className="xs muted">{verdict.panel_size} {verdict.panel_size === 1 ? "judge" : "judges"}</span>
      </div>
      <div className="inline-action-row">
        {verdict.stale_snapshot && <span className="chip warn"><AlertIcon size={10} /> Stale snapshot</span>}
        <ReviewBadges review={verdict} />
      </div>
      <ol className="verdict-ranking mono xs" aria-label="Ranked candidates">
        {verdict.rankings.map(({ candidate, score, votes }) => (
          <li key={candidate}>
            <strong>{candidate}</strong> · {scoreLabel(score)} pts · {votes} {votes === 1 ? "vote" : "votes"}
          </li>
        ))}
      </ol>
      {verdict.judges.map((judge) => (
        <details key={judge.task_id} className="judge-details xs">
          <summary>
            <strong>{judge.judge_executor}</strong>
            {judge.model && <span className="mono muted"> · {judge.model}</span>}
            <span className="muted"> · {judge.winner ?? "No winner"}</span>
          </summary>
          <div className="inline-action-row"><ReviewBadges review={judge} /></div>
          <p className="muted">{judge.verification_note}</p>
          <p><strong>Rationale</strong> · {judge.rationale}</p>
          {judge.ranking.map((entry) => (
            <div key={entry.candidate} className="judge-ranking">
              <strong className="mono">{entry.candidate} · {scoreLabel(entry.score)} pts</strong>
              <div>Strengths · {entry.strengths.join(" · ") || "—"}</div>
              <div>Risks · {entry.risks.join(" · ") || "—"}</div>
            </div>
          ))}
        </details>
      ))}
    </section>
  );
}

function CandidateMetrics({ row }: { row: WargameMatrixRow }) {
  const { commands_run: commands, files_changed, insertions, deletions, dirty_files } = row;
  return (
    <dl className="candidate-metrics xs">
      <div>
        <dt>Diff</dt>
        <dd>
          {files_changed === null ? "—" : `${files_changed} ${files_changed === 1 ? "file" : "files"}`}
          {insertions !== null && <span className="diff-add">+{insertions}</span>}
          {deletions !== null && <span className="diff-del">-{deletions}</span>}
          {dirty_files !== null && dirty_files > 0 && <span className="chip warn">{dirty_files} dirty</span>}
        </dd>
      </div>
      <div>
        <dt>Commands passed</dt>
        <dd className={commands.failed > 0 ? "commands-failed" : ""} title={`${commands.failed} failed`}>
          {commands.passed}/{commands.total}
        </dd>
      </div>
      <div>
        <dt>Duration</dt>
        <dd title={row.duration_ms === null ? undefined : `${row.duration_ms} ms`}>{formatDurationMs(row.duration_ms)}</dd>
      </div>
      <div>
        <dt>Tokens</dt>
        <dd title={row.tokens_used?.toLocaleString()}>{formatTokens(row.tokens_used)}</dd>
      </div>
    </dl>
  );
}

function CandidateRow(props: Omit<MatrixProps, "wargame"> & { row: WargameMatrixRow }) {
  const { row, client, legionId, canMutate, onJumpToTask, onToast } = props;
  const { candidate, task_id: taskId } = row;
  const { busy, run } = useLegionAction(props);
  const [editing, setEditing] = useState(false);
  const [feedback, setFeedback] = useState("");
  const canRevise = canMutate && taskId && ["completed", "failed", "cancelled", "timed_out"].includes(row.status);
  const attach = client.capabilities.canUpdateModelContext;
  const CueIcon = attach ? PinIcon : CopyIcon;

  async function revise(event: React.FormEvent) {
    event.preventDefault();
    if (!canRevise || !feedback.trim()) return;
    const ok = await run({
      action: "wargame_revise", legion_id: legionId, candidate, feedback: feedback.trim(),
    }, `Revision requested for ${candidate}`, (overview) =>
      overview.wargame?.matrix.rows.find((entry) => entry.candidate === candidate)?.task_id === taskId
    );
    if (ok) {
      setFeedback("");
      setEditing(false);
    }
  }

  async function prepare(action: "Promote" | "Dismiss") {
    const label = `${action} ${candidate}`;
    const prompt = [
      `Review a possible marshai_wargame ${action.toLowerCase()} for candidate ${candidate} in legion ${legionId}.`,
      taskId && `Check that its task is still ${taskId}.`,
      action === "Promote"
        ? "Show the current diff and a promotion preview. Ask for explicit confirmation before promoting, merging or pushing."
        : "Show the checkout status and any changes that could be lost. Ask for explicit confirmation before dismissing. Never force dismissal.",
    ].filter(Boolean).join(" ");
    if (attach && await client.attachContextToChat(label, prompt).catch(() => false)) {
      onToast(`Attached “${label}” prompt to chat`, "success");
      return;
    }
    const ok = await copyText(prompt);
    onToast(ok ? `Copied “${label}” prompt` : "Copy failed", ok ? "success" : "error");
  }

  return (
    <article className="candidate-row" aria-label={candidate}>
      <div className="inline-action-row">
        <strong className="mono">{candidate}</strong>
        <span className={`chip ${row.status === "running" ? "running" : ""}`}>{row.status.replaceAll("_", " ")}</span>
        {row.result && <span className={`chip result-${row.result.status}`}>Result · {row.result.status}</span>}
        {row.launch_failed && <span className="chip err">Launch failed</span>}
        {row.quota_hit && <span className="chip warn">Quota hit</span>}
        {taskId && (
          <button
            type="button" className="link-btn xs mono candidate-task"
            onClick={() => onJumpToTask(taskId)} title={taskId} aria-label={`Open task ${taskId}`}
          >
            <TerminalIcon size={11} /> {shortTaskId(taskId)}
          </button>
        )}
      </div>
      <CandidateMetrics row={row} />
      {row.summary && <p className="candidate-summary sm">{row.summary}</p>}
      <div className="inline-action-row">
        {canRevise && (
          <button type="button" className="btn xs ghost" aria-expanded={editing} onClick={() => setEditing(!editing)}>
            Revise
          </button>
        )}
        {(["Promote", "Dismiss"] as const).map((action) => (
          <button
            key={action} type="button" className="btn xs ghost"
            title={`${attach ? "Attach" : "Copy"} a ${action.toLowerCase()} prompt for ${candidate} · Requires confirmation`}
            onClick={() => void prepare(action)}
          >
            <CueIcon size={11} /> {action}
          </button>
        ))}
      </div>
      {canRevise && editing && (
        <form className="inline-action-row revision-drawer" onSubmit={revise}>
          <input
            className="input xs" type="text" placeholder="Private revision feedback"
            aria-label={`Feedback for ${candidate}`} value={feedback} disabled={busy}
            onChange={(event) => setFeedback(event.target.value)}
          />
          <button type="submit" className="btn xs primary" disabled={busy || !feedback.trim()}>Send feedback</button>
          <button type="button" className="btn xs ghost" onClick={() => setEditing(false)}>Cancel</button>
        </form>
      )}
    </article>
  );
}

const JUDGE_PENDING_TIMEOUT_MS = 120_000;

export function WargameMatrixSection({ wargame, ...props }: MatrixProps) {
  const { client, canMutate, legionId } = props;
  const { run, busy } = useLegionAction(props);
  const { matrix, verdict, base_commit, max_concurrency, judge } = wargame;
  const currentVerdictId = verdict?.verdict_id ?? null;
  const [judgePending, setJudgePending] = useState<{
    legionId: string;
    verdictId: string | null;
    taskCount: number;
  } | null>(null);
  const isJudgePending =
    judgePending !== null &&
    judgePending.legionId === legionId &&
    judgePending.verdictId === currentVerdictId;

  useEffect(() => {
    if (!judgePending) return;
    if (!isJudgePending) {
      setJudgePending(null);
      return;
    }
    const timer = window.setTimeout(() => setJudgePending(null), JUDGE_PENDING_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [isJudgePending, judgePending]);

  const judging = busy || isJudgePending;

  async function requestJudge() {
    if (judging || !judge) return;
    const ok = await run(
      { action: "wargame_judge", legion_id: legionId },
      "Blind judge requested",
      undefined,
      (result) => {
        if (result.status === "running") {
          const taskCount = Array.isArray(result.task_ids) ? result.task_ids.length : 0;
          setJudgePending({ legionId, verdictId: currentVerdictId, taskCount });
          return taskCount > 1
            ? `Blind judge running (${taskCount} judges)…`
            : "Blind judge running…";
        }
        setJudgePending(null);
        return undefined;
      }
    );
    if (!ok) setJudgePending(null);
  }

  return (
    <section className="wargame-matrix" aria-label="Wargame matrix">
      <header className="matrix-heading">
        <div className="inline-action-row">
          <h3>Matrix</h3>
          <span className="chip">{matrix.rows.length} {matrix.rows.length === 1 ? "candidate" : "candidates"}</span>
          {canMutate && (
            <button
              type="button" className="btn xs primary" disabled={judging || !judge}
              title={!judge ? "Blind judging is disabled for this Wargame" : isJudgePending ? "Blind judge panel is running…" : undefined}
              onClick={() => void requestJudge()}
            >
              {judging ? "Judging…" : verdict ? "Re-judge" : "Run Blind Judge"}
            </button>
          )}
        </div>
        <div className="muted xs">
          Base <span className="mono" title={base_commit}>{base_commit.slice(0, 8)}</span>
          {" · "}Max concurrency {max_concurrency}
          {!judge && " · Judging disabled"}
          {isJudgePending &&
            (judgePending.taskCount > 1
              ? ` · Blind judge running (${judgePending.taskCount} judges)…`
              : " · Blind judge running…")}
        </div>
      </header>
      {verdict && <VerdictPanel key={verdict.verdict_id} verdict={verdict} />}
      {matrix.rows.map((row) => (
        <CandidateRow key={`${row.candidate}:${row.task_id}`} {...props} row={row} />
      ))}
      <div className="matrix-note muted xs">
        Promote and Dismiss {client.capabilities.canUpdateModelContext ? "attach a prompt to chat" : "copy a prompt"} for your review. Both require confirmation.
      </div>
    </section>
  );
}
