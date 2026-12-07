import { defineConfig } from 'vitest/config';

// Unit tests run in Node and cover src/edge.ts, the Worker's pure parts.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
});
