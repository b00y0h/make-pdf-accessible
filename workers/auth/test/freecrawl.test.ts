import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  claimFreeCrawl,
  claimFreeCrawlPage,
  isFreeCrawlToken,
} from '../src/freecrawl.ts';

const TOKEN = 'A'.repeat(43);
const TENANT = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';
const USER = '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

interface Seen {
  sql: string;
  values?: unknown[];
}

/** A pool whose one client answers each statement from `answer`, and records them all. */
function fakePool(answer: (sql: string) => Record<string, unknown>[]) {
  const seen: Seen[] = [];
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      seen.push({ sql, values });
      return { rows: answer(sql) };
    },
    release: () => undefined,
  };
  return {
    seen,
    pool: { connect: async () => client } as unknown as pg.Pool,
  };
}

const row = (expires = '2099-01-01T00:00:00Z') => ({
  id: 'f1',
  tenant_id: TENANT,
  site_id: 's1',
  crawl_id: 'c1',
  expires_at: expires,
});

describe('free crawl claim tokens', () => {
  it('accepts the pipeline Worker’s tokens only', () => {
    expect(isFreeCrawlToken(TOKEN)).toBe(true);
    expect(isFreeCrawlToken('a-b_c'.repeat(8) + 'abc')).toBe(true);
    for (const bad of [
      '',
      'A'.repeat(42),
      'A'.repeat(44),
      `${'A'.repeat(42)}=`,
      42,
      null,
    ]) {
      expect(isFreeCrawlToken(bad)).toBe(false);
    }
  });
});

describe('claiming a free crawl', () => {
  it('makes the person the owner and the tenant they sign in to', async () => {
    const { pool, seen } = fakePool((sql) => {
      if (sql.startsWith('SELECT id, tenant_id')) return [row()];
      if (sql.includes('UPDATE free_crawls')) return [{ id: 'f1' }];
      if (sql.startsWith('SELECT name')) return [{ name: 'example.edu' }];
      return [];
    });
    const claimed = await claimFreeCrawl(pool, USER, TOKEN);
    expect(claimed).toEqual({
      tenantId: TENANT,
      name: 'example.edu',
      siteId: 's1',
      crawlId: 'c1',
    });
    // Looked up by the token, then claimed with the tenant and the person set.
    const settings = seen
      .filter((s) => s.sql.startsWith('SELECT set_config'))
      .map((s) => s.values);
    expect(settings).toContainEqual(['app.claim_token', TOKEN]);
    expect(settings).toContainEqual(['app.tenant_id', TENANT]);
    expect(settings).toContainEqual(['app.user_id', USER]);
    const membership = seen.find((s) =>
      s.sql.includes('INSERT INTO memberships')
    );
    expect(membership?.sql).toContain("'owner'");
    expect(membership?.sql).toContain('preferred_at = now()');
  });

  it('refuses a used, unknown or expired link', async () => {
    const used = fakePool((sql) => (sql.startsWith('SELECT id') ? [] : []));
    await expect(claimFreeCrawl(used.pool, USER, TOKEN)).rejects.toMatchObject({
      status: 404,
    });
    const expired = fakePool((sql) =>
      sql.startsWith('SELECT id') ? [row('2020-01-01T00:00:00Z')] : []
    );
    await expect(
      claimFreeCrawl(expired.pool, USER, TOKEN)
    ).rejects.toMatchObject({
      status: 410,
    });
    const raced = fakePool((sql) =>
      sql.startsWith('SELECT id') ? [row()] : []
    );
    await expect(claimFreeCrawl(raced.pool, USER, TOKEN)).rejects.toMatchObject(
      {
        status: 409,
      }
    );
    await expect(
      claimFreeCrawl(raced.pool, USER, 'nope')
    ).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('the free crawl claim page', () => {
  it('sends a signed-out visitor to create an account and back, then opens the dashboard', () => {
    const page = claimFreeCrawlPage();
    expect(page).toContain("'/sign-in?mode=signup&redirect='");
    expect(page).toContain('/v1/free-crawl/claim');
    expect(page).toContain("'/dashboard?welcome=free-crawl&site='");
    expect(page).toContain('name="referrer" content="no-referrer"');
  });
});
