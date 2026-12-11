// Claiming a free website crawl (services/db 0027). The marketing site's free crawl runs in a
// tenant of its own before the visitor has an account; the pipeline Worker gives them a claim
// link (on the page and by e-mail). They come here with its token, sign in or create an
// account, and claim the tenant: they become its owner, it becomes the tenant they sign in
// to, and the dashboard shows the crawl, still running if it is. The token works once.
//
//   GET  /free-crawl/claim?token=...   the page: create an account or sign in, then claim
//   POST /v1/free-crawl/claim {token}  make the signed-in person the owner
import type pg from 'pg';
import { withContext } from './db.ts';
import { HttpError } from './http.ts';
import { STYLE, topBar } from './theme.ts';

/** The pipeline Worker's claim token: base64url of an HMAC-SHA256. */
export const FREE_CRAWL_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const isFreeCrawlToken = (value: unknown): value is string =>
  typeof value === 'string' && FREE_CRAWL_TOKEN.test(value);

export interface ClaimedCrawl {
  tenantId: string;
  name: string;
  siteId: string;
  crawlId: string;
}

export async function claimFreeCrawl(
  pool: pg.Pool,
  userId: string,
  token: string,
  now: Date = new Date()
): Promise<ClaimedCrawl> {
  if (!isFreeCrawlToken(token)) {
    throw new HttpError(400, 'INVALID_TOKEN', 'not a free crawl link');
  }
  const found = await withContext(pool, { claimToken: token }, (tx) =>
    tx.query<{
      id: string;
      tenant_id: string;
      site_id: string;
      crawl_id: string;
      expires_at: Date | string;
    }>('SELECT id, tenant_id, site_id, crawl_id, expires_at FROM free_crawls')
  );
  const row = found[0];
  if (!row) {
    throw new HttpError(
      404,
      'CLAIM_NOT_FOUND',
      'this link was used already or is not valid'
    );
  }
  if (new Date(row.expires_at).getTime() < now.getTime()) {
    throw new HttpError(410, 'CLAIM_EXPIRED', 'this link has expired');
  }
  return withContext(pool, { tenantId: row.tenant_id, userId }, async (tx) => {
    const cleared = await tx.query(
      `UPDATE free_crawls SET claim_token_sha256 = NULL, claimed_by = $2,
                claimed_at = now()
          WHERE id = $1 AND claim_token_sha256 IS NOT NULL RETURNING id`,
      [row.id, userId]
    );
    if (!cleared.length) {
      throw new HttpError(409, 'ALREADY_CLAIMED', 'this crawl was claimed');
    }
    // The tenant they sign in to from now on (identity.ts membershipsOf).
    await tx.query(
      `INSERT INTO memberships (user_id, tenant_id, role, preferred_at)
         VALUES ($1, $2, 'owner', now())
         ON CONFLICT (user_id, tenant_id)
           DO UPDATE SET role = 'owner', preferred_at = now()`,
      [userId, row.tenant_id]
    );
    const tenant = await tx.query<{ name: string }>(
      'SELECT name FROM tenants WHERE id = $1',
      [row.tenant_id]
    );
    return {
      tenantId: row.tenant_id,
      name: tenant[0]?.name ?? '',
      siteId: row.site_id,
      crawlId: row.crawl_id,
    };
  });
}

/**
 * The claim page. Signed out, it sends the visitor to create an account (or sign in) and
 * back; signed in, it claims and opens the dashboard on the crawl.
 */
export function claimFreeCrawlPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Your free crawl · Make PDF Accessible</title><style>${STYLE}</style></head>
<body>
${topBar()}
<main class="narrow"><div class="card">
<h1>Watch your crawl</h1>
<div id="status" role="status">Opening your crawl…</div>
</div></main>
<script>
const status = document.getElementById('status');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const token = new URLSearchParams(location.search).get('token') || '';
const say = (html, alert) => { status.innerHTML = html; status.setAttribute('role', alert ? 'alert' : 'status'); };
async function claim() {
  const who = await fetch('/v1/session', { credentials: 'include' });
  if (who.status === 401) {
    // New visitors create an account first; the sign-in page offers "I already have one".
    location.href = '/sign-in?mode=signup&redirect=' + encodeURIComponent(location.pathname + location.search);
    return;
  }
  const res = await fetch('/v1/free-crawl/claim', { method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  const body = await res.json().catch(() => ({}));
  if (res.ok) {
    say('<p>The crawl of <strong>' + esc(body.name) + '</strong> is yours. Opening your dashboard…</p>');
    location.replace('/dashboard?welcome=free-crawl&site=' + encodeURIComponent(body.siteId));
    return;
  }
  if (res.status === 404 || res.status === 409) {
    say('<p>This link was used already. If that was you, <a href="/dashboard">open your dashboard</a>.</p>');
    return;
  }
  if (res.status === 410) {
    say('<p>This link has expired. <a href="https://makepdfaccessible.com/free-report/">Start a new free crawl</a>.</p>');
    return;
  }
  say('<p>We could not open your crawl (' + esc(body.message || res.status) + ').' +
      ' Reply to the e-mail we sent and we will sort it out.</p>', true);
}
claim();
</script></body></html>`;
}
