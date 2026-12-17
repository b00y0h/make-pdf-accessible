// The free website crawl from the marketing site (Inventory PRD Feature 6), and the invitation
// to sign up and watch it.
//
//   GET  /v1/public/free-crawls/config   {turnstile_site_key}            (CORS)
//   POST /v1/public/free-crawls          {site_url, email, consent: true, institution_type?,
//                                         turnstile_token}
//        202 {status: 'verify_email', email}  (+ verify_url where no e-mail can be sent)
//   GET  /free-crawl/verify?token=...    page: "Start the crawl of <host>" button
//   POST /free-crawl/verify              form {token}: starts the crawl, 303 to the claim link
//
// Nothing is crawled for someone who is not a person with a real mailbox (Bob, 2026-12-11):
// the request is checked with Cloudflare Turnstile on the server, addresses at disposable
// e-mail domains are refused (disposable-domains.ts), and the request is only recorded until
// the visitor opens the link we e-mail and presses Start. The page needs a press, not just a
// visit, because mail scanners open links. At most FREE_CRAWLS_PER_DAY free crawls start a
// day across all sites, each fetching at most FREE_CRAWL_MAX_PAGES pages.
//
// The visitor has no account yet, so the crawl runs in a tenant of its own (plan `free`, no
// members) with the ordinary crawl Workflow. Starting it sends them to the claim link (also
// e-mailed); whoever signs in with it becomes the tenant's owner (auth Worker, freecrawl.ts
// there) and sees this same crawl in the dashboard, live. Nothing moves between tenants and
// nothing restarts, so a crawl claimed halfway goes on.
//
// The claim token is an HMAC of the free crawl's id under WEBHOOK_KEK (label
// `free-crawl-claim`), so the "inventory ready" e-mail at the end of the crawl can carry the
// same link without the token being stored; services/db 0027 keeps only its SHA-256, and only
// the SHA-256 of the verification token.
//
// Limits: one started free crawl per site a day, FREE_CRAWLS_PER_VISITOR requests a day from
// one client IP (counted by a salted hash, never the address), the daily cap, and the per-IP
// burst limiter of the public links. The marketing form also sends the lead to the API.
import { HttpError, json } from './api.ts';
import { beginCrawl } from './crawls.ts';
import { DISPOSABLE_DOMAINS } from './disposable-domains.ts';
import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { linkAllowed } from './links.ts';
import { type Mail, sendMail } from './notify.ts';
import { slugFor } from './billing.ts';
import { FREE_CRAWL_MAX_PAGES } from './limits.ts';

export const FREE_CRAWLS_PATH = '/v1/public/free-crawls';
export const FREE_CRAWLS_CONFIG_PATH = '/v1/public/free-crawls/config';
export const FREE_CRAWL_VERIFY_PATH = '/free-crawl/verify';
/** Requests a day from one visitor (client IP), verified or not. */
export const FREE_CRAWLS_PER_VISITOR = 3;
/** Free crawls started a day (UTC) across all sites (Bob, 2026-12-11). */
export const FREE_CRAWLS_PER_DAY = 200;
/** How long the verification link works. */
export const VERIFY_HOURS = 24;
/** Decisions whose work is charged for (mpa_triage; dashboard PAID). */
export const PAID_DECISIONS = ['remediate_pdf', 'convert_html', 'review'];

export const isFreeCrawlPath = (pathname: string): boolean =>
  pathname === FREE_CRAWLS_PATH ||
  pathname === FREE_CRAWLS_CONFIG_PATH ||
  pathname === FREE_CRAWL_VERIFY_PATH;

const FULL_MESSAGE =
  'We have started as many free crawls today as we can. Please try again tomorrow, or email us and we will run it for you.';

const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

export interface FreeCrawlRequest {
  siteUrl: string;
  host: string;
  email: string;
  institutionType: string | null;
  turnstileToken: string;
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
  if (isDisposableEmail(email)) {
    throw new HttpError(
      400,
      'DISPOSABLE_EMAIL',
      'Use your work email address: we send the link to start the crawl there.'
    );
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
  const token =
    typeof b.turnstile_token === 'string' ? b.turnstile_token.trim() : '';
  return {
    siteUrl: site.origin,
    host: site.host,
    email: email.toLowerCase(),
    institutionType: type || null,
    turnstileToken: token.slice(0, 2048),
  };
}

let disposable: Set<string> | null = null;

/** An address at a throwaway mail service (the domain or any domain above it is listed). */
export function isDisposableEmail(email: string): boolean {
  disposable ??= new Set(DISPOSABLE_DOMAINS.split('\n'));
  const labels = email
    .slice(email.lastIndexOf('@') + 1)
    .toLowerCase()
    .split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    if (disposable.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}

export const TURNSTILE_VERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** The widget's action on the marketing form; another page's token is refused. */
export const TURNSTILE_ACTION = 'free-crawl';

/**
 * Check the Turnstile token with Cloudflare. Locally with no secret, any request passes; a
 * deployed stage without one refuses free crawls rather than run them unchecked.
 */
export async function checkTurnstile(
  env: Pick<Env, 'TURNSTILE_SECRET_KEY' | 'ENVIRONMENT'>,
  token: string,
  ip: string | null,
  fetcher: typeof fetch = fetch
): Promise<void> {
  if (!env.TURNSTILE_SECRET_KEY) {
    if (env.ENVIRONMENT === 'local') return;
    throw new HttpError(
      503,
      'FREE_CRAWLS_DISABLED',
      'Free crawls are not available right now. Please email us.'
    );
  }
  const refused = new HttpError(
    403,
    'TURNSTILE_FAILED',
    'We could not check that you are a person. Please reload the page and try again.'
  );
  if (!token) throw refused;
  const form = new FormData();
  form.set('secret', env.TURNSTILE_SECRET_KEY);
  form.set('response', token);
  if (ip) form.set('remoteip', ip);
  form.set('idempotency_key', crypto.randomUUID());
  let outcome: { success?: boolean; action?: string } = {};
  try {
    const response = await fetcher(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      body: form,
    });
    outcome = (await response.json()) as typeof outcome;
  } catch (error) {
    console.error('turnstile siteverify failed', error);
    throw new HttpError(
      503,
      'TURNSTILE_UNAVAILABLE',
      'We could not check the form just now. Please try again in a minute.'
    );
  }
  if (!outcome.success) throw refused;
  if (outcome.action && outcome.action !== TURNSTILE_ACTION) throw refused;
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
    headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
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

/** Where the dashboard's Overview is, for the welcome after signing in. */
export const dashboardUrl = (env: Env, base: string): string =>
  (env.DASHBOARD_URL || `${base}/dashboard`).replace(/\/$/, '');

/**
 * The link an operator sends a prospect (prospects.ts): the sign-in page with their address
 * filled in and the e-mailed sign-in link first, back to the crawl on the Overview.
 */
export function prospectSignInUrl(
  base: string,
  dashboard: string,
  email: string,
  siteId: string | null
): string {
  const back = `${dashboard}?welcome=free-crawl${siteId ? `&site=${encodeURIComponent(siteId)}` : ''}`;
  const params = new URLSearchParams({ link: '1', email, redirect: back });
  return `${base}/sign-in?${params.toString()}`;
}

/** A random token for the verification link (32 bytes, base64url). */
export function newToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64url(bytes.buffer);
}

export const verifyUrl = (base: string, token: string): string =>
  `${base}${FREE_CRAWL_VERIFY_PATH}?token=${encodeURIComponent(token)}`;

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

/** The verification e-mail: nothing is crawled until its link is opened and Start pressed. */
export function verifyMail(
  to: string,
  host: string,
  link: string,
  environment?: string
): Mail {
  return mail(
    to,
    `${prefixFor(environment)}Start your free PDF crawl of ${host}`,
    [
      `You asked for a free crawl of ${host}. To start it, open the link below and press Start. We crawl up to ${FREE_CRAWL_MAX_PAGES.toLocaleString('en-US')} pages of your site and list every PDF we find.`,
      `The link works for ${VERIFY_HOURS} hours. If you did not ask for this, ignore this e-mail: nothing is crawled and nothing more is sent.`,
    ],
    { href: link, text: `Start the crawl of ${host}` }
  );
}

/** Sent as the crawl starts: the claim link, to watch it live. */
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
      'The link works for 30 days.',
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

/**
 * The results of a prospect crawl (prospects.ts), to the operator who started it: the
 * prospect is never e-mailed by us. Carries the link to send the prospect.
 */
export function operatorReadyMail(
  to: string,
  prospect: string,
  host: string,
  counts: ReadyCounts,
  signInUrl: string,
  environment?: string
): Mail {
  const docs = (n: number) =>
    `${n.toLocaleString('en-US')} PDF${n === 1 ? '' : 's'}`;
  return mail(
    to,
    `${prefixFor(environment)}Prospect crawl of ${host} finished: ${docs(counts.pdfs)}`,
    [
      `The crawl of ${host} for ${prospect} has finished: ${docs(counts.pdfs)} found, ${docs(counts.needWork)} (${counts.pages.toLocaleString('en-US')} pages) need work.`,
      `Send ${prospect} the link below. It opens our sign-in page with their address filled in; they get a sign-in link by e-mail, and land on the list of what we found, with the plan offer.`,
    ],
    { href: signInUrl, text: `Sign-in link for ${prospect}` }
  );
}

interface Counted extends Record<string, unknown> {
  host_recent: string | number;
  visitor_recent: string | number;
  started_today: string | number | null;
}

/** The limits a request must pass before anything is recorded. */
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
        `SELECT count(*) FILTER (WHERE host = $1 AND verified_at IS NOT NULL) AS host_recent,
                count(*) FILTER (WHERE ip_sha256 = sha256(convert_to($2, 'UTF8')))
                  AS visitor_recent,
                (SELECT started FROM free_crawl_days
                  WHERE day = (now() AT TIME ZONE 'UTC')::date) AS started_today
           FROM free_crawls WHERE created_at > now() - interval '1 day'`,
        [host, visitor]
      )
  );
  const row = rows[0];
  if (Number(row?.host_recent ?? 0) > 0) throw siteCrawledToday();
  if (Number(row?.visitor_recent ?? 0) >= FREE_CRAWLS_PER_VISITOR) {
    throw new HttpError(
      429,
      'TOO_MANY_FREE_CRAWLS',
      'You have asked for several free crawls today. You can ask again tomorrow, or email us.'
    );
  }
  if (Number(row?.started_today ?? 0) >= FREE_CRAWLS_PER_DAY) {
    throw new HttpError(429, 'FREE_CRAWLS_FULL', FULL_MESSAGE);
  }
}

const siteCrawledToday = () =>
  new HttpError(
    429,
    'SITE_CRAWLED_TODAY',
    'A free crawl of this site started in the last 24 hours. You can start another tomorrow, or email us and we will run it now.'
  );

/** POST /v1/public/free-crawls: record the request and e-mail the link that starts it. */
async function request_(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  fetcher: typeof fetch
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
  const ip = request.headers.get('cf-connecting-ip');
  await checkTurnstile(env, body.turnstileToken, ip, fetcher);
  // The claim token needs WEBHOOK_KEK: fail before recording anything where it is missing.
  await claimToken(env, 'check');
  const visitor = await visitorKey(env, ip ?? 'unknown');
  await checkLimits(env, body.host, visitor);

  const id = crypto.randomUUID();
  const token = newToken();
  await withLookup(env, {}, (tx) =>
    tx.query(
      `INSERT INTO free_crawls (id, site_url, host, email, institution_type, ip_sha256,
                                verify_token_sha256)
       VALUES ($1, $2, $3, $4, $5, sha256(convert_to($6, 'UTF8')),
               sha256(convert_to($7, 'UTF8')))`,
      [
        id,
        body.siteUrl,
        body.host,
        body.email,
        body.institutionType,
        visitor,
        token,
      ]
    )
  );
  const link = verifyUrl(appBase(env, request), token);
  const sending = sendMail(
    env,
    verifyMail(body.email, body.host, link, env.ENVIRONMENT)
  ).catch((error) => {
    console.error('free crawl verification e-mail failed', id, error);
    return false;
  });
  ctx.waitUntil(sending);
  // Where no e-mail can be sent (local, dev and staging without a sender), hand the link back
  // so the flow can be tried; a stage that sends e-mail never shows it.
  const testing = !env.EMAIL && env.ENVIRONMENT !== 'prod';
  return json(
    {
      status: 'verify_email',
      email: body.email,
      max_pages: FREE_CRAWL_MAX_PAGES,
      ...(testing ? { verify_url: link } : {}),
    },
    202
  );
}

interface Pending extends Record<string, unknown> {
  id: string;
  tenant_id: string | null;
  site_id: string | null;
  crawl_id: string | null;
  site_url: string;
  host: string;
  email: string;
  verified_at: string | null;
  fresh: boolean;
}

const VERIFY_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The request a verification token names, or null. */
async function pendingFor(env: Env, token: string): Promise<Pending | null> {
  if (!VERIFY_TOKEN.test(token)) return null;
  const rows = await withLookup(env, { 'app.free_crawl_verify': token }, (tx) =>
    tx.query<Pending>(
      `SELECT id, tenant_id, site_id, crawl_id, site_url, host, email, verified_at,
              created_at > now() - make_interval(hours => $2) AS fresh
         FROM free_crawls
        WHERE verify_token_sha256 = sha256(convert_to($1, 'UTF8'))`,
      [token, VERIFY_HOURS]
    )
  );
  return rows[0] ?? null;
}

/**
 * Start the crawl a verification token names, once: the request is locked while it is marked
 * verified and given its tenant, so a double press starts one crawl. Pressing again later
 * returns the same claim link. Answers the claim link.
 */
export async function startVerified(env: Env, token: string): Promise<string> {
  await claimToken(env, 'check');
  if (!VERIFY_TOKEN.test(token)) throw notFound();
  const newTenant = crypto.randomUUID();
  const verified = await withLookup(
    env,
    { 'app.free_crawl_verify': token, 'app.tenant_id': newTenant },
    async (tx) => {
      const rows = await tx.query<Pending>(
        `SELECT id, tenant_id, site_id, crawl_id, site_url, host, email, verified_at,
                created_at > now() - make_interval(hours => $2) AS fresh
           FROM free_crawls
          WHERE verify_token_sha256 = sha256(convert_to($1, 'UTF8'))
          FOR UPDATE`,
        [token, VERIFY_HOURS]
      );
      const row = rows[0];
      if (!row) throw notFound();
      if (row.tenant_id && row.site_id) {
        return { row, tenantId: row.tenant_id, siteId: row.site_id };
      }
      if (!row.fresh) throw expired();
      // One started free crawl per site a day, and the daily cap, checked again now.
      await tx.query("SELECT set_config('app.free_crawl_host', $1, true)", [
        row.host,
      ]);
      const recent = await tx.query<{ n: string | number }>(
        `SELECT count(*) AS n FROM free_crawls
          WHERE host = $1 AND verified_at > now() - interval '1 day' AND id <> $2`,
        [row.host, row.id]
      );
      if (Number(recent[0]?.n ?? 0) > 0) throw siteCrawledToday();
      const counted = await tx.query(
        `INSERT INTO free_crawl_days (day, started)
         VALUES ((now() AT TIME ZONE 'UTC')::date, 1)
         ON CONFLICT (day) DO UPDATE SET started = free_crawl_days.started + 1
           WHERE free_crawl_days.started < $1
         RETURNING started`,
        [FREE_CRAWLS_PER_DAY]
      );
      if (!counted.length) {
        throw new HttpError(429, 'FREE_CRAWLS_FULL', FULL_MESSAGE);
      }
      await tx.query(
        `INSERT INTO tenants (id, slug, name, plan, status)
         VALUES ($1, $2, $3, 'free', 'trial')`,
        [
          newTenant,
          slugFor(row.host, newTenant.slice(0, 8)),
          row.host.slice(0, 120),
        ]
      );
      const sites = await tx.query<{ id: string }>(
        `INSERT INTO sites (tenant_id, base_url, name)
         VALUES (app_current_tenant_id(), $1, $2) RETURNING id`,
        [row.site_url, row.host]
      );
      const siteId = sites[0]!.id;
      await tx.query(
        `UPDATE free_crawls
            SET verified_at = now(), tenant_id = app_current_tenant_id(), site_id = $2
          WHERE id = $1`,
        [row.id, siteId]
      );
      return { row, tenantId: newTenant, siteId };
    }
  );
  const { row, tenantId, siteId } = verified;
  const claim = await claimToken(env, row.id);
  const link = claimUrl(appBase(env), claim);
  if (row.crawl_id) return link;
  // Outside the lock: beginCrawl starts the Workflow. A press after a failure here finds the
  // tenant and site and tries again; beginCrawl hands back a crawl already running.
  const started = await beginCrawl(
    env,
    tenantId,
    siteId,
    null,
    FREE_CRAWL_MAX_PAGES
  );
  const first = await withTenant(env, tenantId, async (tx) =>
    tx.query<{ id: string }>(
      `UPDATE free_crawls
          SET crawl_id = $2, claim_token_sha256 = sha256(convert_to($3, 'UTF8')),
              invite_sent_at = coalesce(invite_sent_at, now())
        WHERE id = $1 AND crawl_id IS NULL
        RETURNING id`,
      [row.id, started.crawl!.id, claim]
    )
  );
  if (first.length) {
    try {
      await sendMail(
        env,
        inviteMail(row.email, row.host, link, env.ENVIRONMENT)
      );
    } catch (error) {
      console.error('free crawl invite failed', row.id, error);
    }
  }
  return link;
}

const notFound = () =>
  new HttpError(
    404,
    'LINK_NOT_FOUND',
    'This link is not valid. Ask for a free crawl again from our website.'
  );
const expired = () =>
  new HttpError(
    410,
    'LINK_EXPIRED',
    `This link was for ${VERIFY_HOURS} hours and has expired. Ask for a free crawl again from our website.`
  );

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
};

/** The verification page: a button, so a mail scanner opening the link starts nothing. */
export function verifyPage(
  view:
    | { kind: 'start'; host: string; token: string }
    | { kind: 'message'; title: string; text: string }
): string {
  const main =
    view.kind === 'start'
      ? `<h1>Start your free crawl of ${esc(view.host)}</h1>
<p>We crawl up to ${FREE_CRAWL_MAX_PAGES.toLocaleString('en-US')} pages of your site and list every PDF we find. The crawl follows your robots.txt.</p>
<form method="post" action="${FREE_CRAWL_VERIFY_PATH}">
<input type="hidden" name="token" value="${esc(view.token)}">
<button type="submit">Start the crawl</button>
</form>
<p>Next you create a free account and watch the crawl live.</p>`
      : `<h1>${esc(view.title)}</h1>
<p>${esc(view.text)}</p>
<p><a href="https://makepdfaccessible.com/free-report/">Back to the free report</a></p>`;
  const title = view.kind === 'start' ? 'Start your free crawl' : view.title;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Make PDF Accessible</title>
<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:0;background:#1d4ed8;color:#fff;cursor:pointer}button:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}</style>
</head><body><main>
${main}
</main></body></html>`;
}

const page = (html: string, status = 200) =>
  new Response(html, { status, headers: PAGE_HEADERS });

async function verify(request: Request, env: Env): Promise<Response> {
  if (request.method === 'GET') {
    const token = new URL(request.url).searchParams.get('token') ?? '';
    const pending = await pendingFor(env, token);
    if (!pending) {
      const e = notFound();
      return page(
        verifyPage({
          kind: 'message',
          title: 'Link not found',
          text: e.message,
        }),
        404
      );
    }
    if (!pending.fresh && !pending.tenant_id) {
      const e = expired();
      return page(
        verifyPage({ kind: 'message', title: 'Link expired', text: e.message }),
        410
      );
    }
    return page(verifyPage({ kind: 'start', host: pending.host, token }));
  }
  if (request.method !== 'POST') {
    return new Response('GET or POST only', { status: 405 });
  }
  if (!(await linkAllowed(request, env))) {
    return page(
      verifyPage({
        kind: 'message',
        title: 'Too many requests',
        text: 'Please wait a minute and try again.',
      }),
      429
    );
  }
  const form = await request.formData().catch(() => null);
  const token = String(form?.get('token') ?? '');
  try {
    const link = await startVerified(env, token);
    return new Response(null, {
      status: 303,
      headers: { location: link, 'cache-control': 'no-store' },
    });
  } catch (error) {
    if (error instanceof HttpError) {
      const title =
        error.status === 429
          ? 'Not started today'
          : error.status === 410
            ? 'Link expired'
            : error.status === 404
              ? 'Link not found'
              : 'Not started';
      return page(
        verifyPage({ kind: 'message', title, text: error.message }),
        error.status
      );
    }
    console.error('free crawl start failed', error);
    return page(
      verifyPage({
        kind: 'message',
        title: 'The crawl could not start',
        text: 'Something went wrong on our side. Please press Start again from the e-mail link, or email us.',
      }),
      500
    );
  }
}

export async function handleFreeCrawls(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  fetcher: typeof fetch = fetch
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === FREE_CRAWL_VERIFY_PATH) return verify(request, env);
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
  if (pathname === FREE_CRAWLS_CONFIG_PATH) {
    if (request.method !== 'GET') {
      return withCors(
        json({ error_code: 'METHOD_NOT_ALLOWED', message: 'GET only' }, 405)
      );
    }
    return withCors(
      json({
        turnstile_site_key: env.TURNSTILE_SITE_KEY ?? null,
        max_pages: FREE_CRAWL_MAX_PAGES,
      })
    );
  }
  if (request.method !== 'POST') {
    return withCors(
      json({ error_code: 'METHOD_NOT_ALLOWED', message: 'POST only' }, 405)
    );
  }
  try {
    return withCors(await request_(request, env, ctx, fetcher));
  } catch (error) {
    if (error instanceof HttpError) {
      return withCors(
        json(
          { error_code: error.errorCode, message: error.message },
          error.status
        )
      );
    }
    console.error('free crawl request failed', error);
    return withCors(
      json(
        {
          error_code: 'INTERNAL',
          message:
            'We could not take the request. Please try again, or email us.',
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
        source: string;
        created_by: string | null;
        claimed_at: string | null;
        expires_at: string;
      }>(
        `UPDATE free_crawls SET ready_sent_at = now()
          WHERE crawl_id = $1 AND ready_sent_at IS NULL
          RETURNING id, site_id, host, email, source, created_by, claimed_at, expires_at`,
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
      const counts = {
        pdfs: Number(t?.pdfs ?? 0),
        needWork: Number(t?.need_work ?? 0),
        pages: Number(t?.pages ?? 0),
      };
      // Kept for the operator's list of prospect crawls (prospects.ts).
      await tx.query(
        `UPDATE free_crawls
            SET pdf_count = $2, need_work_count = $3, need_work_pages = $4
          WHERE id = $1`,
        [row.id, counts.pdfs, counts.needWork, counts.pages]
      );
      return { row, counts };
    });
    if (!found) return false;
    const base = appBase(env);
    if (found.row.source === 'operator') {
      if (!found.row.created_by) return false;
      return await sendMail(
        env,
        operatorReadyMail(
          found.row.created_by,
          found.row.email,
          found.row.host,
          found.counts,
          prospectSignInUrl(
            base,
            dashboardUrl(env, base),
            found.row.email,
            found.row.site_id
          ),
          env.ENVIRONMENT
        )
      );
    }
    const claimed = Boolean(found.row.claimed_at);
    if (!claimed && new Date(found.row.expires_at).getTime() < Date.now())
      return false;
    const href = claimed
      ? dashboardUrl(env, base)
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

/** Free crawls the hourly sweep looks at in one run. */
export const SWEEP_BATCH = 100;

/**
 * The hourly clean-up (services/db 0028): delete requests nobody verified (after two days),
 * and the tenant of each free crawl nobody claimed before it expired, with its site, crawls
 * and inventory. The database refuses a tenant anyone joined, paid for, sent documents to or
 * is still crawling, so a crawl that is running is never cut short. Answers what went.
 */
export async function sweepFreeCrawls(
  env: Env
): Promise<{ unverified: number; tenants: number }> {
  const sweep = { 'app.free_crawl_sweep': 'on' };
  const unverified = await withLookup(env, sweep, (tx) =>
    tx.query<{ id: string }>(
      `DELETE FROM free_crawls
        WHERE id IN (SELECT id FROM free_crawls WHERE tenant_id IS NULL LIMIT $1)
        RETURNING id`,
      [SWEEP_BATCH * 10]
    )
  );
  const expired = await withLookup(env, sweep, (tx) =>
    tx.query<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM free_crawls
        WHERE tenant_id IS NOT NULL LIMIT $1`,
      [SWEEP_BATCH]
    )
  );
  let tenants = 0;
  for (const { tenant_id } of expired) {
    try {
      const done = await withLookup(env, {}, (tx) =>
        tx.query<{ purged: boolean }>(
          'SELECT purge_unclaimed_free_crawl($1) AS purged',
          [tenant_id]
        )
      );
      if (done[0]?.purged) tenants += 1;
    } catch (error) {
      console.error('free crawl tenant purge failed', tenant_id, error);
    }
  }
  if (unverified.length || tenants) {
    console.log(
      JSON.stringify({
        event: 'free_crawls.swept',
        unverified: unverified.length,
        tenants,
      })
    );
  }
  return { unverified: unverified.length, tenants };
}
