import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import type { TestSpecification } from 'vitest/node';

// The hooks create databases, several files at once.
// Files share the workers' processes: a new one for each file costs one or two seconds a file.
const shared = { testTimeout: 20_000, hookTimeout: 60_000, isolate: false };

// Past four workers the tests and the database server (and, on this PC, the virus scanner that watches every file it
// makes) fight for the same cores. With a second full run beside this one, a database then takes ten times as long to
// make, and hooks run out of time. Smaller machines keep vitest's default.
const maxWorkers = Math.min(4, availableParallelism() - 1);

// db/finished first, whatever vitest remembers of earlier runs: it waits until the server has written out all that the run
// has made so far. That took 4 seconds at the start of a full run, and 7 and 17 minutes at its end.
class FinishedFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const first = (file: TestSpecification) => file.moduleId.endsWith('/tests/db/finished.test.ts');
    return (await super.sort(files)).sort((a, b) => Number(first(b)) - Number(first(a)));
  }
}

export default defineConfig({
  envDir: false, // Vite reads .env by itself, and the owner's is not for the tests
  test: {
    maxWorkers,
    sequence: { sequencer: FinishedFirst },
    projects: [
      { test: { ...shared, name: 'code', include: ['tests/**/*.test.ts'], exclude: ['tests/browser/**'], globalSetup: 'tests/helpers/empty-cluster.ts', sequence: { groupOrder: 0 } } },
      // After the others: beside them the walk takes three times as long and passes its one-minute limit. The five files
      // side by side on any machine: they mostly wait, for a page or for a stated number of seconds.
      { test: { ...shared, name: 'browser', include: ['tests/browser/**/*.test.ts'], globalSetup: 'tests/browser/pages.ts', maxWorkers: 5, sequence: { groupOrder: 1 } } },
    ],
  },
});
