import { defineConfig } from "vitest/config";
import path from "path";

const root = __dirname;

export default defineConfig({
  root,
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    pool: "forks",
    poolOptions: { forks: { singleFork: false } },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/index.ts"],
      reporter: ["text", "json-summary", "lcov"],
      thresholds: {
        lines: 95,
        branches: 95,
        functions: 95,
        statements: 95,
      },
    },
  },
  resolve: {
    alias: {
      "@agentix-e/db-cluster/testing": path.resolve(
        root,
        "../cluster/src/testing/index.ts",
      ),
      "@agentix-e/db-cluster": path.resolve(root, "../cluster/src/index.ts"),
      "@agentix-e/db-adapters": path.resolve(root, "src/index.ts"),
    },
  },
});
