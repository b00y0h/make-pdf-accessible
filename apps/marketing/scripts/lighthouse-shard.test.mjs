// Tests for scripts/lighthouse-shard.mjs, which splits the Lighthouse budgets job into matrix
// shards. Run with `pnpm --filter mpa-marketing test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shardUrls, shardConfig } from './lighthouse-shard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const config = JSON.parse(
  readFileSync(join(root, 'lighthouserc.json'), 'utf8')
);
const URLS = config.ci.collect.url;

const workflow = readFileSync(
  join(root, '../../.github/workflows/marketing-site.yml'),
  'utf8'
);
const matrix = workflow.match(/^ {8}shard: \[([\d, ]+)\]$/m);
const SHARDS = matrix ? matrix[1].split(',').map((s) => Number(s.trim())) : [];

test('the workflow matrix lists shards 1..n', () => {
  assert.ok(SHARDS.length > 1, 'shard matrix not found in marketing-site.yml');
  assert.deepEqual(
    SHARDS,
    SHARDS.map((_, i) => i + 1)
  );
});

test('the workflow shards cover every route exactly once, none empty', () => {
  const total = SHARDS.length;
  const seen = [];
  for (let index = 0; index < total; index++) {
    const urls = shardUrls(URLS, index, total);
    assert.ok(urls.length > 0, `shard ${index} is empty`);
    seen.push(...urls);
  }
  assert.deepEqual([...seen].sort(), [...URLS].sort());
  assert.equal(seen.length, URLS.length);
});

test('a shard keeps assertions, numberOfRuns and staticDistDir unchanged', () => {
  const sharded = shardConfig(config, 0, 2);
  assert.deepEqual(sharded.ci.assert, config.ci.assert);
  assert.equal(sharded.ci.collect.numberOfRuns, config.ci.collect.numberOfRuns);
  assert.equal(
    sharded.ci.collect.staticDistDir,
    config.ci.collect.staticDistDir
  );
  assert.deepEqual(sharded.ci.upload, config.ci.upload);
  assert.deepEqual(sharded.ci.collect.url, shardUrls(URLS, 0, 2));
  assert.deepEqual(config.ci.collect.url, URLS, 'source config not mutated');
});

test('round-robin assignment', () => {
  assert.deepEqual(shardUrls(['a', 'b', 'c', 'd', 'e'], 0, 2), ['a', 'c', 'e']);
  assert.deepEqual(shardUrls(['a', 'b', 'c', 'd', 'e'], 1, 2), ['b', 'd']);
  assert.deepEqual(shardUrls(['a', 'b'], 0, 1), ['a', 'b']);
});

test('rejects bad or empty shards', () => {
  assert.throws(() => shardUrls(['a', 'b'], 0, 3), /leave a shard empty/);
  assert.throws(() => shardUrls(['a', 'b'], 2, 2), /shard index/);
  assert.throws(() => shardUrls(['a', 'b'], -1, 2), /shard index/);
  assert.throws(() => shardUrls(['a', 'b'], Number.NaN, 2), /shard index/);
  assert.throws(() => shardUrls(['a', 'b'], 0, 0), /shard total/);
});
