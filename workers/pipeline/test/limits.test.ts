import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FALLBACK_LIMITS,
  TIERS,
  asTier,
  fromRow,
  planLimits,
} from '../src/limits.ts';
import type { Tx } from '../src/db.ts';

const SEED = fileURLToPath(import.meta.url).replace(
  /workers\/pipeline\/test\/limits\.test\.ts$/,
  'services/db/src/mpa_db/migrations/sql/0016_plan_limits.sql'
);

/** The VALUES rows of the migration's INSERT, as plan_limits rows. */
function seededRows() {
  const sql = readFileSync(SEED, 'utf8');
  const rows = [
    ...sql.matchAll(
      /\('(\w+)',\s*(\d+),\s*'(\w+)',\s*(\d+),\s*(\d+),\s*(\d+)\)/g
    ),
  ];
  return rows.map((m) => ({
    plan: m[1]!,
    included_pages: Number(m[2]),
    included_per: m[3]!,
    page_concurrency: Number(m[4]),
    concurrent_jobs: Number(m[5]),
    crawl_max_pages: Number(m[6]),
  }));
}

describe('plan limits', () => {
  it('fall back to the same values the migration seeds, for every plan', () => {
    const rows = seededRows();
    expect(rows.map((r) => r.plan).sort()).toEqual([...TIERS].sort());
    for (const row of rows)
      expect(fromRow(row)).toEqual(FALLBACK_LIMITS[asTier(row.plan)]);
  });

  it('treat an unknown plan as free', () => {
    expect(asTier('mystery')).toBe('free');
    expect(asTier(null)).toBe('free');
    expect(asTier('campus')).toBe('campus');
  });

  it('come from the table when it has the row, else the fallback', async () => {
    const queries: unknown[][] = [];
    const tx = (rows: unknown[]) =>
      ({
        query: async (_sql: string, params: unknown[]) => {
          queries.push(params);
          return rows;
        },
      }) as unknown as Tx;
    const raised = {
      plan: 'team',
      included_pages: 0,
      included_per: 'year',
      page_concurrency: 80,
      concurrent_jobs: 12,
      crawl_max_pages: 30000,
    };
    expect((await planLimits(tx([raised]), 'team')).pageConcurrency).toBe(80);
    expect(await planLimits(tx([]), 'team')).toEqual(FALLBACK_LIMITS.team);
    await planLimits(tx([]), 'bogus');
    expect(queries.at(-1)).toEqual(['free']);
  });
});
