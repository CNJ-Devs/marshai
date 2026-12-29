import childProcess, { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExecutorLegionContext, ReviewTaskParams, ResumeTaskParams, RunTaskParams } from "./runner.js";
import type { TaskRecord } from "./types.js";
import { resolveSafeTaskFile } from "./ui/safe-fs.js";
import { WorktreeLeaseConflictError, type WorktreeLeaseRole } from "./worktree-lease.js";

// Candidates need supervisor callbacks without the collaborative Legion prompt prefix.
export interface WargameDispatchContext {
  wargameContext?: ExecutorLegionContext;
}

export type WorkerRequest = (
  | { kind: "run"; params: RunTaskParams & WargameDispatchContext }
  | { kind: "resume"; params: ResumeTaskParams & WargameDispatchContext }
  | { kind: "review"; params: ReviewTaskParams }
) & { home: string; configPath?: string };

export type WorkerResponse =
  | { task: TaskRecord }
  | { error: string; conflict?: WorktreeLeaseRole };

export async function startSupervisor(
  request: WorkerRequest,
  onExit: (taskId: string) => void
): Promise<TaskRecord | undefined> {
  if (process.platform === "win32") return undefined;
  const source = import.meta.url.endsWith(".ts");
  const entry = new URL(source ? "./detached-worker.ts" : "./detached-worker.js", import.meta.url);
  let worker: ChildProcess;
  try {
    worker = childProcess.fork(entry, [], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: source ? ["--import", "tsx"] : [],
    });
    await new Promise<void>((resolve, reject) => {
      const failed = () => reject(new Error("Supervisor could not load."));
      worker.once("error", reject);
      worker.once("exit", failed);
      worker.once("message", () => {
        worker.off("error", reject);
        worker.off("exit", failed);
        resolve();
      });
    });
  } catch (err) {
    // No request was sent, so running locally cannot duplicate a mutating task.
    console.error(`[marshai] Cannot start detached supervisor, running in-process: ${String(err)}`);
    return undefined;
  }

  return new Promise((resolve, reject) => {
    let taskId: string | undefined;
    worker.once("error", reject);
    worker.once("exit", (code, signal) => {
      if (taskId) onExit(taskId);
      else reject(new Error(`Task supervisor exited before startup (${signal ?? code}).`));
    });
    worker.once("message", (response: WorkerResponse) => {
      if ("error" in response) {
        reject(response.conflict ? new WorktreeLeaseConflictError(response.conflict) : new Error(response.error));
        return;
      }
      if (request.kind === "run" && request.params.taskId !== undefined &&
          request.params.taskId !== response.task.taskId) {
        reject(new Error("Supervisor returned a different reserved task ID."));
        return;
      }
      taskId = response.task.taskId;
      worker.unref();
      resolve(response.task);
    });
    // Transfer the launch claim before IPC. A Commander can exit while the supervisor
    // is warming a worktree, before the task has any metadata to reconcile.
    const handoff = request.kind !== "review" && (request.params.wargameContext?.onSupervisorReady ??
      (request.kind === "run" && request.params.legionContext?.onSupervisorReady));
    const send = () => worker.send(request, (err) => { if (err) reject(err); });
    if (handoff) {
      void handoff(worker.pid!).then(send).catch(err => {
        if (worker.connected) worker.disconnect();
        reject(err);
      });
    } else {
      send();
    }
  });
}

function cancelPath(taskId: string, home: string): string {
  const meta = resolveSafeTaskFile(taskId, "meta.json", home);
  if (!meta) throw new Error(`Missing or unsafe metadata for task "${taskId}".`);
  return path.join(path.dirname(meta), ".cancel");
}

export function requestCancellation(taskId: string, home: string): void {
  const file = cancelPath(taskId, home);
  try {
    fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !fs.lstatSync(file).isFile()) throw err;
  }
}

export function watchCancellation(taskId: string, home: string, cancel: () => void): () => void {
  // A task-local request also works when the OS forbids start-time probes.
  const timer = setInterval(() => {
    try {
      const file = cancelPath(taskId, home);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
      clearInterval(timer);
      cancel();
      fs.unlinkSync(file);
    } catch {
      // Never follow a redirected task directory.
    }
  }, 200);
  timer.unref();
  return () => clearInterval(timer);
}
