// Writes lighthouserc.shard.json: lighthouserc.json with collect.url cut down to one shard's
// routes, so the Lighthouse budgets job can run as parallel matrix jobs on separate runners.
// Each shard keeps the same assertions and numberOfRuns; only the URL list changes.
// Routes go round-robin (route i goes to shard i % total), so a new route in lighthouserc.json
// is covered without touching the workflow.
//
// Usage: node scripts/lighthouse-shard.mjs <index> <total>
//   index: 0-based, as GitHub's strategy.job-index gives it; total: strategy.job-total.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The routes for shard `index` of `total`. Throws on a bad shard or an empty one: with no
// URLs, LHCI would audit every HTML file in staticDistDir instead of nothing.
export function shardUrls(urls, index, total) {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error(`shard total must be a positive integer, got ${total}`);
  }
  if (!Number.isInteger(index) || index < 0 || index >= total) {
    throw new Error(`shard index must be 0..${total - 1}, got ${index}`);
  }
  if (total > urls.length) {
    throw new Error(
      `${total} shards for ${urls.length} routes would leave a shard empty; use at most ${urls.length}`
    );
  }
  return urls.filter((_, i) => i % total === index);
}

export function shardConfig(config, index, total) {
  return {
    ...config,
    ci: {
      ...config.ci,
      collect: {
        ...config.ci.collect,
        url: shardUrls(config.ci.collect.url, index, total),
      },
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [index, total] = process.argv.slice(2).map(Number);
  const root = fileURLToPath(new URL('..', import.meta.url));
  const config = JSON.parse(
    readFileSync(join(root, 'lighthouserc.json'), 'utf8')
  );
  const sharded = shardConfig(config, index, total);
  writeFileSync(
    join(root, 'lighthouserc.shard.json'),
    `${JSON.stringify(sharded, null, 2)}\n`
  );
  console.log(`Shard ${index + 1} of ${total}:`);
  for (const url of sharded.ci.collect.url) console.log(`  ${url}`);
}
