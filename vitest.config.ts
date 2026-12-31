import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const cpus = os.availableParallelism();
const workerCount = cpus <= 2 ? cpus : Math.min(Math.max(cpus - 1, 2), 8);

// On a fresh checkout Vitest estimates duration by file size, which underestimates Git-heavy suites.
const longSuites = new Set([
  "worktree-promote.test.ts", "worktree-safety-hardening.test.ts", "legion-state-hardening-114.test.ts",
  "steer.test.ts", "wargame.test.ts", "wargame-judge.test.ts", "takeover.test.ts",
  "claude-channels-and-tasks.test.ts", "isolated-profiles.test.ts", "codex-host.test.ts", "antigravity-sidecar.test.ts",
]);

class LongSuitesFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const ordered = await super.sort(files);
    const priority = (file: TestSpecification) => Number(longSuites.has(path.basename(file.moduleId)));
    return ordered.sort((a, b) => priority(b) - priority(a));
  }
}

export default defineConfig({
  test: {
    environment: "node",
    pool: "threads",
    minWorkers: workerCount,
    maxWorkers: workerCount,
    sequence: { sequencer: LongSuitesFirst },
    globalSetup: ["./tests/global-setup.ts"],
    isolate: false,
    // Fixtures start independent sessions, including when CI runs inside an executor.
    env: { MARSHAI_ROLE: "", MARSHAI_DEPTH: "", MARSHAI_TASK_ID: "", MARSHAI_MAX_DEPTH: "" },
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e/**"],
  },
});
