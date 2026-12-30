import { watchCancellation, type WorkerRequest, type WorkerResponse } from "./detached.js";
import { LegionEngine } from "./legion/engine.js";
import { TaskRunner } from "./runner.js";
import { WorktreeLeaseConflictError } from "./worktree-lease.js";

function reply(message: WorkerResponse): void {
  // A closing host can disappear between the connected check and the write.
  if (process.connected) process.send?.(message, () => {
    if (process.connected) process.disconnect();
  });
}

process.once("message", async (request: WorkerRequest) => {
  const options = { marshaiHome: request.home, configPath: request.configPath };
  const runner = new TaskRunner({ ...options, supervision: "worker" });
  try {
    const task = request.kind === "review"
      ? await runner.review({ ...request.params, waitMs: 0 })
      : request.kind === "resume"
        ? await runner.resume({ ...request.params, waitMs: 0 })
        : await runner.run({ ...request.params, waitMs: 0 });
    const stop = watchCancellation(task.taskId, request.home, () => {
      void runner.cancel(task.taskId);
    });
    reply({ task });
    const final = await runner.awaitCompletion(task.taskId);
    stop();
    const context = request.kind !== "review" && (request.params.legionContext ?? request.params.wargameContext);
    if (context && final) {
      const engine = new LegionEngine({
        ...options, runner: new TaskRunner({ ...options, supervision: "dispatch" }),
      });
      await engine.completeWorkerTask(context.legionId, context.memberName, final, context.reservationId);
    }
  } catch (err) {
    reply({
      error: err instanceof Error ? err.message : String(err),
      ...(err instanceof WorktreeLeaseConflictError ? { conflict: err.role } : {}),
    });
  }
});

if (process.connected) process.send?.("ready", () => {});
