import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = dirname(fileURLToPath(import.meta.url));

/**
 * Private storage-engine conformance fixture: real PostgreSQL, MySQL and MongoDB
 * adapters exercising the published `runEngineConformance` suite. This config is
 * separate from the acceptance-suite config because it runs only in the CI job
 * that provides the three database services, and its coverage is reported under
 * `e2e/adapters/coverage` for the coverage gate.
 */
export default defineConfig({
  root,
  test: {
    globals: true,
    environment: 'node',
    include: ['adapters/src/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    pool: 'forks',
    poolOptions: { forks: { singleFork: false } },
    coverage: {
      provider: 'v8',
      reportsDirectory: 'adapters/coverage',
      include: ['adapters/src/**/*.ts'],
      exclude: ['adapters/src/**/*.test.ts', 'adapters/src/index.ts'],
      reporter: ['text', 'json-summary', 'lcov'],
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
      '@agentix-e/db-cluster/testing': resolve(root, '../packages/cluster/src/testing/index.ts'),
      '@agentix-e/db-cluster': resolve(root, '../packages/cluster/src/index.ts'),
    },
  },
});
