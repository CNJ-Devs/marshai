import os from "node:os";
import { defineConfig } from "vitest/config";

const workerCount = Math.max(os.availableParallelism() - 1, 4);

export default defineConfig({
  test: {
    environment: "node",
    pool: "threads",
    minWorkers: workerCount,
    maxWorkers: workerCount,
    isolate: false,
    // Fixtures start independent sessions, including when CI runs inside an executor.
    env: { MARSHAI_ROLE: "", MARSHAI_DEPTH: "", MARSHAI_TASK_ID: "", MARSHAI_MAX_DEPTH: "" },
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e/**"],
  },
});
