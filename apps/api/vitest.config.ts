import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Integration tests start real containers, which can be slow on the first image pull.
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
