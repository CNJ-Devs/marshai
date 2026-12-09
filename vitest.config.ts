import os from "node:os";
import { defineConfig } from "vitest/config";

const cpus = os.availableParallelism();
const workerCount = cpus <= 2 ? cpus : Math.min(Math.max(cpus - 1, 2), 8);

export default defineConfig({
  test: {
    environment: "node",
    pool: "threads",
    minWorkers: workerCount,
    maxWorkers: workerCount,
    globalSetup: ["./tests/global-setup.ts"],
    isolate: false,
    // Fixtures start independent sessions, including when CI runs inside an executor.
    env: { MARSHAI_ROLE: "", MARSHAI_DEPTH: "", MARSHAI_TASK_ID: "", MARSHAI_MAX_DEPTH: "" },
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e/**"],
  },
});
