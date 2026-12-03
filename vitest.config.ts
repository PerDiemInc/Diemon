import { defineConfig } from 'vitest/config';

// Hermetic unit tests only: no simulator, no claude, no network. Some tests start small child processes,
// so the timeout is generous for a busy machine.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    pool: 'forks',
    maxWorkers: 2,
  },
});
