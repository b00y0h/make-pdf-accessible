// The `crawl` Workflow and the `crawler` Container (Inventory Spec 2, ADR-0013).
//
// A crawl runs as a series of batches. Each batch is one Workflow step that asks the crawler
// service (services/crawler, `POST /crawl-batch`) to fetch up to BATCH_BUDGET URLs. All crawl
// state lives in Postgres (crawl_frontier, inventory_*, crawls), so any Container instance can
// run any batch, and a retried step picks up where the frontier stands. The loop ends when the
// service reports the crawl completed or cancelled. Cancelling sets crawls.status, which the
// service checks between fetches. A completed crawl is then triaged (services/triage) through
// the same service, a page of items per step; a failed triage leaves the crawl completed.
// Last, a re-crawl that found new, changed or removed documents sends `inventory.drift` to the
// tenant's webhook endpoints (Inventory Spec 6). A site's first crawl sends none: everything
// in it is new.
import { Container, getRandom } from '@cloudflare/containers';
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from 'cloudflare:workers';
import { type Tx, withTenant } from './db.ts';
import { resendable, throughRestarts } from './restarts.ts';
import type { Env } from './env.ts';
import { ensureOk, errorCodeOf, errorMessageOf } from './pipeline.ts';
import { deliveriesFor, publicBase, sendAttempts } from './webhooks.ts';
import { notifyFreeCrawlReady } from './freecrawl.ts';

export interface CrawlParams {
  tenantId: string;
  crawlId: string;
  /** The plan's cap on fetches for the whole crawl (plan_limits.crawl_max_pages). */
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
 * System unlimited). The PRD names no free or Starter cap; Starter gets 5,000 (one small
 * site). 1,000 lets a free tenant see its inventory
 * start without crawling a whole site. System's "unlimited" is bounded by MAX_BATCHES.
 */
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
  /** Marks the crawl failed unless it already ended, keeping the reason. */
  fail(code: string, message?: string): Promise<void>;
  /** Triages one page of the site's items, after the item id `after`. */
  triage(after: string | null, limit: number): Promise<TriageAnswer>;
  /** Sends `inventory.drift` when the crawl found changes; the deliveries queued. */
  announce(): Promise<number>;
  /**
   * After a completed crawl: tells the visitor of a free crawl (freecrawl.ts) that the
   * inventory is ready. True when an e-mail went out. Optional so tests can leave it out.
   */
  ready?(): Promise<boolean>;
}

export interface CrawlOutcome {
  status: string;
  batches: number;
  /** Decisions written after a completed crawl; null when triage did not run or failed. */
  triaged: { items: number; decided: number } | null;
  /** inventory.drift deliveries queued; null when none was due or sending failed. */
  drift?: number | null;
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
    const message = errorMessageOf(error);
    await step.do('mark failed', () => deps.fail(code, message));
    throw error;
  }
  if (status === 'failed') {
    await step.do('mark failed', () =>
      deps.fail('TOO_MANY_BATCHES', `stopped after ${maxBatches} batches`)
    );
    return { status, batches, triaged: null };
  }
  if (status !== 'completed') return { status, batches, triaged: null };
  const triaged = await triageSite(step, deps);
  let drift: number | null = null;
  try {
    drift = await step.do('announce drift', BATCH_STEP, () => deps.announce());
  } catch (error) {
    // The crawl is complete either way; only the receivers miss this one.
    console.error('inventory.drift failed', error);
  }
  if (deps.ready) {
    // The last step, so instances already running when this shipped simply run it too.
    try {
      await step.do('free crawl ready', BATCH_STEP, () => deps.ready!());
    } catch (error) {
      console.error('free crawl ready notice failed', error);
    }
  }
  return { status, batches, triaged, drift };
}

/** New items listed by name in an inventory.drift payload; the counts cover the rest. */
export const DRIFT_ITEMS = 100;

interface DriftRow extends Record<string, unknown> {
  site_id: string;
  base_url: string;
  started_at: string;
  finished_at: string | null;
  pdfs_found: number;
  pdfs_new: number;
  pdfs_changed: number;
  pdfs_removed: number;
  earlier: boolean;
}

/**
 * Queues inventory.drift for a completed re-crawl that found new, changed or removed
 * documents. The crawl id is the event id, so a retried step adds no second delivery.
 */
export async function driftDeliveries(
  tx: Tx,
  tenantId: string,
  crawlId: string,
  base: string
): Promise<Awaited<ReturnType<typeof deliveriesFor>>> {
  const rows = await tx.query<DriftRow>(
    `SELECT c.site_id, s.base_url, c.started_at, c.finished_at, c.pdfs_found, c.pdfs_new,
            c.pdfs_changed, c.pdfs_removed,
            EXISTS (SELECT 1 FROM crawls p
                     WHERE p.site_id = c.site_id AND p.id <> c.id
                       AND p.status = 'completed' AND p.finished_at <= c.started_at) AS earlier
       FROM crawls c JOIN sites s ON s.id = c.site_id
      WHERE c.id = $1 AND c.status = 'completed'`,
    [crawlId]
  );
  const crawl = rows[0];
  if (!crawl || !crawl.earlier) return [];
  if (!crawl.pdfs_new && !crawl.pdfs_changed && !crawl.pdfs_removed) return [];
  // New rows are the ones first seen in this crawl; changed ones are only counted, as the
  // crawler keeps no per-crawl history of a row's hash.
  const items = await tx.query<{
    id: string;
    url: string;
    title: string | null;
  }>(
    `SELECT id, url, title FROM inventory_items
      WHERE site_id = $1 AND removed_at IS NULL AND first_seen_at >= $2
      ORDER BY first_seen_at, url
      LIMIT ${DRIFT_ITEMS}`,
    [crawl.site_id, crawl.started_at]
  );
  return deliveriesFor(tx, {
    id: crawlId,
    type: 'inventory.drift',
    created_at: new Date().toISOString(),
    tenant_id: tenantId,
    data: {
      site: {
        id: crawl.site_id,
        base_url: crawl.base_url,
        inventory_url: `${base}/v1/sites/${crawl.site_id}/inventory`,
      },
      crawl: {
        id: crawlId,
        finished_at: crawl.finished_at,
        pdfs_found: crawl.pdfs_found,
        pdfs_new: crawl.pdfs_new,
        pdfs_changed: crawl.pdfs_changed,
        pdfs_removed: crawl.pdfs_removed,
      },
      new_items: items,
      new_items_truncated: crawl.pdfs_new > items.length,
    },
  });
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
      async announce() {
        const sends = await withTenant(env, tenantId, (tx) =>
          driftDeliveries(tx, tenantId, crawlId, publicBase(env))
        );
        await sendAttempts(env, sends);
        return sends.length;
      },
      ready: () => notifyFreeCrawlReady(env, tenantId, crawlId),
      async fail(code, message) {
        console.error(`crawl ${crawlId} failed: ${code} ${message ?? ''}`);
        await withTenant(env, tenantId, (tx) =>
          tx.query(
            `UPDATE crawls SET status = 'failed', finished_at = now(),
                    error_code = $2, error_message = $3
              WHERE id = $1 AND status IN ('queued', 'running')`,
            [crawlId, code, message?.slice(0, 1000) ?? null]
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

/**
 * How long a batch call waits out a deploy (restarts.ts): a draining crawler finishes
 * its running batch (4 minutes by default) first, and this plus a batch stays under the
 * step's 15 minutes.
 */
export const CRAWLER_RESTART_BUDGET_MS = 8 * 60_000;

export async function callCrawler(
  env: Env,
  path: string,
  init: RequestInit
): Promise<Response> {
  const fresh = resendable(init);
  return throughRestarts(
    async () => {
      if (env.CRAWLER_URL)
        return fetch(new URL(path, env.CRAWLER_URL), fresh());
      if (!env.CRAWLER)
        throw new Error('no crawler: set CRAWLER_URL or CRAWLER');
      const stub = await getRandom(
        env.CRAWLER as unknown as DurableObjectNamespace<CrawlerContainer>,
        CRAWLER_INSTANCES
      );
      return stub.fetch(new Request(`http://crawler${path}`, fresh()));
    },
    {
      budgetMs: CRAWLER_RESTART_BUDGET_MS,
      onRestart: (reason, attempt) =>
        console.log(
          `crawler ${path}: restarting (${reason}), try ${attempt + 1}`
        ),
    }
  );
}
