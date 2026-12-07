// The `crawl` Workflow and the `crawler` Container (Inventory Spec 2, ADR-0013).
//
// A crawl runs as a series of batches. Each batch is one Workflow step that asks the crawler
// service (services/crawler, `POST /crawl-batch`) to fetch up to BATCH_BUDGET URLs. All crawl
// state lives in Postgres (crawl_frontier, inventory_*, crawls), so any Container instance can
// run any batch, and a retried step picks up where the frontier stands. The loop ends when the
// service reports the crawl completed or cancelled. Cancelling sets crawls.status, which the
// service checks between fetches. A completed crawl is then triaged (services/triage) through
// the same service, a page of items per step; a failed triage leaves the crawl completed.
import { Container, getRandom } from '@cloudflare/containers';
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from 'cloudflare:workers';
import { withTenant } from './db.ts';
import type { Env, Tier } from './env.ts';
import { ensureOk, errorCodeOf } from './pipeline.ts';

export interface CrawlParams {
  tenantId: string;
  crawlId: string;
  /** The plan's cap on fetches for the whole crawl (PLAN_CRAWL_PAGES). */
  maxPages: number;
}

export interface TriageAnswer {
  items: number;
  decided: number;
  unchanged: number;
  kept_staff: number;
  by_decision: Record<string, number>;
  next_after: string | null;
}

export interface BatchAnswer {
  crawl_id: string;
  status: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
  stats: Record<string, number | boolean>;
}

/**
 * Fetches allowed per crawl by plan (Inventory & Triage PRD: Team 20,000, Campus 250,000,
 * System unlimited). The PRD names no free cap; 1,000 lets a free tenant see its inventory
 * start without crawling a whole site. System's "unlimited" is bounded by MAX_BATCHES.
 */
export const PLAN_CRAWL_PAGES: Record<Tier, number> = {
  free: 1_000,
  team: 20_000,
  campus: 250_000,
  system: 450_000,
};

/** URLs fetched per batch (the service allows up to 1,000). */
export const BATCH_BUDGET = 500;

/**
 * Batches per crawl. A Workflow instance has a step limit (1,024 by default); this and
 * MAX_TRIAGE_PAGES leave room under it. 900 batches of 500 is 450,000 fetches, past Campus.
 */
export const MAX_BATCHES = 900;

/** Items triaged per step, and steps per crawl: up to 100,000 items. */
export const TRIAGE_PAGE = 1_000;
export const MAX_TRIAGE_PAGES = 100;

const BATCH_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: '30 seconds', backoff: 'exponential' },
  timeout: '15 minutes',
};

const FINISHED = new Set(['completed', 'cancelled', 'failed']);

export interface CrawlDeps {
  /** Runs one batch through the crawler service. */
  batch(budget: number): Promise<BatchAnswer>;
  /** Marks the crawl failed unless it already ended. */
  fail(reason: string): Promise<void>;
  /** Triages one page of the site's items, after the item id `after`. */
  triage(after: string | null, limit: number): Promise<TriageAnswer>;
}

export interface CrawlOutcome {
  status: string;
  batches: number;
  /** Decisions written after a completed crawl; null when triage did not run or failed. */
  triaged: { items: number; decided: number } | null;
}

/** The Workflow's loop, apart from the runtime so it can be unit tested. */
export async function runCrawl(
  step: Pick<WorkflowStep, 'do'>,
  deps: CrawlDeps,
  maxBatches = MAX_BATCHES
): Promise<CrawlOutcome> {
  let status = 'failed';
  let batches = maxBatches;
  try {
    for (let n = 1; n <= maxBatches; n++) {
      const answer = await step.do(`batch ${n}`, BATCH_STEP, () =>
        deps.batch(BATCH_BUDGET)
      );
      if (FINISHED.has(answer.status)) {
        status = answer.status;
        batches = n;
        break;
      }
    }
  } catch (error) {
    const code = errorCodeOf(error);
    await step.do('mark failed', () => deps.fail(code));
    throw error;
  }
  if (status === 'failed') {
    await step.do('mark failed', () => deps.fail('TOO_MANY_BATCHES'));
    return { status, batches, triaged: null };
  }
  if (status !== 'completed') return { status, batches, triaged: null };
  return { status, batches, triaged: await triageSite(step, deps) };
}

async function triageSite(
  step: Pick<WorkflowStep, 'do'>,
  deps: CrawlDeps
): Promise<CrawlOutcome['triaged']> {
  const totals = { items: 0, decided: 0 };
  let after: string | null = null;
  try {
    for (let n = 1; n <= MAX_TRIAGE_PAGES; n++) {
      const from: string | null = after;
      const page: TriageAnswer = await step.do(`triage ${n}`, BATCH_STEP, () =>
        deps.triage(from, TRIAGE_PAGE)
      );
      totals.items += page.items;
      totals.decided += page.decided;
      after = page.next_after;
      if (!after) return totals;
    }
    return totals;
  } catch (error) {
    // The inventory is complete either way; POST /v1/triage/run can decide the rest.
    console.error('triage after the crawl failed', error);
    return null;
  }
}

export class CrawlWorkflow extends WorkflowEntrypoint<Env, CrawlParams> {
  override async run(
    event: Readonly<WorkflowEvent<CrawlParams>>,
    step: WorkflowStep
  ) {
    const { tenantId, crawlId, maxPages } = event.payload;
    const env = this.env;
    return runCrawl(step, {
      async batch(budget) {
        const response = await ensureOk(
          await callCrawler(env, '/crawl-batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tenant_id: tenantId,
              crawl_id: crawlId,
              budget,
              max_pages: maxPages,
            }),
          }),
          'crawl batch'
        );
        return (await response.json()) as BatchAnswer;
      },
      async triage(after, limit) {
        const response = await ensureOk(
          await callCrawler(env, '/triage-batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tenant_id: tenantId,
              crawl_id: crawlId,
              limit,
              ...(after ? { after } : {}),
            }),
          }),
          'triage'
        );
        return (await response.json()) as TriageAnswer;
      },
      async fail(reason) {
        console.error(`crawl ${crawlId} failed: ${reason}`);
        await withTenant(env, tenantId, (tx) =>
          tx.query(
            `UPDATE crawls SET status = 'failed', finished_at = now()
              WHERE id = $1 AND status IN ('queued', 'running')`,
            [crawlId]
          )
        );
      },
    });
  }
}

/**
 * The crawler service as a Cloudflare Container. It connects to Postgres itself as the app
 * role (RLS applies; each batch sets the tenant), so it needs CRAWLER_DATABASE_URL: a
 * Container cannot use the Worker's Hyperdrive binding.
 */
export class CrawlerContainer extends Container<Env> {
  override defaultPort = 8081;
  override sleepAfter = '2m';

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx as DurableObjectState<Record<string, never>>, env);
    this.envVars = { DATABASE_URL: env.CRAWLER_DATABASE_URL ?? '' };
  }
}

const CRAWLER_INSTANCES = 4;

export async function callCrawler(
  env: Env,
  path: string,
  init: RequestInit
): Promise<Response> {
  if (env.CRAWLER_URL) return fetch(new URL(path, env.CRAWLER_URL), init);
  if (!env.CRAWLER) throw new Error('no crawler: set CRAWLER_URL or CRAWLER');
  const stub = await getRandom(
    env.CRAWLER as unknown as DurableObjectNamespace<CrawlerContainer>,
    CRAWLER_INSTANCES
  );
  return stub.fetch(new Request(`http://crawler${path}`, init));
}
