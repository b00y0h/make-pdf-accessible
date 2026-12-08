// The buyer's side of self-service checkout. Stripe Checkout takes the payment before the
// buyer has an account; the pipeline Worker's Stripe webhook then creates the tenant with no
// members and keeps the SHA-256 of the Checkout Session id (services/db 0012). The buyer
// comes back here with that id, signs in or creates an account, and claims the tenant: they
// become its owner and the claim is cleared, so the id works once.
//
//   GET  /billing/claim?session_id=cs_...   the page: sign in, then claim
//   POST /v1/billing/claim {sessionId}      make the signed-in person the owner
import type pg from 'pg';
import { withContext } from './db.ts';
import { HttpError } from './http.ts';

/** A Stripe Checkout Session id, test or live. */
export const CHECKOUT_SESSION = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;

export const isCheckoutSessionId = (value: unknown): value is string =>
  typeof value === 'string' && CHECKOUT_SESSION.test(value);

export interface Claimed {
  tenantId: string;
  name: string;
}

export async function claimTenant(
  pool: pg.Pool,
  userId: string,
  sessionId: string
): Promise<Claimed> {
  if (!isCheckoutSessionId(sessionId)) {
    throw new HttpError(400, 'INVALID_SESSION', 'not a Checkout Session id');
  }
  const found = await withContext(pool, { claimToken: sessionId }, async (tx) =>
    tx.query<{ tenant_id: string }>('SELECT tenant_id FROM billing_accounts')
  );
  const tenantId = found[0]?.tenant_id;
  if (!tenantId) {
    // Either the payment's webhook has not arrived yet, or the tenant was claimed already.
    throw new HttpError(
      404,
      'CLAIM_NOT_FOUND',
      'no unclaimed purchase for that checkout yet'
    );
  }
  return withContext(pool, { tenantId, userId }, async (tx) => {
    const cleared = await tx.query<{ tenant_id: string }>(
      `UPDATE billing_accounts SET claim_token_sha256 = NULL, claimed_at = now()
        WHERE tenant_id = $1 AND claim_token_sha256 IS NOT NULL
        RETURNING tenant_id`,
      [tenantId]
    );
    if (!cleared.length) {
      throw new HttpError(409, 'ALREADY_CLAIMED', 'this purchase was claimed');
    }
    await tx.query(
      `INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, 'owner')
       ON CONFLICT (user_id, tenant_id) DO UPDATE SET role = 'owner'`,
      [userId, tenantId]
    );
    const tenant = await tx.query<{ name: string }>(
      'SELECT name FROM tenants WHERE id = $1',
      [tenantId]
    );
    return { tenantId, name: tenant[0]?.name ?? '' };
  });
}

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 30rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  [role=alert] { color: #b00020; }
`;

/** The claim page. It retries for a while: the webhook can land a few seconds after Stripe
 * sends the buyer back. */
export function claimPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Finish setting up · Make PDF Accessible</title><style>${STYLE}</style></head>
<body><main>
<h1>Finish setting up your account</h1>
<div id="status" role="status">Checking your purchase…</div>
</main>
<script>
const status = document.getElementById('status');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const sessionId = new URLSearchParams(location.search).get('session_id') || '';
const say = (html, alert) => { status.innerHTML = html; status.setAttribute('role', alert ? 'alert' : 'status'); };
async function claim(tries) {
  const who = await fetch('/v1/session', { credentials: 'include' });
  if (who.status === 401) {
    location.href = '/sign-in?redirect=' + encodeURIComponent(location.pathname + location.search);
    return;
  }
  const res = await fetch('/v1/billing/claim', { method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }) });
  if (res.ok) {
    const body = await res.json();
    say('<p>You are the owner of <strong>' + esc(body.name) + '</strong>. Your Starter plan is active.</p>' +
        '<p><a href="/account">Go to your account</a></p>');
    return;
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 404 && tries > 0) {
    say('Waiting for the payment to be confirmed…');
    setTimeout(() => claim(tries - 1), 3000);
    return;
  }
  if (res.status === 409) {
    say('<p>This purchase is already set up. <a href="/account">Go to your account</a>.</p>');
    return;
  }
  say('<p>We could not finish setting up (' + esc(body.message || res.status) + ').' +
      ' Reply to your receipt e-mail and we will sort it out.</p>', true);
}
claim(20);
</script></body></html>`;
}
