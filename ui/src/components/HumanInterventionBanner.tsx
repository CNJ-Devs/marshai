import { useState } from "react";
import type { DashboardTaskItem, LegionHumanIntervention } from "../types";
import type { LegionActionProps } from "../useLegionAction";
import { shortTaskId } from "../utils";
import { HumanDecisionModal, type Intervention } from "./HumanDecisionModal";
import { AlertIcon, ChevronRightIcon } from "./Icons";

interface BannerProps extends LegionActionProps {
  legionId?: string;
  finished?: boolean;
  interventions?: LegionHumanIntervention[];
  task?: DashboardTaskItem;
  onOpenModal?: (taskId: string) => void;
}

function taskIntervention(task: DashboardTaskItem): Intervention | undefined {
  const data = task.human_intervention;
  if (!data) return;
  return {
    taskId: task.task_id, status: "waiting_for_human", updatedAt: task.updated_at,
    tier: data.tier, reasonCode: data.reason_code, reason: data.reason,
    remediation: data.remediation, activeTakeover: data.active_takeover,
    cwd: task.cwd,
    worktreePath: task.worktree_path_verified === false ? undefined : task.worktree_path ?? undefined,
    editorUrl: task.worktree_path_verified === false ? undefined : data.editor_url,
  };
}

export function HumanInterventionBanner(props: BannerProps) {
  const [openTask, setOpenTask] = useState<string | null>(null);
  const task = props.task && taskIntervention(props.task);
  const items = task ? [task] : props.interventions;
  if (!items?.length) return null;
  const first = items[0];
  const label = first.member ? `@${first.member}` : `Task ${shortTaskId(first.taskId)}`;
  const preview = `${label}: ${first.reason || first.remediation.message}`;
  return (
    <>
      <section className="intervention-banner" aria-label="Human interventions">
        <button
          type="button" className="intervention-trigger" aria-haspopup="dialog" title={preview}
          onClick={() => (props.onOpenModal ?? setOpenTask)(first.taskId)}
        >
          <AlertIcon size={14} />
          <span className="chip warn">{items.length} waiting for human</span>
          <span className="muted truncate">{preview}</span>
          <span className="decision-cue">View <ChevronRightIcon size={12} /></span>
        </button>
      </section>
      {!props.onOpenModal && (
        <HumanDecisionModal
          key={task?.taskId} {...props} items={items}
          taskId={task && task.taskId !== openTask ? null : openTask} onSelect={setOpenTask}
        />
      )}
    </>
  );
}
