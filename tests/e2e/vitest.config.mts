import { defineConfig } from "vitest/config";

// Run from the repo root by `tests/e2e/run.sh`, which provides the broker and the CLI binary.
export default defineConfig({
  test: {
    include: ["tests/e2e/**/*.e2e.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
