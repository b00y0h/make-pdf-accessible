import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Unit tests run in Node: they cover the pure modules (keys, recipe, ingest checks, the page
// pool). The Workflow itself is exercised end to end by scripts/local/e2e.sh.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    alias: {
      'cloudflare:workflows': resolve(
        import.meta.dirname,
        'test/stubs/cloudflare-workflows.ts'
      ),
      '@cloudflare/containers': resolve(
        import.meta.dirname,
        'test/stubs/cloudflare-containers.ts'
      ),
      'cloudflare:workers': resolve(
        import.meta.dirname,
        'test/stubs/cloudflare-workers.ts'
      ),
    },
  },
});
