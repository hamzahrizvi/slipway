import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

// The hooks create and drop databases. Dropping one waits for the disk, and several files finish together.
const shared = { testTimeout: 20_000, hookTimeout: 60_000 };

// Past five workers the tests and the database server (and, on this PC, the virus scanner that watches every file it makes) fight
// for the same cores: a full run is no faster, but a database takes ten times as long to make, and the online
// set-up test, which starts a cluster of its own, runs out of time. Smaller machines keep vitest's default.
const maxWorkers = Math.min(5, availableParallelism() - 1);

export default defineConfig({
  test: {
    maxWorkers,
    projects: [
      { test: { ...shared, name: 'code', include: ['tests/**/*.test.ts'], exclude: ['tests/browser/**'], globalSetup: 'tests/helpers/empty-cluster.ts', sequence: { groupOrder: 0 } } },
      // Alone, after the others: beside them the walk takes three times as long and passes its one-minute limit.
      { test: { ...shared, name: 'browser', include: ['tests/browser/**/*.test.ts'], sequence: { groupOrder: 1 } } },
    ],
  },
});
