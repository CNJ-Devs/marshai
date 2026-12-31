import { useState } from "react";
import type { DashboardClient } from "./client";
import type { LegionActionRequest, LegionOverview } from "./types";

export interface LegionActionProps {
  client: DashboardClient;
  canMutate: boolean;
  onRefresh: () => Promise<void> | void;
  onToast: (message: string, tone?: "info" | "success" | "error") => void;
}

export function useLegionAction({ client, canMutate, onRefresh, onToast }: LegionActionProps) {
  const [busy, setBusy] = useState(false);

  async function run(
    request: Extract<LegionActionRequest, { legion_id: string }>,
    success: string,
    isCurrent?: (overview: LegionOverview) => boolean,
    onResult?: (result: Record<string, unknown>) => string | void,
  ) {
    if (!canMutate || busy) return false;
    setBusy(true);
    try {
      // Member and candidate actions address a name, which can move to a new task between polls.
      if (isCurrent && !isCurrent(await client.getLegionOverview(request.legion_id))) {
        onToast("The task changed. Review the latest details before trying again.", "info");
        return false;
      }
      const result = await client.runLegionAction(request);
      if (result.skipped) {
        onToast(String(result.reason ?? "Action skipped"), "info");
        return false;
      }
      const customToast = onResult?.(result);
      if (result.warning) onToast(String(result.warning), "info");
      else onToast(customToast ?? success, "success");
      return true;
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), "error");
      return false;
    } finally {
      // A failed launch can still have released the human lease.
      try {
        await onRefresh();
      } catch (error) {
        onToast(error instanceof Error ? error.message : String(error), "error");
      } finally {
        setBusy(false);
      }
    }
  }

  return { busy, run };
}
