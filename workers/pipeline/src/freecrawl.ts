// The free website crawl from the marketing site (Inventory PRD Feature 6), and the invitation
// to sign up and watch it.
//
//   POST /v1/public/free-crawls   public, CORS for MARKETING_ORIGINS
//        {site_url, email, consent: true, institution_type?}
//        202 {crawl_id, claim_url, max_pages}
//
// The visitor has no account yet, so the crawl runs in a tenant of its own (plan `free`, no
// members) with the ordinary crawl Workflow and the free plan's caps. The answer and an
// e-mail to the address given both carry a claim link; whoever signs in with it becomes the
// tenant's owner (auth Worker, freecrawl.ts there) and sees this same crawl in the dashboard,
// live. Nothing moves between tenants and nothing restarts, so a crawl claimed halfway goes on.
//
// The claim token is an HMAC of the free crawl's id under WEBHOOK_KEK (label
// `free-crawl-claim`), so the "inventory ready" e-mail at the end of the crawl can carry the
// same link without the token being stored; services/db 0027 keeps only its SHA-256.
//
// Limits: one free crawl per site a day, FREE_CRAWLS_PER_VISITOR a day from one client IP
// (counted by a salted hash, never the address), and the per-IP burst limiter of the public
// links. The marketing form still sends the lead to the API (CRM, alerts) first.
import { HttpError, json } from './api.ts';
import { beginCrawl } from './crawls.ts';
import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { linkAllowed } from './links.ts';
import { type Mail, sendMail } from './notify.ts';
import { slugFor } from './billing.ts';

export const FREE_CRAWLS_PATH = '/v1/public/free-crawls';
export const FREE_CRAWLS_PER_VISITOR = 3;
/** Decisions whose work is charged for (mpa_triage; dashboard PAID). */
export const PAID_DECISIONS = ['remediate_pdf', 'convert_html', 'review'];

export const isFreeCrawlPath = (pathname: string): boolean =>
  pathname === FREE_CRAWLS_PATH;

const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

export interface FreeCrawlRequest {
  siteUrl: string;
  host: string;
  email: string;
  institutionType: string | null;
}

/** The site's origin and its host for the daily limit (lower case, without `www.`). */
export function normalizeSite(
  value: unknown
): { origin: string; host: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  if (!hostname.includes('.') || hostname.endsWith('.')) return null;
  if (url.username || url.password) return null;
  // An address, not a name: the crawler refuses private ones, and a public institution's
  // site has a name.
  if (/^[0-9.]+$/.test(hostname) || hostname.startsWith('[')) return null;
  return {
    origin: `${url.protocol}//${url.host}`.toLowerCase(),
    host: hostname.replace(/^www\./, ''),
  };
}

/** Check the body; the messages are the marketing form's own wording. */
export function parseFreeCrawl(body: unknown): FreeCrawlRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const site = normalizeSite(b.site_url);
  if (!site) {
    throw new HttpError(
      400,
      'INVALID_SITE',
      'Enter your institution website, for example www.example.edu.'
    );
  }
  const email = typeof b.email === 'string' ? b.email.trim() : '';
  if (!EMAIL.test(email) || email.length > 254) {
    throw new HttpError(400, 'INVALID_EMAIL', 'Enter a work email address.');
  }
  if (b.consent !== true) {
    throw new HttpError(
      400,
      'CONSENT_REQUIRED',
      'Please confirm you may request a crawl of this site.'
    );
  }
  const type =
    typeof b.institution_type === 'string'
      ? b.institution_type.trim().slice(0, 80)
      : '';
  return {
    siteUrl: site.origin,
    host: site.host,
    email: email.toLowerCase(),
    institutionType: type || null,
  };
}

/** The marketing origins allowed to call the public route ('*' nowhere; locally any localhost). */
export function corsHeaders(
  request: Request,
  env: Pick<Env, 'MARKETING_ORIGINS' | 'ENVIRONMENT'>
): Headers {
  const headers = new Headers({ vary: 'Origin' });
  const origin = request.headers.get('origin');
  if (!origin) return headers;
  const allowed = (env.MARKETING_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const local =
    env.ENVIRONMENT === 'local' &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (allowed.includes(origin) || local) {
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-allow-methods', 'POST, OPTIONS');
    headers.set('access-control-allow-headers', 'content-type');
    headers.set('access-control-max-age', '600');
  }
  return headers;
}

const b64url = (bytes: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** The claim token of free crawl `id`: the same every time, so e-mails can repeat it. */
export async function claimToken(
  env: Pick<Env, 'WEBHOOK_KEK'>,
  id: string
): Promise<string> {
  if (!env.WEBHOOK_KEK) {
    throw new HttpError(
      503,
      'FREE_CRAWLS_DISABLED',
      'free crawls are not set up in this environment'
    );
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.WEBHOOK_KEK),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`free-crawl-claim\n${id}`)
  );
  return b64url(mac);
}

/** The visitor's key for the daily limit: a salted hash, so no address is stored. */
export async function visitorKey(
  env: Pick<Env, 'WEBHOOK_KEK'>,
  ip: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      `free-crawl-visitor\n${env.WEBHOOK_KEK ?? ''}\n${ip}`
    )
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const appBase = (env: Env, request?: Request): string =>
  (env.PUBLIC_URL || (request ? new URL(request.url).origin : '')).replace(
    /\/$/,
    ''
  );

/** Where the visitor signs in and claims the crawl (the auth Worker, on this origin). */
export const claimUrl = (base: string, token: string): string =>
  `${base}/free-crawl/claim?token=${encodeURIComponent(token)}`;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const prefixFor = (environment: string | undefined) =>
  !environment || environment === 'prod' ? '' : `[${environment}] `;

function mail(
  to: string,
  subject: string,
  paragraphs: string[],
  link: { href: string; text: string }
): Mail {
  return {
    to: [to],
    subject,
    text: [
      ...paragraphs,
      '',
      `${link.text}: ${link.href}`,
      '',
      'Make PDF Accessible',
    ].join('\n\n'),
    html: `<!doctype html><html lang="en"><body style="font-family:system-ui,sans-serif;line-height:1.5;max-width:34rem">
${paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n')}
<p><a href="${esc(link.href)}">${esc(link.text)}</a></p>
<p>Make PDF Accessible</p>
</body></html>`,
  };
}

/** The invitation sent as the crawl starts. */
export function inviteMail(
  to: string,
  host: string,
  link: string,
  environment?: string
): Mail {
  return mail(
    to,
    `${prefixFor(environment)}We are crawling ${host} for PDFs`,
    [
      `Your free crawl of ${host} has started. It follows your robots.txt and lists every PDF it finds, with page counts and what each one needs.`,
      'Create a free account to watch it live: you will see documents appear as we find them, then a plan that sorts them into fix, convert, retire or leave alone, with a cost estimate.',
      'The link works for 30 days. If you did not ask for this, ignore this e-mail and nothing more is sent.',
    ],
    { href: link, text: 'Create your free account and watch the crawl' }
  );
}

export interface ReadyCounts {
  pdfs: number;
  needWork: number;
  pages: number;
}

/** The "inventory ready" e-mail at the end of the crawl. */
export function readyMail(
  to: string,
  host: string,
  counts: ReadyCounts,
  link: { href: string; claimed: boolean },
  environment?: string
): Mail {
  const docs = (n: number) =>
    `${n.toLocaleString('en-US')} PDF${n === 1 ? '' : 's'}`;
  const found =
    counts.pdfs === 0
      ? `We finished crawling ${host} and found no PDFs linked from its public pages.`
      : `We finished crawling ${host}: ${docs(counts.pdfs)} found, and ${
          counts.needWork === 0
            ? 'none of them look like they need work.'
            : `${docs(counts.needWork)} (${counts.pages.toLocaleString('en-US')} pages) look like they need work to meet the ADA Title II rule.`
        }`;
  return mail(
    to,
    `${prefixFor(environment)}Your PDF inventory of ${host} is ready`,
    [
      found,
      link.claimed
        ? 'The full inventory, the plan and the cost estimate are in your dashboard.'
        : 'Create your free account to see every document, why it was sorted the way it was, and what fixing them would cost.',
    ],
    {
      href: link.href,
      text: link.claimed
        ? 'Open your dashboard'
        : 'Create your free account and see the results',
    }
  );
}

interface Counted extends Record<string, unknown> {
  host_recent: string | number;
  visitor_recent: string | number;
}

async function checkLimits(
  env: Env,
  host: string,
  visitor: string
): Promise<void> {
  const rows = await withLookup(
    env,
    { 'app.free_crawl_host': host, 'app.free_crawl_ip': visitor },
    (tx) =>
      tx.query<Counted>(
        `SELECT count(*) FILTER (WHERE host = $1) AS host_recent,
                count(*) FILTER (WHERE ip_sha256 = sha256(convert_to($2, 'UTF8')))
                  AS visitor_recent
           FROM free_crawls WHERE created_at > now() - interval '1 day'`,
        [host, visitor]
      )
  );
  const row = rows[0];
  if (Number(row?.host_recent ?? 0) > 0) {
    throw new HttpError(
      429,
      'SITE_CRAWLED_TODAY',
      'A free crawl of this site started in the last 24 hours. You can start another tomorrow, or email us and we will run it now.'
    );
  }
  if (Number(row?.visitor_recent ?? 0) >= FREE_CRAWLS_PER_VISITOR) {
    throw new HttpError(
      429,
      'TOO_MANY_FREE_CRAWLS',
      'You have started several free crawls today. You can start another tomorrow, or email us.'
    );
  }
}

async function start(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  if (
    !(request.headers.get('content-type') ?? '').includes('application/json')
  ) {
    throw new HttpError(415, 'JSON_REQUIRED', 'send JSON');
  }
  if (!(await linkAllowed(request, env))) {
    throw new HttpError(429, 'RATE_LIMITED', 'too many requests');
  }
  const body = parseFreeCrawl(await request.json().catch(() => null));
  // The token needs WEBHOOK_KEK: fail before creating anything where it is missing.
  await claimToken(env, 'check');
  const visitor = await visitorKey(
    env,
    request.headers.get('cf-connecting-ip') ?? 'unknown'
  );
  await checkLimits(env, body.host, visitor);

  const tenantId = crypto.randomUUID();
  const siteId = await withTenant(env, tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO tenants (id, slug, name, plan, status)
       VALUES ($1, $2, $3, 'free', 'trial')`,
      [
        tenantId,
        slugFor(body.host, tenantId.slice(0, 8)),
        body.host.slice(0, 120),
      ]
    );
    const sites = await tx.query<{ id: string }>(
      `INSERT INTO sites (tenant_id, base_url, name)
       VALUES (app_current_tenant_id(), $1, $2) RETURNING id`,
      [body.siteUrl, body.host]
    );
    return sites[0]!.id;
  });
  const started = await beginCrawl(env, tenantId, siteId, null);
  const crawlId = started.crawl!.id;
  const freeCrawlId = crypto.randomUUID();
  const token = await claimToken(env, freeCrawlId);
  await withTenant(env, tenantId, (tx) =>
    tx.query(
      `INSERT INTO free_crawls (id, tenant_id, site_id, crawl_id, host, email,
                                institution_type, ip_sha256, claim_token_sha256)
       VALUES ($1, app_current_tenant_id(), $2, $3, $4, $5, $6,
               sha256(convert_to($7, 'UTF8')), sha256(convert_to($8, 'UTF8')))`,
      [
        freeCrawlId,
        siteId,
        crawlId,
        body.host,
        body.email,
        body.institutionType,
        visitor,
        token,
      ]
    )
  );
  const link = claimUrl(appBase(env, request), token);
  ctx.waitUntil(
    (async () => {
      try {
        const sent = await sendMail(
          env,
          inviteMail(body.email, body.host, link, env.ENVIRONMENT)
        );
        if (sent) {
          await withTenant(env, tenantId, (tx) =>
            tx.query(
              'UPDATE free_crawls SET invite_sent_at = now() WHERE id = $1',
              [freeCrawlId]
            )
          );
        }
      } catch (error) {
        console.error('free crawl invite failed', freeCrawlId, error);
      }
    })()
  );
  return json(
    { crawl_id: crawlId, claim_url: link, max_pages: started.maxPages },
    202
  );
}

export async function handleFreeCrawls(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const cors = corsHeaders(request, env);
  const withCors = (response: Response): Response => {
    const out = new Response(response.body, response);
    cors.forEach((value, name) => out.headers.set(name, value));
    out.headers.set('cache-control', 'no-store');
    return out;
  };
  if (request.method === 'OPTIONS') {
    return withCors(new Response(null, { status: 204 }));
  }
  if (request.method !== 'POST') {
    return withCors(
      json({ error_code: 'METHOD_NOT_ALLOWED', message: 'POST only' }, 405)
    );
  }
  try {
    return withCors(await start(request, env, ctx));
  } catch (error) {
    if (error instanceof HttpError) {
      return withCors(
        json(
          { error_code: error.errorCode, message: error.message },
          error.status
        )
      );
    }
    console.error('free crawl failed', error);
    return withCors(
      json(
        {
          error_code: 'INTERNAL',
          message: 'The crawl could not start. Please try again, or email us.',
        },
        500
      )
    );
  }
}

/**
 * At the end of a crawl: if it was a free crawl, e-mail its visitor what was found, with the
 * claim link (or the dashboard once claimed). Once per free crawl; never throws.
 */
export async function notifyFreeCrawlReady(
  env: Env,
  tenantId: string,
  crawlId: string
): Promise<boolean> {
  try {
    const found = await withTenant(env, tenantId, async (tx) => {
      // Claimed in the same statement, so a replayed step does not send twice.
      const rows = await tx.query<{
        id: string;
        site_id: string;
        host: string;
        email: string;
        claimed_at: string | null;
        expires_at: string;
      }>(
        `UPDATE free_crawls SET ready_sent_at = now()
          WHERE crawl_id = $1 AND ready_sent_at IS NULL
          RETURNING id, site_id, host, email, claimed_at, expires_at`,
        [crawlId]
      );
      const row = rows[0];
      if (!row) return null;
      const totals = await tx.query<{
        pdfs: string | number;
        need_work: string | number;
        pages: string | number;
      }>(
        `SELECT count(*) AS pdfs,
                count(*) FILTER (WHERE decision = ANY($2::text[])) AS need_work,
                coalesce(sum(page_count) FILTER (WHERE decision = ANY($2::text[])), 0)
                  AS pages
           FROM inventory_items WHERE site_id = $1 AND removed_at IS NULL`,
        [row.site_id, PAID_DECISIONS]
      );
      const t = totals[0];
      return {
        row,
        counts: {
          pdfs: Number(t?.pdfs ?? 0),
          needWork: Number(t?.need_work ?? 0),
          pages: Number(t?.pages ?? 0),
        },
      };
    });
    if (!found) return false;
    const base = appBase(env);
    const claimed = Boolean(found.row.claimed_at);
    if (!claimed && new Date(found.row.expires_at).getTime() < Date.now())
      return false;
    const href = claimed
      ? (env.DASHBOARD_URL || `${base}/dashboard`).replace(/\/$/, '')
      : claimUrl(base, await claimToken(env, found.row.id));
    return await sendMail(
      env,
      readyMail(
        found.row.email,
        found.row.host,
        found.counts,
        { href, claimed },
        env.ENVIRONMENT
      )
    );
  } catch (error) {
    console.error('free crawl ready notice failed', crawlId, error);
    return false;
  }
}
