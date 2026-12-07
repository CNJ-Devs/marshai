import type {
  AdapterHealth,
  ExecutorAdapter,
  ExecutorProfileConfig,
  ResumeRequest,
  ReviewRequest,
  RunRequest,
  SpawnSpec,
  TaskPaths,
} from "../types.js";
import { checkCliVersion } from "./healthcheck.js";

function unimplementedError(operation: string): Error {
  return new Error(
    `The "antigravity" adapter does not yet implement "${operation}". It is a planned v2 extension point — implement src/adapters/antigravity.ts to enable it.`
  );
}

/** Planned v2 adapter stub for Antigravity CLI (`agy`). */
export class AntigravityAdapter implements ExecutorAdapter {
  readonly kind = "antigravity" as const;
  readonly supported = false;

  healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    return checkCliVersion(profile);
  }

  buildRunSpec(
    _req: RunRequest,
    _profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    throw unimplementedError("run");
  }

  buildResumeSpec(
    _req: ResumeRequest,
    _profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    throw unimplementedError("resume");
  }

  buildReviewSpec(
    _req: ReviewRequest,
    _profile: ExecutorProfileConfig,
    _paths: TaskPaths
  ): SpawnSpec {
    throw unimplementedError("review");
  }
}
