// Prospect crawls: a platform operator crawls a prospect's site for them, tied to the
// prospect's e-mail address, before the prospect has an account (services/db 0029).
//
//   POST /v1/prospects   {email, site_url, max_pages?}   start one (or find the one running)
//        201 {prospect, sign_in_url}
//   GET  /v1/prospects   the operator crawls, newest first, with each one's sign-in link
//
// Only platform operators: the caller's session (or bearer token) must pass the auth
// Worker's operator check (GET /v1/admin/me: PLATFORM_ADMIN_EMAILS, a verified address and
// two-step sign-in on), or the caller sends an operator key (`Authorization: Bearer
// mpa_op_...` or `X-Operator-Key`) whose SHA-256 is in OPERATOR_KEYS, for scripts and agents
// that start crawls without a browser. A key's crawls are recorded as started by the address
// configured beside its hash, which gets their results notices. The crawl is a free crawl recorded already verified, because the
// operator vouches for it: its own tenant (plan `free`, no members), the site, and the
// ordinary crawl Workflow, which resumes rather than restarts across deploys. It skips the
// marketing form's checks and daily caps (Turnstile, disposable domains, per-site and
// per-day limits), which are for strangers.
//
// The prospect hears from us only in the operator's own outreach: we never e-mail them about
// a prospect crawl. The operator sends them `sign_in_url`, the sign-in page with their
// address filled in and the e-mailed link first. Signing in with that link proves they hold
// the address and makes them the owner of the crawl's tenant (auth Worker emaillink.ts):
// they land on the crawl's results, with the plan offer, and can buy right away. When the
// crawl finishes, the results notice (freecrawl.ts notifyFreeCrawlReady) goes to the
// operator, with the counts and the same link.
import { HttpError, json } from './api.ts';
import { sha256Hex } from './auth.ts';
import { beginCrawl } from './crawls.ts';
import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { slugFor } from './billing.ts';
import {
  claimToken,
  dashboardUrl,
  newToken,
  normalizeSite,
  prospectSignInUrl,
} from './freecrawl.ts';

export { dashboardUrl, prospectSignInUrl };
import { FREE_CRAWL_MAX_PAGES } from './limits.ts';

export const PROSPECTS_PATH = '/v1/prospects';
/** How long a prospect has to sign in before the crawl and its tenant are deleted. */
export const PROSPECT_DAYS = 90;
/** The most pages an operator may ask one prospect crawl to fetch. */
export const PROSPECT_MAX_PAGES = 50_000;
export const LIST_LIMIT = 200;

const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

export const isProspectPath = (pathname: string): boolean =>
  pathname === PROSPECTS_PATH;

export interface ProspectRequest {
  email: string;
  siteUrl: string;
  host: string;
  maxPages: number;
}

export function parseProspect(body: unknown): ProspectRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
  if (!EMAIL.test(email) || email.length > 254) {
    throw new HttpError(
      400,
      'INVALID_EMAIL',
      "email: the prospect's work e-mail address"
    );
  }
  const site = normalizeSite(b.site_url);
  if (!site) {
    throw new HttpError(
      400,
      'INVALID_SITE',
      'site_url: the public site to crawl, for example www.example.edu'
    );
  }
  let maxPages = FREE_CRAWL_MAX_PAGES;
  if (b.max_pages !== undefined && b.max_pages !== null) {
    const n = Number(b.max_pages);
    if (!Number.isInteger(n) || n < 1 || n > PROSPECT_MAX_PAGES) {
      throw new HttpError(
        400,
        'INVALID_MAX_PAGES',
        `max_pages: a whole number from 1 to ${PROSPECT_MAX_PAGES.toLocaleString('en-US')}`
      );
    }
    maxPages = n;
  }
  return { email, siteUrl: site.origin, host: site.host, maxPages };
}

export const OPERATOR_KEY_PREFIX = 'mpa_op_';

/** OPERATOR_KEYS as a map from a key's SHA-256 (hex, lower case) to its notify address. */
export function operatorKeys(env: Env): Map<string, string> {
  const keys = new Map<string, string>();
  for (const pair of (env.OPERATOR_KEYS ?? '').split(',')) {
    const [hash = '', email = ''] = pair.split('=').map((part) => part.trim());
    if (/^[0-9a-f]{64}$/i.test(hash) && EMAIL.test(email)) {
      keys.set(hash.toLowerCase(), email.toLowerCase());
    }
  }
  return keys;
}

/**
 * The operator key the request carries, if any: `Authorization: Bearer mpa_op_...` or
 * `X-Operator-Key: mpa_op_...`. Undefined when it carries none; throws when it carries one
 * that is not configured.
 */
export async function operatorKeyOf(
  request: Request,
  env: Env
): Promise<string | undefined> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(
    request.headers.get('authorization') ?? ''
  )?.[1];
  const key =
    request.headers.get('x-operator-key')?.trim() ||
    (bearer?.startsWith(OPERATOR_KEY_PREFIX) ? bearer : undefined);
  if (!key) return undefined;
  const email = operatorKeys(env).get(await sha256Hex(key));
  if (!email) throw new HttpError(401, 'INVALID_KEY', 'unknown operator key');
  return email;
}

/** The operator's address, from the auth Worker's check; throws for anyone else. */
export async function operatorOf(request: Request, env: Env): Promise<string> {
  const byKey = await operatorKeyOf(request, env);
  if (byKey) return byKey;
  const cookie = request.headers.get('cookie');
  const authorization = request.headers.get('authorization');
  if (!cookie && !authorization) {
    throw new HttpError(401, 'SIGN_IN_REQUIRED', 'sign in first');
  }
  if (!env.AUTH) {
    throw new HttpError(
      503,
      'AUTH_UNAVAILABLE',
      'sign-in is not available here'
    );
  }
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  if (authorization) headers.set('authorization', authorization);
  const response = await env.AUTH.fetch('https://auth.internal/v1/admin/me', {
    headers,
  });
  if (response.status === 401) {
    throw new HttpError(401, 'SIGN_IN_REQUIRED', 'sign in first');
  }
  if (response.status === 403) {
    const body = (await response.json().catch(() => ({}))) as {
      message?: string;
    };
    throw new HttpError(
      403,
      'FORBIDDEN',
      body.message || 'platform operators only'
    );
  }
  if (!response.ok) {
    throw new HttpError(
      503,
      'AUTH_UNAVAILABLE',
      `operator check failed (${response.status})`
    );
  }
  const { email } = (await response.json()) as { email?: string };
  if (!email) throw new HttpError(403, 'FORBIDDEN', 'platform operators only');
  return email;
}

const appBase = (env: Env, request?: Request): string =>
  (env.PUBLIC_URL || (request ? new URL(request.url).origin : '')).replace(
    /\/$/,
    ''
  );

export interface ProspectRow extends Record<string, unknown> {
  id: string;
  email: string;
  site_url: string;
  host: string;
  tenant_id: string | null;
  site_id: string | null;
  crawl_id: string | null;
  created_by: string | null;
  created_at: string;
  expires_at: string;
  claimed_at: string | null;
  ready_sent_at: string | null;
  pdf_count: number | null;
  need_work_count: number | null;
  need_work_pages: number | null;
}

const COLUMNS = `id, email, site_url, host, tenant_id, site_id, crawl_id, created_by,
  created_at, expires_at, claimed_at, ready_sent_at, pdf_count, need_work_count,
  need_work_pages`;

export function present(row: ProspectRow, env: Env, base: string) {
  return {
    id: row.id,
    email: row.email,
    site_url: row.site_url,
    host: row.host,
    tenant_id: row.tenant_id,
    site_id: row.site_id,
    crawl_id: row.crawl_id,
    created_by: row.created_by,
    created_at: row.created_at,
    expires_at: row.expires_at,
    signed_in_at: row.claimed_at,
    finished_at: row.ready_sent_at,
    pdfs: row.pdf_count,
    need_work: row.need_work_count,
    need_work_pages: row.need_work_pages,
    sign_in_url: prospectSignInUrl(
      base,
      dashboardUrl(env, base),
      row.email,
      row.site_id
    ),
  };
}

const asOperator = <T>(env: Env, fn: Parameters<typeof withLookup<T>>[2]) =>
  withLookup(env, { 'app.platform_operator': 'on' }, fn);

/** An operator crawl of this host for this address that has not expired, if any. */
async function existing(
  env: Env,
  email: string,
  host: string
): Promise<ProspectRow | null> {
  const rows = await asOperator(env, (tx) =>
    tx.query<ProspectRow>(
      `SELECT ${COLUMNS} FROM free_crawls
        WHERE lower(email) = $1 AND host = $2 AND expires_at > now()
        ORDER BY created_at DESC LIMIT 1`,
      [email, host]
    )
  );
  return rows[0] ?? null;
}

/** Record the prospect crawl, give it its tenant and site, and start the crawl. */
export async function startProspect(
  env: Env,
  operator: string,
  req: ProspectRequest
): Promise<{ row: ProspectRow; created: boolean }> {
  // Claim links need WEBHOOK_KEK: fail before recording anything where it is missing.
  await claimToken(env, 'check');
  const found = await existing(env, req.email, req.host);
  if (found?.crawl_id) return { row: found, created: false };

  let id = found?.id;
  let tenantId = found?.tenant_id ?? null;
  let siteId = found?.site_id ?? null;
  if (!id || !tenantId || !siteId) {
    id = crypto.randomUUID();
    const newTenant = crypto.randomUUID();
    // The row is written through the request and verification policies of a free crawl
    // (services/db 0028): inserted unverified with no tenant, then, under its own token,
    // verified and given the tenant created in the same transaction.
    const token = newToken();
    const made = await withLookup(
      env,
      { 'app.free_crawl_verify': token, 'app.tenant_id': newTenant },
      async (tx) => {
        await tx.query(
          `INSERT INTO free_crawls (id, site_url, host, email, source, created_by,
                                    verify_token_sha256)
           VALUES ($1, $2, $3, $4, 'operator', $5, sha256(convert_to($6, 'UTF8')))`,
          [id, req.siteUrl, req.host, req.email, operator, token]
        );
        await tx.query(
          `INSERT INTO tenants (id, slug, name, plan, status)
           VALUES ($1, $2, $3, 'free', 'trial')`,
          [
            newTenant,
            slugFor(req.host, newTenant.slice(0, 8)),
            req.host.slice(0, 120),
          ]
        );
        const sites = await tx.query<{ id: string }>(
          `INSERT INTO sites (tenant_id, base_url, name)
           VALUES (app_current_tenant_id(), $1, $2) RETURNING id`,
          [req.siteUrl, req.host]
        );
        const site = sites[0]!.id;
        await tx.query(
          `UPDATE free_crawls
              SET verified_at = now(), tenant_id = app_current_tenant_id(), site_id = $2,
                  expires_at = now() + make_interval(days => $3)
            WHERE id = $1`,
          [id, site, PROSPECT_DAYS]
        );
        return site;
      }
    );
    tenantId = newTenant;
    siteId = made;
  }

  // Outside the transaction: beginCrawl starts the Workflow, or hands back the crawl already
  // running. A call after a failure here finds the tenant and site and tries again.
  const started = await beginCrawl(env, tenantId, siteId, null, req.maxPages);
  const claim = await claimToken(env, id);
  const rows = await withTenant(env, tenantId, (tx) =>
    tx.query<ProspectRow>(
      `UPDATE free_crawls
          SET crawl_id = coalesce(crawl_id, $2),
              claim_token_sha256 = coalesce(claim_token_sha256,
                                            sha256(convert_to($3, 'UTF8')))
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id, started.crawl!.id, claim]
    )
  );
  return { row: rows[0]!, created: !found };
}

export async function listProspects(env: Env): Promise<ProspectRow[]> {
  return asOperator(env, (tx) =>
    tx.query<ProspectRow>(
      `SELECT ${COLUMNS} FROM free_crawls ORDER BY created_at DESC LIMIT $1`,
      [LIST_LIMIT]
    )
  );
}

export async function handleProspects(
  request: Request,
  env: Env
): Promise<Response> {
  const operator = await operatorOf(request, env);
  const base = appBase(env, request);
  if (request.method === 'GET') {
    const rows = await listProspects(env);
    return json({ prospects: rows.map((r) => present(r, env, base)) });
  }
  if (request.method === 'POST') {
    if (
      !(request.headers.get('content-type') ?? '').includes('application/json')
    ) {
      throw new HttpError(415, 'JSON_REQUIRED', 'send JSON');
    }
    const req = parseProspect(await request.json().catch(() => null));
    const { row, created } = await startProspect(env, operator, req);
    const prospect = present(row, env, base);
    return json(
      { prospect, sign_in_url: prospect.sign_in_url },
      created ? 201 : 200
    );
  }
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'GET or POST only');
}
