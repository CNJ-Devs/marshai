import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["./tests/global-setup.ts"],
    // Fixtures start independent sessions, including when CI runs inside an executor.
    env: { MARSHAI_ROLE: "", MARSHAI_DEPTH: "", MARSHAI_TASK_ID: "", MARSHAI_MAX_DEPTH: "" },
    include: ["tests/e2e/**/*.e2e.test.ts"],
    testTimeout: 30_000,
  },
});
