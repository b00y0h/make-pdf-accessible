// The crawl routes (Inventory & Triage PRD, API table). They live in this Worker because it
// holds the `crawl` Workflow binding; sites and the inventory are in inventory.ts.
//
//   POST /v1/sites/:id/crawls             start a crawl            inventory:write
//   GET  /v1/sites/:id/crawls             a site's recent crawls   inventory:read
//   GET  /v1/sites/:id/crawls/:crawl_id   one crawl's progress     inventory:read
//   GET  /v1/crawls/:crawl_id             the same, by crawl id    inventory:read
//        One crawl also carries `queue`: URLs found so far, how many are still to fetch,
//        and, while it runs, a rough `eta_seconds` at its pace so far. Pages it has not
//        reached yet link to more, so `pending` usually grows before it shrinks.
//   POST /v1/crawls/:crawl_id/cancel      cancel it                inventory:write
//   POST /v1/crawls/:crawl_id/resume      go on with a failed or   inventory:write
//                                         cancelled crawl from where it stopped
//   GET  /v1/crawls/:crawl_id/failures    URLs that failed, why,   inventory:read
//        and the pages linking to them; `reasons` totals them   ?cursor=<url>&limit=<1..500>
//
// A failed crawl keeps its reason in `error_code` and `error_message`. Resuming keeps its id
// and counts, starts a new Workflow instance (`<crawl id>-r<n>`) and takes up the frontier
// where it stands, so nothing already fetched is fetched again.
//
// A site runs one crawl at a time: starting another while one is queued or running answers
// 409 with the running crawl.
import { HttpError, json } from './api.ts';
import { type Principal, authenticate, requirePermission } from './auth.ts';
import type { CrawlParams } from './crawl.ts';
import { type Tx, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { isUuid } from './keys.ts';
import {
  asTier,
  FALLBACK_LIMITS,
  FREE_CRAWL_MAX_PAGES,
  planLimits,
} from './limits.ts';

const CRAWL_COLUMNS = `id, site_id, status, workflow_instance_id, started_at, finished_at,
  pages_fetched, pdfs_found, pdfs_new, pdfs_changed, pdfs_removed, errors,
  error_code, error_message, resumes, requested_by, created_at, updated_at`;

export interface CrawlRow extends Record<string, unknown> {
  id: string;
  site_id: string;
  status: string;
}

export type CrawlRoute =
  | { kind: 'start'; siteId: string }
  | { kind: 'list'; siteId: string }
  | { kind: 'get'; crawlId: string; siteId?: string }
  | { kind: 'cancel'; crawlId: string }
  | { kind: 'resume'; crawlId: string }
  | { kind: 'failures'; crawlId: string };

/** Which crawl route a method and path name, or null when none does. */
export function matchCrawlRoute(
  method: string,
  pathname: string
): CrawlRoute | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'v1') return null;
  if (parts[1] === 'sites' && parts[3] === 'crawls') {
    const siteId = parts[2]!;
    if (parts.length === 4) {
      if (method === 'POST') return { kind: 'start', siteId };
      if (method === 'GET') return { kind: 'list', siteId };
      return null;
    }
    if (parts.length === 5 && method === 'GET')
      return { kind: 'get', siteId, crawlId: parts[4]! };
    return null;
  }
  if (parts[1] === 'crawls') {
    const crawlId = parts[2];
    if (!crawlId) return null;
    if (parts.length === 3 && method === 'GET') return { kind: 'get', crawlId };
    if (parts.length === 4 && parts[3] === 'cancel' && method === 'POST')
      return { kind: 'cancel', crawlId };
    if (parts.length === 4 && parts[3] === 'resume' && method === 'POST')
      return { kind: 'resume', crawlId };
    if (parts.length === 4 && parts[3] === 'failures' && method === 'GET')
      return { kind: 'failures', crawlId };
  }
  return null;
}

/** True for the paths this module serves, whatever the method. */
export const isCrawlPath = (pathname: string): boolean =>
  /^\/v1\/(sites\/[^/]+\/crawls(\/[^/]+)?|crawls\/[^/]+(\/(cancel|resume|failures))?)\/?$/.test(
    pathname
  );

/** The fallback crawl cap of `plan`; a crawl uses plan_limits (limits.ts). */
export function crawlCap(plan: string | null | undefined): number {
  return FALLBACK_LIMITS[asTier(plan)].crawlMaxPages;
}

const notFound = (what: string) =>
  new HttpError(404, 'NOT_FOUND', `no such ${what}`);

async function getCrawl(tx: Tx, crawlId: string): Promise<CrawlRow | null> {
  const rows = await tx.query<CrawlRow>(
    `SELECT ${CRAWL_COLUMNS} FROM crawls WHERE id = $1`,
    [crawlId]
  );
  return rows[0] ?? null;
}

export interface CrawlQueue {
  /** URLs the crawl has found so far (fetched, skipped, failed or still to fetch). */
  found: number;
  /** URLs found and not fetched yet. */
  pending: number;
  /** URLs that failed (GET /v1/crawls/:id/failures lists them with the reason). */
  failed: number;
  /** Seconds until the pending URLs are fetched at the recent pace; null when unknown. */
  eta_seconds: number | null;
}

/** The window the estimate's pace is taken over. */
export const PACE_WINDOW_SECONDS = 600;

export interface FrontierCounts {
  found: number;
  pending: number;
  failed: number;
  /** URLs done in the last PACE_WINDOW_SECONDS (frontier `done_at`). */
  recent: number;
}

/**
 * The crawl's queue from its frontier counts, with an estimate while it runs. The pace is
 * the last ten minutes' (or since the start, if later), so a slow start, a resume or a
 * deploy does not skew it; before `done_at` was recorded it falls back to the whole run.
 */
export function crawlQueue(
  crawl: { status: string; started_at?: unknown; pages_fetched?: unknown },
  counts: FrontierCounts,
  now: number = Date.now()
): CrawlQueue {
  const { found, pending, failed, recent } = counts;
  let eta: number | null = null;
  const started =
    crawl.started_at == null
      ? NaN
      : new Date(crawl.started_at as string).getTime();
  const elapsed = (now - started) / 1000;
  if (crawl.status === 'running' && elapsed > 0) {
    const window = Math.min(PACE_WINDOW_SECONDS, elapsed);
    const fetched = Number(crawl.pages_fetched ?? 0);
    const perSecond = recent > 0 ? recent / window : fetched / elapsed;
    if (perSecond > 0) eta = Math.round(pending / perSecond);
  }
  const done = found > 0 && pending === 0;
  return { found, pending, failed, eta_seconds: done ? 0 : eta };
}

async function getQueue(tx: Tx, crawl: CrawlRow): Promise<CrawlQueue> {
  const rows = await tx.query<Record<keyof FrontierCounts, string | number>>(
    `SELECT count(*) AS found,
            count(*) FILTER (WHERE state = 'pending') AS pending,
            count(*) FILTER (WHERE state = 'failed') AS failed,
            count(*) FILTER (WHERE done_at > now() - make_interval(secs => $2))
              AS recent
       FROM crawl_frontier WHERE crawl_id = $1`,
    [crawl.id, PACE_WINDOW_SECONDS]
  );
  const row = rows[0];
  return crawlQueue(crawl, {
    found: Number(row?.found ?? 0),
    pending: Number(row?.pending ?? 0),
    failed: Number(row?.failed ?? 0),
    recent: Number(row?.recent ?? 0),
  });
}

/** Most failures listed per page. */
const MAX_FAILURES_PAGE = 500;

export interface CrawlFailure {
  url: string;
  /** http_404, ConnectTimeout, too_large, crashed_the_crawler, ...; null if unrecorded. */
  reason: string | null;
  /** Pages that link to the URL, with the link text (up to the frontier's limit). */
  linked_from: { page: string; text: string }[];
}

async function listFailures(
  tx: Tx,
  crawlId: string,
  after: string | null,
  limit: number
): Promise<{
  reasons: Record<string, number>;
  failures: CrawlFailure[];
  next_cursor: string | null;
}> {
  const totals = await tx.query<{ reason: string | null; n: string | number }>(
    `SELECT reason, count(*) AS n FROM crawl_frontier
      WHERE crawl_id = $1 AND state = 'failed' GROUP BY reason ORDER BY count(*) DESC`,
    [crawlId]
  );
  const rows = await tx.query<{
    url: string;
    reason: string | null;
    referrers: unknown;
  }>(
    `SELECT url, reason, referrers FROM crawl_frontier
      WHERE crawl_id = $1 AND state = 'failed' AND ($2::text IS NULL OR url > $2)
      ORDER BY url LIMIT $3`,
    [crawlId, after, limit + 1]
  );
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  return {
    reasons: Object.fromEntries(
      totals.map((t) => [t.reason ?? 'unrecorded', Number(t.n)])
    ),
    failures: page.map((r) => ({
      url: r.url,
      reason: r.reason,
      linked_from: (Array.isArray(r.referrers) ? r.referrers : [])
        .filter((ref): ref is [string, string] => Array.isArray(ref))
        .map(([p, t]) => ({ page: String(p), text: String(t ?? '') })),
    })),
    next_cursor: more ? page[page.length - 1]!.url : null,
  };
}

async function startCrawl(
  env: Env,
  principal: Principal,
  siteId: string
): Promise<Response> {
  const started = await beginCrawl(
    env,
    principal.tenantId,
    siteId,
    principal.userId
  );
  if (started.existing) {
    return json(
      {
        error_code: 'CRAWL_RUNNING',
        message: 'this site already has a crawl in progress',
        crawl: started.crawl,
      },
      409
    );
  }
  return json({ crawl: started.crawl, max_pages: started.maxPages }, 202);
}

/**
 * Start a crawl of a site, or find the one already queued or running. The API and the
 * schedule cron (schedules.ts) both come through here.
 */
export async function beginCrawl(
  env: Env,
  tenantId: string,
  siteId: string,
  requestedBy: string | null,
  /** Pages this crawl may fetch instead of the plan's cap (a free crawl: freecrawl.ts). */
  maxPagesOverride?: number
): Promise<{ crawl: CrawlRow | null; existing: boolean; maxPages: number }> {
  const created = await withTenant(env, tenantId, async (tx) => {
    // Locks the site row, so two requests cannot both start a crawl.
    const sites = await tx.query<{ id: string; status: string; plan: string }>(
      `SELECT s.id, s.status, t.plan FROM sites s JOIN tenants t ON t.id = s.tenant_id
        WHERE s.id = $1 FOR UPDATE OF s`,
      [siteId]
    );
    const site = sites[0];
    if (!site) throw notFound('site');
    if (site.status === 'paused')
      throw new HttpError(409, 'SITE_PAUSED', 'the site is paused');
    const running = await tx.query<CrawlRow>(
      `SELECT ${CRAWL_COLUMNS} FROM crawls
        WHERE site_id = $1 AND status IN ('queued', 'running')
        ORDER BY created_at DESC LIMIT 1`,
      [siteId]
    );
    const maxPages =
      maxPagesOverride ?? (await planLimits(tx, site.plan)).crawlMaxPages;
    if (running[0]) return { crawl: running[0], existing: true, maxPages };
    const rows = await tx.query<CrawlRow>(
      `INSERT INTO crawls (tenant_id, site_id, requested_by)
       VALUES (app_current_tenant_id(), $1, $2) RETURNING ${CRAWL_COLUMNS}`,
      [siteId, requestedBy]
    );
    return { crawl: rows[0]!, existing: false, maxPages };
  });
  if (created.existing)
    return {
      crawl: created.crawl,
      existing: true,
      maxPages: created.maxPages,
    };
  const crawl = created.crawl;
  const params: CrawlParams = {
    tenantId,
    crawlId: crawl.id,
    maxPages: created.maxPages,
  };
  try {
    const instance = await env.CRAWL.create({ id: crawl.id, params });
    const updated = await withTenant(env, tenantId, async (tx) => {
      await tx.query(
        'UPDATE crawls SET workflow_instance_id = $2 WHERE id = $1',
        [crawl.id, instance.id]
      );
      return getCrawl(tx, crawl.id);
    });
    return { crawl: updated, existing: false, maxPages: params.maxPages };
  } catch (error) {
    console.error('crawl Workflow did not start', error);
    await withTenant(env, tenantId, (tx) =>
      tx.query(
        `UPDATE crawls SET status = 'failed', finished_at = now() WHERE id = $1`,
        [crawl.id]
      )
    );
    throw new HttpError(
      503,
      'WORKFLOW_START_FAILED',
      'the crawl could not start'
    );
  }
}

async function cancelCrawl(
  env: Env,
  tenantId: string,
  crawlId: string
): Promise<Response> {
  const crawl = await withTenant(env, tenantId, async (tx) => {
    await tx.query(
      `UPDATE crawls SET status = 'cancelled', finished_at = now()
        WHERE id = $1 AND status IN ('queued', 'running')`,
      [crawlId]
    );
    return getCrawl(tx, crawlId);
  });
  if (!crawl) throw notFound('crawl');
  // The running batch checks the status every 25 fetches and stops; the Workflow then ends.
  return json({ crawl });
}

/** Workflow instance states that may still run a batch. */
const LIVE_INSTANCE = new Set([
  'queued',
  'running',
  'paused',
  'waiting',
  'waitingForPause',
]);

async function stillRunning(
  env: Env,
  instanceId: string | null
): Promise<boolean> {
  if (!instanceId) return false;
  try {
    const { status } = await (await env.CRAWL.get(instanceId)).status();
    return LIVE_INSTANCE.has(status);
  } catch {
    return false; // gone (instances are kept for a while, then deleted)
  }
}

/** Statuses a crawl can be resumed from. */
const RESUMABLE = new Set(['failed', 'cancelled']);

/** The Workflow instance id of a crawl's `n`th resume (the first run uses the crawl id). */
export const resumeInstanceId = (crawlId: string, n: number): string =>
  n === 0 ? crawlId : `${crawlId}-r${n}`;

async function resumeCrawl(
  env: Env,
  tenantId: string,
  crawlId: string
): Promise<Response> {
  const resumed = await withTenant(env, tenantId, async (tx) => {
    const rows = await tx.query<
      CrawlRow & {
        site_id: string;
        resumes: number;
        plan: string;
        workflow_instance_id: string | null;
      }
    >(
      `SELECT c.id, c.site_id, c.status, c.resumes, c.workflow_instance_id, t.plan
         FROM crawls c JOIN tenants t ON t.id = c.tenant_id
        WHERE c.id = $1 FOR UPDATE OF c`,
      [crawlId]
    );
    const crawl = rows[0];
    if (!crawl) throw notFound('crawl');
    if (!RESUMABLE.has(crawl.status)) {
      throw new HttpError(
        409,
        'CRAWL_NOT_RESUMABLE',
        `a ${crawl.status} crawl cannot be resumed`
      );
    }
    // A cancelled crawl's Workflow ends only once its running batch sees the cancel; two
    // instances on one frontier would fetch the same URLs, so wait for it.
    if (await stillRunning(env, crawl.workflow_instance_id)) {
      throw new HttpError(
        409,
        'CRAWL_STOPPING',
        'the crawl is still stopping; try again in a minute'
      );
    }
    const running = await tx.query<CrawlRow>(
      `SELECT ${CRAWL_COLUMNS} FROM crawls
        WHERE site_id = $1 AND status IN ('queued', 'running') AND id <> $2 LIMIT 1`,
      [crawl.site_id, crawlId]
    );
    if (running[0]) {
      throw new HttpError(
        409,
        'CRAWL_RUNNING',
        'this site already has a crawl in progress'
      );
    }
    // The frontier is kept seven days after a URL was queued (services/db 0010); give what
    // is left another seven.
    const pending = await tx.query<{ n: string }>(
      `WITH kept AS (
         UPDATE crawl_frontier SET expires_at = now() + interval '7 days'
          WHERE crawl_id = $1 RETURNING state)
       SELECT count(*) FILTER (WHERE state = 'pending') AS n FROM kept`,
      [crawlId]
    );
    if (Number(pending[0]?.n ?? 0) === 0) {
      throw new HttpError(
        409,
        'NOTHING_TO_RESUME',
        'this crawl has no URLs left to fetch; start a new crawl instead'
      );
    }
    const updated = await tx.query<CrawlRow & { resumes: number }>(
      `UPDATE crawls SET status = 'queued', finished_at = NULL, error_code = NULL,
              error_message = NULL, resumes = resumes + 1
        WHERE id = $1 RETURNING resumes`,
      [crawlId]
    );
    // A free crawl from the marketing site keeps its own cap when it resumes.
    const free = await tx.query(
      'SELECT 1 FROM free_crawls WHERE crawl_id = $1',
      [crawlId]
    );
    const planCap = (await planLimits(tx, crawl.plan)).crawlMaxPages;
    return {
      resumes: Number(updated[0]!.resumes),
      maxPages: free.length ? Math.max(planCap, FREE_CRAWL_MAX_PAGES) : planCap,
    };
  });
  const params: CrawlParams = {
    tenantId,
    crawlId,
    maxPages: resumed.maxPages,
  };
  try {
    const instance = await env.CRAWL.create({
      id: resumeInstanceId(crawlId, resumed.resumes),
      params,
    });
    const crawl = await withTenant(env, tenantId, async (tx) => {
      await tx.query(
        'UPDATE crawls SET workflow_instance_id = $2 WHERE id = $1',
        [crawlId, instance.id]
      );
      return getCrawl(tx, crawlId);
    });
    return json({ crawl, max_pages: params.maxPages }, 202);
  } catch (error) {
    console.error('crawl Workflow did not resume', error);
    await withTenant(env, tenantId, (tx) =>
      tx.query(
        `UPDATE crawls SET status = 'failed', finished_at = now(),
                error_code = 'WORKFLOW_START_FAILED'
          WHERE id = $1 AND status = 'queued'`,
        [crawlId]
      )
    );
    throw new HttpError(
      503,
      'WORKFLOW_START_FAILED',
      'the crawl could not resume'
    );
  }
}

export async function handleCrawls(
  request: Request,
  env: Env
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const route = matchCrawlRoute(request.method, pathname);
  if (!route) {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'no such method here');
  }
  const ids = [
    'siteId' in route ? route.siteId : undefined,
    'crawlId' in route ? route.crawlId : undefined,
  ];
  if (ids.some((id) => id !== undefined && !isUuid(id))) {
    throw notFound(
      route.kind === 'start' || route.kind === 'list' ? 'site' : 'crawl'
    );
  }
  const principal = await authenticate(request, env);
  const write =
    route.kind === 'start' ||
    route.kind === 'cancel' ||
    route.kind === 'resume';
  requirePermission(principal, write ? 'inventory:write' : 'inventory:read');
  const { tenantId } = principal;

  switch (route.kind) {
    case 'start':
      return startCrawl(env, principal, route.siteId);
    case 'cancel':
      return cancelCrawl(env, tenantId, route.crawlId);
    case 'resume':
      return resumeCrawl(env, tenantId, route.crawlId);
    case 'list': {
      const crawls = await withTenant(env, tenantId, async (tx) => {
        const sites = await tx.query('SELECT id FROM sites WHERE id = $1', [
          route.siteId,
        ]);
        if (!sites[0]) throw notFound('site');
        return tx.query<CrawlRow>(
          `SELECT ${CRAWL_COLUMNS} FROM crawls WHERE site_id = $1
            ORDER BY created_at DESC LIMIT 50`,
          [route.siteId]
        );
      });
      return json({ crawls });
    }
    case 'get': {
      const found = await withTenant(env, tenantId, async (tx) => {
        const crawl = await getCrawl(tx, route.crawlId);
        return crawl && { crawl, queue: await getQueue(tx, crawl) };
      });
      if (!found || (route.siteId && found.crawl.site_id !== route.siteId))
        throw notFound('crawl');
      return json({ crawl: { ...found.crawl, queue: found.queue } });
    }
    case 'failures': {
      const params = new URL(request.url).searchParams;
      const limit = Number(params.get('limit') ?? 100);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FAILURES_PAGE)
        throw new HttpError(
          400,
          'BAD_REQUEST',
          `limit must be 1 to ${MAX_FAILURES_PAGE}`
        );
      const out = await withTenant(env, tenantId, async (tx) => {
        if (!(await getCrawl(tx, route.crawlId))) throw notFound('crawl');
        return listFailures(tx, route.crawlId, params.get('cursor'), limit);
      });
      return json(out);
    }
  }
}
