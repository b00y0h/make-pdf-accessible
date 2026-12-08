import { describe, expect, it } from 'vitest';
import { requirePermission } from '../src/auth.ts';
import {
  type BatchAnswer,
  BATCH_BUDGET,
  TRIAGE_PAGE,
  type TriageAnswer,
  runCrawl,
} from '../src/crawl.ts';
import {
  crawlCap,
  isCrawlPath,
  matchCrawlRoute,
  resumeInstanceId,
  crawlQueue,
} from '../src/crawls.ts';

const SITE = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';
const CRAWL = '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

/** A step that runs its callback once, as the runtime does on the first try. */
function fakeStep() {
  const names: string[] = [];
  return {
    names,
    step: {
      do: (async (name: string, ...rest: unknown[]) => {
        names.push(name);
        const fn = rest[rest.length - 1] as () => Promise<unknown>;
        return fn();
      }) as never,
    },
  };
}

const triagePage = (items: number, next: string | null): TriageAnswer => ({
  items,
  decided: items,
  unchanged: 0,
  kept_staff: 0,
  by_decision: {},
  next_after: next,
});
const noTriage = async () => triagePage(0, null);
const noDrift = async () => 0;

const answer = (status: BatchAnswer['status']): BatchAnswer => ({
  crawl_id: CRAWL,
  status,
  stats: {},
});

describe('runCrawl', () => {
  it('runs batches until the crawl completes', async () => {
    const { step, names } = fakeStep();
    const statuses: BatchAnswer['status'][] = [
      'running',
      'running',
      'completed',
    ];
    const budgets: number[] = [];
    const failed: string[] = [];
    const result = await runCrawl(step, {
      batch: async (budget) => {
        budgets.push(budget);
        return answer(statuses.shift()!);
      },
      announce: noDrift,
      fail: async (reason) => void failed.push(reason),
      triage: noTriage,
    });
    expect(result).toEqual({
      status: 'completed',
      batches: 3,
      triaged: { items: 0, decided: 0 },
      drift: 0,
    });
    expect(names).toEqual([
      'batch 1',
      'batch 2',
      'batch 3',
      'triage 1',
      'announce drift',
    ]);
    expect(budgets).toEqual([BATCH_BUDGET, BATCH_BUDGET, BATCH_BUDGET]);
    expect(failed).toEqual([]);
  });

  it('stops when the crawl is cancelled', async () => {
    const { step } = fakeStep();
    const result = await runCrawl(step, {
      batch: async () => answer('cancelled'),
      announce: noDrift,
      fail: async () => undefined,
      triage: async () => {
        throw new Error('a cancelled crawl is not triaged');
      },
    });
    expect(result.status).toBe('cancelled');
    expect(result.triaged).toBeNull();
  });

  it('marks the crawl failed and rethrows when a batch fails', async () => {
    const { step, names } = fakeStep();
    const failed: string[] = [];
    await expect(
      runCrawl(step, {
        batch: async () => {
          throw new Error('CRAWL_NOT_FOUND: no such crawl');
        },
        announce: noDrift,
        fail: async (code, message) => void failed.push(`${code} ${message}`),
        triage: noTriage,
      })
    ).rejects.toThrow(/CRAWL_NOT_FOUND/);
    // the reason is kept with its message, for GET /v1/crawls/:id
    expect(failed).toEqual(['CRAWL_NOT_FOUND no such crawl']);
    expect(names).toEqual(['batch 1', 'mark failed']);
  });

  it('gives up after the batch limit', async () => {
    const { step } = fakeStep();
    const failed: string[] = [];
    const result = await runCrawl(
      step,
      {
        batch: async () => answer('running'),
        announce: noDrift,
        fail: async (reason) => void failed.push(reason),
        triage: noTriage,
      },
      3
    );
    expect(result).toEqual({ status: 'failed', batches: 3, triaged: null });
    expect(failed).toEqual(['TOO_MANY_BATCHES']);
  });
});

describe('triage after a crawl', () => {
  it('pages through the items with the cursor the service returns', async () => {
    const { step, names } = fakeStep();
    const calls: [string | null, number][] = [];
    const pages = [triagePage(1000, 'id-1000'), triagePage(7, null)];
    const result = await runCrawl(step, {
      batch: async () => answer('completed'),
      announce: noDrift,
      fail: async () => undefined,
      triage: async (after, limit) => {
        calls.push([after, limit]);
        return pages.shift()!;
      },
    });
    expect(calls).toEqual([
      [null, TRIAGE_PAGE],
      ['id-1000', TRIAGE_PAGE],
    ]);
    expect(names).toEqual([
      'batch 1',
      'triage 1',
      'triage 2',
      'announce drift',
    ]);
    expect(result.triaged).toEqual({ items: 1007, decided: 1007 });
  });

  it('leaves the crawl completed when triage fails', async () => {
    const { step } = fakeStep();
    const failed: string[] = [];
    const result = await runCrawl(step, {
      batch: async () => answer('completed'),
      announce: noDrift,
      fail: async (reason) => void failed.push(reason),
      triage: async () => {
        throw new Error('INTERNAL: /triage-batch failed');
      },
    });
    expect(result).toEqual({
      status: 'completed',
      batches: 1,
      triaged: null,
      drift: 0,
    });
    expect(failed).toEqual([]);
  });
});

describe('inventory.drift after a crawl', () => {
  it('leaves the crawl completed when sending fails', async () => {
    const { step } = fakeStep();
    const result = await runCrawl(step, {
      batch: async () => answer('completed'),
      triage: noTriage,
      announce: async () => {
        throw new Error('queue down');
      },
      fail: async () => undefined,
    });
    expect(result.status).toBe('completed');
    expect(result.drift).toBeNull();
  });

  it('is not sent for a cancelled crawl', async () => {
    const { step, names } = fakeStep();
    await runCrawl(step, {
      batch: async () => answer('cancelled'),
      triage: noTriage,
      announce: async () => {
        throw new Error('not for a cancelled crawl');
      },
      fail: async () => undefined,
    });
    expect(names).not.toContain('announce drift');
  });
});

describe('crawl routes', () => {
  it('matches the routes in the PRD and the cancel route', () => {
    expect(matchCrawlRoute('POST', `/v1/sites/${SITE}/crawls`)).toEqual({
      kind: 'start',
      siteId: SITE,
    });
    expect(matchCrawlRoute('GET', `/v1/sites/${SITE}/crawls`)).toEqual({
      kind: 'list',
      siteId: SITE,
    });
    expect(matchCrawlRoute('GET', `/v1/sites/${SITE}/crawls/${CRAWL}`)).toEqual(
      { kind: 'get', siteId: SITE, crawlId: CRAWL }
    );
    expect(matchCrawlRoute('GET', `/v1/crawls/${CRAWL}`)).toEqual({
      kind: 'get',
      crawlId: CRAWL,
    });
    expect(matchCrawlRoute('POST', `/v1/crawls/${CRAWL}/cancel`)).toEqual({
      kind: 'cancel',
      crawlId: CRAWL,
    });
    expect(matchCrawlRoute('POST', `/v1/crawls/${CRAWL}/resume`)).toEqual({
      kind: 'resume',
      crawlId: CRAWL,
    });
    expect(matchCrawlRoute('GET', `/v1/crawls/${CRAWL}/resume`)).toBeNull();
    expect(matchCrawlRoute('DELETE', `/v1/crawls/${CRAWL}`)).toBeNull();
    expect(matchCrawlRoute('GET', `/v1/jobs/${CRAWL}`)).toBeNull();
  });

  it('leaves other paths to the jobs API', () => {
    expect(isCrawlPath(`/v1/crawls/${CRAWL}/cancel`)).toBe(true);
    expect(isCrawlPath(`/v1/crawls/${CRAWL}/resume`)).toBe(true);
    expect(isCrawlPath(`/v1/sites/${SITE}/crawls`)).toBe(true);
    expect(isCrawlPath('/v1/jobs')).toBe(false);
    expect(isCrawlPath(`/v1/sites/${SITE}`)).toBe(false);
  });

  it('gives each resume its own Workflow instance id', () => {
    expect(resumeInstanceId(CRAWL, 0)).toBe(CRAWL);
    expect(resumeInstanceId(CRAWL, 2)).toBe(`${CRAWL}-r2`);
  });

  it('caps a crawl by plan, and an unknown plan as free', () => {
    expect(crawlCap('team')).toBe(20_000);
    expect(crawlCap('campus')).toBe(250_000);
    expect(crawlCap('free')).toBe(1_000);
    expect(crawlCap('mystery')).toBe(1_000);
    expect(crawlCap(null)).toBe(1_000);
  });
});

describe('inventory permissions', () => {
  const key = (permissions: string[]) => ({
    kind: 'api_key' as const,
    tenantId: 't',
    userId: null,
    permissions,
  });

  it('accepts the scope, its dotted spelling or admin on an API key', () => {
    expect(() =>
      requirePermission(key(['inventory:write']), 'inventory:write')
    ).not.toThrow();
    expect(() =>
      requirePermission(key(['inventory.read']), 'inventory:read')
    ).not.toThrow();
    expect(() =>
      requirePermission(key(['admin']), 'inventory:write')
    ).not.toThrow();
  });

  it('refuses a key with only job scopes', () => {
    expect(() =>
      requirePermission(key(['jobs:read', 'jobs:write']), 'inventory:read')
    ).toThrow(/inventory:read/);
  });

  it('does not let a person through on the word admin', () => {
    expect(() =>
      requirePermission(
        { kind: 'session', tenantId: 't', userId: 'u', permissions: ['admin'] },
        'inventory:write'
      )
    ).toThrow();
  });
});

describe('crawl queue', () => {
  const started = '2026-12-08T00:00:00Z';
  const at = (seconds: number) => Date.parse(started) + seconds * 1000;
  const counts = (pending: number, recent: number, found = 900) => ({
    found,
    pending,
    failed: 7,
    recent,
  });

  it("estimates the time left at the last ten minutes' pace", () => {
    // 1,200 done in the last 600 s is 2 a second, so 300 pending take 150 s; the
    // whole run's slower pace (600 in an hour) does not count
    const crawl = {
      status: 'running',
      started_at: started,
      pages_fetched: 600,
    };
    expect(crawlQueue(crawl, counts(300, 1200), at(3600))).toEqual({
      found: 900,
      pending: 300,
      failed: 7,
      eta_seconds: 150,
    });
  });

  it('takes the pace since the start when the crawl is younger than the window', () => {
    const crawl = { status: 'running', started_at: started, pages_fetched: 60 };
    expect(crawlQueue(crawl, counts(120, 60), at(60)).eta_seconds).toBe(120);
  });

  it('falls back to the whole run when no URL has a done time', () => {
    const crawl = {
      status: 'running',
      started_at: started,
      pages_fetched: 600,
    };
    expect(crawlQueue(crawl, counts(300, 0), at(600)).eta_seconds).toBe(300);
  });

  it('has no estimate before the first fetch or once the crawl stopped', () => {
    const fresh = { status: 'running', started_at: started, pages_fetched: 0 };
    expect(crawlQueue(fresh, counts(1, 0, 1), at(30)).eta_seconds).toBeNull();
    const queued = { status: 'queued', started_at: null, pages_fetched: 0 };
    expect(crawlQueue(queued, counts(0, 0, 0), at(30)).eta_seconds).toBeNull();
    const failed = {
      status: 'failed',
      started_at: started,
      pages_fetched: 300,
    };
    expect(crawlQueue(failed, counts(200, 5), at(600)).eta_seconds).toBeNull();
  });
});

describe('crawl failures route', () => {
  it("lists a crawl's failed URLs over GET only", () => {
    const id = '72d0d37a-e700-421e-a32b-8a54ab9e169a';
    expect(matchCrawlRoute('GET', `/v1/crawls/${id}/failures`)).toEqual({
      kind: 'failures',
      crawlId: id,
    });
    expect(matchCrawlRoute('POST', `/v1/crawls/${id}/failures`)).toBeNull();
    expect(isCrawlPath(`/v1/crawls/${id}/failures`)).toBe(true);
  });
});
