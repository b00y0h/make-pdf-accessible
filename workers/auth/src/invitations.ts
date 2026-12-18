// Team invitations (services/db 0031): an owner or admin invites someone who has not signed in
// yet. We keep a SHA-256 of a random token and e-mail a link carrying it; whoever opens the
// link while signed in joins with the invited role. Sign-up does not require a verified
// address, so the link (which only the invited mailbox receives) is the proof, never an
// address that merely matches.
//
//   POST /v1/invitations/accept   {token}   join the invitation's tenant (signed in)
//
// Creating, listing and revoking are tenant routes (tenants.ts).
import type pg from 'pg';
import { type Tx, withContext } from './db.ts';
import type { Env } from './env.ts';
import { HttpError } from './http.ts';
import { STYLE, topBar } from './theme.ts';

export const INVITE_DAYS = 14;

/** A random token for the link: 32 bytes, base64url. */
export function newInviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export const isInviteToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

/** Where the invited person goes: the accept page on the app host (invitePage). */
export function inviteUrl(env: Env, token: string): string {
  let base = env.AUTH_BASE_URL;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return `${base}/invite?token=${encodeURIComponent(token)}`;
}

export interface InviteMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function inviteMail(
  env: Env,
  to: string,
  tenantName: string,
  inviter: string,
  role: string,
  url: string
): InviteMail {
  const prefix = env.ENVIRONMENT === 'prod' ? '' : `[${env.ENVIRONMENT}] `;
  const subject = `${prefix}Join ${tenantName} on Make PDF Accessible`;
  const intro = `${inviter} invited you to join ${tenantName} on Make PDF Accessible as ${role === 'admin' ? 'an' : 'a'} ${role}.`;
  const lines = [
    intro,
    '',
    'Sign in or create an account, then open this link to join:',
    url,
    '',
    `The link works once and expires in ${INVITE_DAYS} days. If you weren't expecting it, you can ignore this e-mail.`,
    '',
    'Make PDF Accessible',
  ];
  return {
    to,
    subject,
    text: lines.join('\n'),
    html: `<!doctype html><html lang="en"><body style="font-family:system-ui,sans-serif;line-height:1.5;max-width:34rem">
<p>${esc(intro)}</p>
<p><a href="${esc(url)}">Join ${esc(tenantName)}</a> (sign in or create an account first).</p>
<p>The link works once and expires in ${INVITE_DAYS} days. If you weren't expecting it, you can ignore this e-mail.</p>
<p>Make PDF Accessible</p>
</body></html>`,
  };
}

/** Send the invitation, or log (without the address) where no sender is bound. */
export async function sendInvite(env: Env, mail: InviteMail): Promise<boolean> {
  if (!env.EMAIL || !env.EMAIL_FROM) {
    console.log(
      JSON.stringify({ event: 'email.skipped', reason: 'no sender bound' })
    );
    return false;
  }
  await env.EMAIL.send({
    from: { email: env.EMAIL_FROM, name: 'Make PDF Accessible' },
    to: [mail.to],
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  return true;
}

interface InvitationRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  role: string;
  expires_at: Date | string;
  accepted_at: Date | string | null;
  revoked_at: Date | string | null;
}

/** Whether an invitation can still be used, and if not, the error that says why. */
export function usable(row: InvitationRow | undefined, now = new Date()) {
  if (!row || row.revoked_at)
    return new HttpError(
      404,
      'INVITATION_NOT_FOUND',
      'this invitation link is not valid; ask for a new one'
    );
  if (row.accepted_at)
    return new HttpError(
      409,
      'INVITATION_USED',
      'this invitation has already been used'
    );
  if (new Date(row.expires_at) <= now)
    return new HttpError(
      410,
      'INVITATION_EXPIRED',
      'this invitation has expired; ask for a new one'
    );
  return null;
}

/** Join the invitation's tenant as `userId`. Returns the tenant and role. */
export async function acceptInvitation(
  pool: pg.Pool,
  userId: string,
  token: string
): Promise<{
  tenantId: string;
  tenantName: string;
  role: string;
  alreadyMember: boolean;
}> {
  if (!isInviteToken(token))
    throw new HttpError(
      404,
      'INVITATION_NOT_FOUND',
      'this invitation link is not valid; ask for a new one'
    );
  return withContext(pool, { userId, inviteToken: token }, async (tx: Tx) => {
    const [row] = await tx.query<InvitationRow>(
      `SELECT id, tenant_id, role, expires_at, accepted_at, revoked_at
           FROM tenant_invitations FOR UPDATE`
    );
    const problem = usable(row);
    if (problem) throw problem;
    const invitation = row as InvitationRow;
    // The tenant is known now: act inside it for the membership and the invitation.
    await tx.query("SELECT set_config('app.tenant_id', $1, true)", [
      invitation.tenant_id,
    ]);
    const existing = await tx.query<{ role: string }>(
      'SELECT role FROM memberships WHERE tenant_id = $1 AND user_id = $2',
      [invitation.tenant_id, userId]
    );
    if (!existing.length) {
      await tx.query(
        `INSERT INTO memberships (user_id, tenant_id, role, invited_by)
           SELECT $1, $2, $3, invited_by FROM tenant_invitations WHERE id = $4`,
        [userId, invitation.tenant_id, invitation.role, invitation.id]
      );
    }
    await tx.query(
      `UPDATE tenant_invitations SET accepted_at = now(), accepted_by = $2
          WHERE id = $1`,
      [invitation.id, userId]
    );
    const tenant = await tx.query<{ name: string }>(
      'SELECT name FROM tenants WHERE id = $1',
      [invitation.tenant_id]
    );
    return {
      tenantId: invitation.tenant_id,
      tenantName: tenant[0]?.name ?? '',
      role: existing[0]?.role ?? invitation.role,
      alreadyMember: existing.length > 0,
    };
  });
}

/** The page an invitation link opens. Someone not signed in goes to sign-in (or sign-up, the
 * likelier case) and comes back; joining takes a press of the button, so a link scanner that
 * runs scripts can't use the invitation up. */
export function invitePage(dashboardUrl = '/dashboard'): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Join your team · Make PDF Accessible</title><style>${STYLE}</style></head>
<body>
${topBar()}
<main class="narrow"><div class="card">
<h1>Join your team</h1>
<div id="status" role="status">Checking your sign-in…</div>
<p id="join-row" hidden><button type="button" id="join">Join</button></p>
</div></main>
<script>
const status = document.getElementById('status');
const row = document.getElementById('join-row');
const button = document.getElementById('join');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const token = new URLSearchParams(location.search).get('token') || '';
const dashboard = ${JSON.stringify(dashboardUrl).replace(/</g, '\\u003c')};
const say = (html, alert) => { status.innerHTML = html; status.setAttribute('role', alert ? 'alert' : 'status'); };
async function start() {
  if (!token) { say('<p>This link is missing its invitation. Open the link from your e-mail again.</p>', true); return; }
  const who = await fetch('/v1/session', { credentials: 'include' });
  if (who.status === 401) {
    location.href = '/sign-in?mode=signup&redirect=' + encodeURIComponent(location.pathname + location.search);
    return;
  }
  const me = await who.json().catch(() => ({}));
  say('<p>You are signed in as <strong>' + esc(me.user && me.user.email) + '</strong>. Join the team that invited you?</p>');
  row.hidden = false;
  button.focus();
}
button.addEventListener('click', async () => {
  button.disabled = true;
  const res = await fetch('/v1/invitations/accept', { method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  const body = await res.json().catch(() => ({}));
  row.hidden = true;
  if (res.ok) {
    const where = esc(dashboard) + '?tenant=' + encodeURIComponent(body.tenantId);
    say(body.alreadyMember
      ? '<p>You were already a member of <strong>' + esc(body.tenantName) + '</strong>. <a href="' + where + '">Go to the dashboard</a>.</p>'
      : '<p>You joined <strong>' + esc(body.tenantName) + '</strong> as ' + esc(body.role) + '. <a href="' + where + '">Go to the dashboard</a>.</p>');
    return;
  }
  say('<p>' + esc(body.message || 'We could not add you (' + res.status + ').') + '</p>', true);
});
start();
</script></body></html>`;
}
