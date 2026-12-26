import { defineConfig } from 'vitest/config';

// The hooks create and drop databases. Dropping one waits for the disk, and several files finish together.
const shared = { testTimeout: 20_000, hookTimeout: 60_000 };

export default defineConfig({
  test: {
    projects: [
      { test: { ...shared, name: 'code', include: ['tests/**/*.test.ts'], exclude: ['tests/browser/**'], sequence: { groupOrder: 0 } } },
      // Alone, after the others: beside them the walk takes three times as long and passes its one-minute limit.
      { test: { ...shared, name: 'browser', include: ['tests/browser/**/*.test.ts'], sequence: { groupOrder: 1 } } },
    ],
  },
});
