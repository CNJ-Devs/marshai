export type DashboardMainView = "legions" | "tasks" | "stats" | "commanders";

export function initialDashboardView(options: {
  view?: DashboardMainView;
  taskId?: string | null;
  legionId?: string | null;
  activeLegions: number;
  taskCount: number;
}): DashboardMainView {
  if (options.view) return options.view;
  if (options.taskId) return "tasks";
  if (options.legionId || options.activeLegions > 0) return "legions";
  return options.taskCount > 0 ? "tasks" : "legions";
}
