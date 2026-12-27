import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

// The hooks create and drop databases. Dropping one waits for the disk, and several files finish together.
// Files share the workers' processes: a new one for each file costs one or two seconds a file.
const shared = { testTimeout: 20_000, hookTimeout: 60_000, isolate: false };

// Past four workers the tests and the database server (and, on this PC, the virus scanner that watches every file it
// makes) fight for the same cores. With a second full run beside this one, a database then takes ten times as long to
// make, and hooks run out of time. Smaller machines keep vitest's default.
const maxWorkers = Math.min(4, availableParallelism() - 1);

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
