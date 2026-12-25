import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The hooks create and drop databases. Dropping one waits for the disk, and several files finish together.
  test: { include: ['tests/**/*.test.ts'], testTimeout: 20_000, hookTimeout: 60_000 },
});
