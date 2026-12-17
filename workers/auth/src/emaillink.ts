// Signing in with a link sent by e-mail (BetterAuth's magic link plugin, auth.ts), and
// claiming the crawls recorded for that address (services/db 0029).
//
// Who it is for: someone whose site we crawled before they had an account. A free crawl from
// the marketing site, or a prospect crawl an operator started (workers/pipeline prospects.ts),
// keeps the address it is for. Signing in with a link sent to that address proves they hold
// it, so it makes them the owner of every verified, unclaimed crawl recorded for it, and they
// land on the crawl's results. No password to choose first.
//
// Who gets a link: an address with a crawl waiting for it, or an existing account. Never an
// account with two-step sign-in on (a link would skip the second step), never an address
// whose organization requires single sign-on, and at most LINKS_PER_WINDOW links an address
// in LINK_MINUTES. Anyone else is told the same "check your e-mail" and nothing is sent, so
// the form tells nobody which addresses have accounts, and cannot be used to mail strangers.
//
//   GET /sign-in/link?token=...   the page the e-mailed link opens: one button that signs in.
//                                 A button, because mail scanners open links, and BetterAuth's
//                                 own verify link (a GET) would spend the token.
import type pg from 'pg';
import { withContext } from './db.ts';
import { emailDomain } from './domains.ts';
import { type Env, isLocal } from './env.ts';
import { routeForDomain } from './identity.ts';
import { STYLE, topBar } from './theme.ts';

export const SIGN_IN_LINK_PATH = '/sign-in/link';
/** How long a sign-in link works. */
export const LINK_MINUTES = 15;
/** Links one address may be sent in LINK_MINUTES. */
export const LINKS_PER_WINDOW = 3;

export type LinkRefusal =
  'sso_required' | 'two_factor' | 'no_account' | 'too_many';

export interface LinkCheck {
  allowed: boolean;
  reason?: LinkRefusal;
}

/** Crawls waiting for this address: verified, unclaimed and not expired. */
async function waitingCrawls(pool: pg.Pool, email: string): Promise<number> {
  const rows = await withContext(pool, { claimEmail: email }, (tx) =>
    tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM free_crawls
        WHERE claimed_at IS NULL AND expires_at > now()`
    )
  );
  return Number(rows[0]?.n ?? 0);
}

/** Whether a sign-in link may go to `email` now (see the top of this file). */
export async function mayGetLink(
  pool: pg.Pool,
  email: string
): Promise<LinkCheck> {
  const address = email.trim().toLowerCase();
  const domain = emailDomain(address);
  if (domain && (await routeForDomain(pool, domain))?.ssoRequired) {
    return { allowed: false, reason: 'sso_required' };
  }
  const users = await pool.query<{ two_factor: boolean }>(
    `SELECT coalesce("twoFactorEnabled", false) AS two_factor
       FROM auth."user" WHERE lower(email) = $1`,
    [address]
  );
  const user = users.rows[0];
  if (user?.two_factor) return { allowed: false, reason: 'two_factor' };
  if (!user && (await waitingCrawls(pool, address)) === 0) {
    return { allowed: false, reason: 'no_account' };
  }
  const recent = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM auth.verification
      WHERE identifier LIKE 'magic-link:%'
        AND lower(value::jsonb ->> 'email') = $1
        AND "createdAt" > now() - make_interval(mins => $2)`,
    [address, LINK_MINUTES]
  );
  // This request's own row is already written when sendMagicLink runs.
  if (Number(recent.rows[0]?.n ?? 0) > LINKS_PER_WINDOW) {
    return { allowed: false, reason: 'too_many' };
  }
  return { allowed: true };
}

export interface ClaimedByEmail {
  tenantId: string;
  siteId: string | null;
}

/**
 * Make `userId` the owner of every crawl waiting for `email`. Call only once the person has
 * proved the address (a sign-in link). The newest becomes the tenant they sign in to.
 */
export async function claimByEmail(
  pool: pg.Pool,
  userId: string,
  email: string
): Promise<ClaimedByEmail[]> {
  const address = email.trim().toLowerCase();
  if (!address.includes('@')) return [];
  const found = await withContext(pool, { claimEmail: address }, (tx) =>
    tx.query<{ id: string; tenant_id: string; site_id: string | null }>(
      `SELECT id, tenant_id, site_id FROM free_crawls
        WHERE claimed_at IS NULL AND expires_at > now()
        ORDER BY created_at`
    )
  );
  const claimed: ClaimedByEmail[] = [];
  for (const row of found) {
    const done = await withContext(
      pool,
      { tenantId: row.tenant_id, userId },
      async (tx) => {
        const cleared = await tx.query(
          `UPDATE free_crawls SET claim_token_sha256 = NULL, claimed_by = $2,
                  claimed_at = now()
            WHERE id = $1 AND claimed_at IS NULL RETURNING id`,
          [row.id, userId]
        );
        if (!cleared.length) return false;
        await tx.query(
          `INSERT INTO memberships (user_id, tenant_id, role, preferred_at)
             VALUES ($1, $2, 'owner', clock_timestamp())
             ON CONFLICT (user_id, tenant_id)
               DO UPDATE SET role = 'owner', preferred_at = clock_timestamp()`,
          [userId, row.tenant_id]
        );
        return true;
      }
    );
    if (done) claimed.push({ tenantId: row.tenant_id, siteId: row.site_id });
  }
  return claimed;
}

/** BetterAuth's verify URL, moved to our page (same query: token and where to go after). */
export function linkPageUrl(verifyUrl: string): string {
  const url = new URL(verifyUrl);
  url.pathname = SIGN_IN_LINK_PATH;
  return url.toString();
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface LinkMail {
  to: string[];
  subject: string;
  text: string;
  html: string;
}

export function linkMail(
  to: string,
  link: string,
  environment?: string
): LinkMail {
  const prefix =
    !environment || environment === 'prod' ? '' : `[${environment}] `;
  const lines = [
    'Here is your link to sign in to Make PDF Accessible.',
    `It works once, for ${LINK_MINUTES} minutes. If you did not ask for it, ignore this e-mail.`,
  ];
  return {
    to: [to],
    subject: `${prefix}Your sign-in link for Make PDF Accessible`,
    text: [...lines, '', `Sign in: ${link}`, '', 'Make PDF Accessible'].join(
      '\n\n'
    ),
    html: `<!doctype html><html lang="en"><body style="font-family:system-ui,sans-serif;line-height:1.5;max-width:34rem">
${lines.map((l) => `<p>${esc(l)}</p>`).join('\n')}
<p><a href="${esc(link)}">Sign in to Make PDF Accessible</a></p>
<p>Make PDF Accessible</p>
</body></html>`,
  };
}

/**
 * Send the sign-in link, or say why not. Where no sender is bound the link is logged: with its
 * address only locally, where there is no mail.
 */
export async function sendLink(
  env: Env,
  pool: pg.Pool,
  email: string,
  verifyUrl: string
): Promise<LinkCheck & { sent: boolean }> {
  const check = await mayGetLink(pool, email);
  if (!check.allowed) {
    console.log(
      JSON.stringify({ event: 'sign_in_link.refused', reason: check.reason })
    );
    return { ...check, sent: false };
  }
  const link = linkPageUrl(verifyUrl);
  if (!env.EMAIL || !env.EMAIL_FROM) {
    console.log(
      JSON.stringify({
        event: 'sign_in_link.skipped',
        reason: 'no sender bound',
        ...(isLocal(env) ? { email, link } : {}),
      })
    );
    return { ...check, sent: false };
  }
  const mail = linkMail(email, link, env.ENVIRONMENT);
  await env.EMAIL.send({
    from: { email: env.EMAIL_FROM, name: 'Make PDF Accessible' },
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  return { ...check, sent: true };
}

/** The page the e-mailed link opens: one button that signs in. */
export function signInLinkPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Sign in · Make PDF Accessible</title><style>${STYLE}</style></head>
<body>
${topBar()}
<main class="narrow"><div class="card">
<h1>Sign in to Make PDF Accessible</h1>
<p>Press the button to finish signing in. The link works once, for ${LINK_MINUTES} minutes.</p>
<button type="button" id="go">Sign in</button>
<p id="error" role="alert"></p>
</div></main>
<script>
const params = new URLSearchParams(location.search);
document.getElementById('go').addEventListener('click', () => {
  if (!params.get('token')) {
    document.getElementById('error').textContent = 'This link is not complete. Ask for a new one from the sign-in page.';
    return;
  }
  location.href = '/api/auth/magic-link/verify?' + params.toString();
});
</script></body></html>`;
}
