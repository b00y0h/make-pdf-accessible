// The crawl routes (Inventory & Triage PRD, API table). They live in this Worker because it
// holds the `crawl` Workflow binding; sites and the inventory are in inventory.ts.
//
//   POST /v1/sites/:id/crawls             start a crawl            inventory:write
//   GET  /v1/sites/:id/crawls             a site's recent crawls   inventory:read
//   GET  /v1/sites/:id/crawls/:crawl_id   one crawl's progress     inventory:read
//   GET  /v1/crawls/:crawl_id             the same, by crawl id    inventory:read
//   POST /v1/crawls/:crawl_id/cancel      cancel it                inventory:write
//
// A site runs one crawl at a time: starting another while one is queued or running answers
// 409 with the running crawl.
import { HttpError, json } from './api.ts';
import { type Principal, authenticate, requirePermission } from './auth.ts';
import { PLAN_CRAWL_PAGES, type CrawlParams } from './crawl.ts';
import { type Tx, withTenant } from './db.ts';
import type { Env, Tier } from './env.ts';
import { isUuid } from './keys.ts';

const CRAWL_COLUMNS = `id, site_id, status, workflow_instance_id, started_at, finished_at,
  pages_fetched, pdfs_found, pdfs_new, pdfs_changed, pdfs_removed, errors,
  requested_by, created_at, updated_at`;

export interface CrawlRow extends Record<string, unknown> {
  id: string;
  site_id: string;
  status: string;
}

export type CrawlRoute =
  | { kind: 'start'; siteId: string }
  | { kind: 'list'; siteId: string }
  | { kind: 'get'; crawlId: string; siteId?: string }
  | { kind: 'cancel'; crawlId: string };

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
  }
  return null;
}

/** True for the paths this module serves, whatever the method. */
export const isCrawlPath = (pathname: string): boolean =>
  /^\/v1\/(sites\/[^/]+\/crawls(\/[^/]+)?|crawls\/[^/]+(\/cancel)?)\/?$/.test(
    pathname
  );

export function crawlCap(plan: string | null | undefined): number {
  return PLAN_CRAWL_PAGES[(plan ?? 'free') as Tier] ?? PLAN_CRAWL_PAGES.free;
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
  requestedBy: string | null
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
    if (running[0])
      return { crawl: running[0], existing: true, plan: site.plan };
    const rows = await tx.query<CrawlRow>(
      `INSERT INTO crawls (tenant_id, site_id, requested_by)
       VALUES (app_current_tenant_id(), $1, $2) RETURNING ${CRAWL_COLUMNS}`,
      [siteId, requestedBy]
    );
    return { crawl: rows[0]!, existing: false, plan: site.plan };
  });
  if (created.existing)
    return {
      crawl: created.crawl,
      existing: true,
      maxPages: crawlCap(created.plan),
    };
  const crawl = created.crawl;
  const params: CrawlParams = {
    tenantId,
    crawlId: crawl.id,
    maxPages: crawlCap(created.plan),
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
  const write = route.kind === 'start' || route.kind === 'cancel';
  requirePermission(principal, write ? 'inventory:write' : 'inventory:read');
  const { tenantId } = principal;

  switch (route.kind) {
    case 'start':
      return startCrawl(env, principal, route.siteId);
    case 'cancel':
      return cancelCrawl(env, tenantId, route.crawlId);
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
      const crawl = await withTenant(env, tenantId, (tx) =>
        getCrawl(tx, route.crawlId)
      );
      if (!crawl || (route.siteId && crawl.site_id !== route.siteId))
        throw notFound('crawl');
      return json({ crawl });
    }
  }
}
