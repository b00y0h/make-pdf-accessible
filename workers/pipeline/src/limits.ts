// Each plan's limits, from the plan_limits table (services/db 0016): the one place they are
// set. FALLBACK_LIMITS holds the same values, for a plan that has no row; change a limit in
// a migration, and here to match.
import type { Tx } from './db.ts';
import type { Tier } from './env.ts';

export const TIERS: readonly Tier[] = [
  'free',
  'starter',
  'team',
  'campus',
  'system',
];

export interface PlanLimits {
  plan: Tier;
  /** Pages the plan includes. */
  includedPages: number;
  /** 'once': a hard cap for the tenant's life. 'year': per allowance year, then overage. */
  includedPer: 'once' | 'year';
  /** Page steps in flight per job. */
  pageConcurrency: number;
  /** Jobs running at once. Recorded, not enforced yet. */
  concurrentJobs: number;
  /** Pages one crawl may fetch. */
  crawlMaxPages: number;
}

export const FALLBACK_LIMITS: Readonly<Record<Tier, PlanLimits>> = {
  free: {
    plan: 'free',
    includedPages: 50,
    includedPer: 'once',
    pageConcurrency: 10,
    concurrentJobs: 1,
    crawlMaxPages: 1_000,
  },
  starter: {
    plan: 'starter',
    includedPages: 1_500,
    includedPer: 'year',
    pageConcurrency: 20,
    concurrentJobs: 3,
    crawlMaxPages: 5_000,
  },
  team: {
    plan: 'team',
    includedPages: 0,
    includedPer: 'year',
    pageConcurrency: 50,
    concurrentJobs: 10,
    crawlMaxPages: 20_000,
  },
  campus: {
    plan: 'campus',
    includedPages: 0,
    includedPer: 'year',
    pageConcurrency: 200,
    concurrentJobs: 25,
    crawlMaxPages: 250_000,
  },
  system: {
    plan: 'system',
    includedPages: 0,
    includedPer: 'year',
    pageConcurrency: 500,
    concurrentJobs: 50,
    crawlMaxPages: 450_000,
  },
};

/** A plan name as stored; anything unknown counts as free. */
export function asTier(plan: string | null | undefined): Tier {
  return TIERS.includes(plan as Tier) ? (plan as Tier) : 'free';
}

export interface PlanLimitsRow extends Record<string, unknown> {
  plan: string;
  included_pages: number;
  included_per: string;
  page_concurrency: number;
  concurrent_jobs: number;
  crawl_max_pages: number;
}

export function fromRow(row: PlanLimitsRow): PlanLimits {
  return {
    plan: asTier(row.plan),
    includedPages: Number(row.included_pages),
    includedPer: row.included_per === 'once' ? 'once' : 'year',
    pageConcurrency: Number(row.page_concurrency),
    concurrentJobs: Number(row.concurrent_jobs),
    crawlMaxPages: Number(row.crawl_max_pages),
  };
}

/**
 * Pages a free website crawl from the marketing site may fetch (freecrawl.ts), whatever the
 * free plan's own crawl cap: HTML pages count, so this is pages of the site, not PDFs.
 */
export const FREE_CRAWL_MAX_PAGES = 10_000;

/** The limits of `plan`, from plan_limits, else FALLBACK_LIMITS. */
export async function planLimits(
  tx: Tx,
  plan: string | null | undefined
): Promise<PlanLimits> {
  const tier = asTier(plan);
  const rows = await tx.query<PlanLimitsRow>(
    `SELECT plan, included_pages, included_per, page_concurrency, concurrent_jobs,
            crawl_max_pages
       FROM plan_limits WHERE plan = $1`,
    [tier]
  );
  return rows[0] ? fromRow(rows[0]) : FALLBACK_LIMITS[tier];
}
