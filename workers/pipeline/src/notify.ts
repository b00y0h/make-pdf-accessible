// Emails to a tenant's people about its account, through the Cloudflare Email Sending binding
// (EMAIL, from EMAIL_FROM; infra config `customerEmail`). Where it is not bound (dev, staging:
// the nonprod account has no sending domain) a notice is only logged, without addresses.
//
// Notices go to the tenant's owners, admins and billing members, else the address that bought
// its plan. Each kind goes out at most once per THROTTLE_MINUTES per tenant (tenant_notices,
// services/db 0018), so a bulk upload sends one email, not hundreds.
//
// The first kind is `jobs_waiting`: jobs held back by the plan's concurrent-job limit
// (jobqueue.ts), with a link that runs one now after payment.
import { type Tx, withTenant } from './db.ts';
import type { Env } from './env.ts';

export const THROTTLE_MINUTES = 60;
const NOTICE_ROLES = ['owner', 'admin', 'billing'];

export interface Mail {
  to: string[];
  subject: string;
  text: string;
  html: string;
}

/**
 * Record that `kind` goes out now, unless it went out in the last `minutes`. True when it is
 * due (and now recorded), in one statement, so two concurrent callers cannot both send.
 */
export async function claimNotice(
  tx: Tx,
  kind: string,
  minutes = THROTTLE_MINUTES
): Promise<boolean> {
  const rows = await tx.query<{ kind: string }>(
    `INSERT INTO tenant_notices (tenant_id, kind) VALUES (app_current_tenant_id(), $1)
     ON CONFLICT (tenant_id, kind) DO UPDATE SET sent_at = now()
       WHERE tenant_notices.sent_at < now() - make_interval(mins => $2)
     RETURNING kind`,
    [kind, minutes]
  );
  return rows.length > 0;
}

/** Who hears about the account: owners, admins and billing members, else the buyer. */
export async function noticeRecipients(tx: Tx): Promise<string[]> {
  const members = await tx.query<{ email: string }>(
    `SELECT DISTINCT lower(u.email) AS email
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.tenant_id = app_current_tenant_id() AND m.role = ANY($1::text[])
      ORDER BY 1 LIMIT 20`,
    [NOTICE_ROLES]
  );
  if (members.length) return members.map((m) => m.email);
  const buyer = await tx.query<{ email: string | null }>(
    `SELECT buyer_email AS email FROM billing_accounts
      WHERE tenant_id = app_current_tenant_id()`
  );
  return buyer[0]?.email ? [buyer[0].email.toLowerCase()] : [];
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The jobs_waiting email: how many wait, why, and how to run one now. */
export function waitingMail(
  to: string[],
  waiting: number,
  limit: number,
  runNowUrl: string,
  environment: string
): Mail {
  const prefix = environment === 'prod' ? '' : `[${environment}] `;
  const jobs = waiting === 1 ? '1 document is' : `${waiting} documents are`;
  const plan = `Your plan works on ${limit} document${limit === 1 ? '' : 's'} at a time`;
  const lines = [
    `${jobs} waiting their turn.`,
    '',
    `${plan}, so the rest wait and start by themselves, oldest first, as each one finishes. You don't need to do anything.`,
    '',
    `To start the next one now instead, pay to run it at once (its pages are billed as usual):`,
    runNowUrl,
    '',
    'Make PDF Accessible',
  ];
  return {
    to,
    subject: `${prefix}${jobs} waiting their turn`,
    text: lines.join('\n'),
    html: `<!doctype html><html lang="en"><body style="font-family:system-ui,sans-serif;line-height:1.5;max-width:34rem">
<p><strong>${esc(jobs)} waiting their turn.</strong></p>
<p>${esc(plan)}, so the rest wait and start by themselves, oldest first, as each one finishes. You don't need to do anything.</p>
<p>To start the next one now instead, <a href="${esc(runNowUrl)}">pay to run it at once</a>. Its pages are billed as usual.</p>
<p>Make PDF Accessible</p>
</body></html>`,
  };
}

/** Send `mail`, or log that it would have gone where no sender is bound. */
export async function sendMail(env: Env, mail: Mail): Promise<boolean> {
  if (!mail.to.length) return false;
  if (!env.EMAIL || !env.EMAIL_FROM) {
    console.log(
      JSON.stringify({
        event: 'email.skipped',
        reason: 'no sender bound',
        subject: mail.subject,
        recipients: mail.to.length,
      })
    );
    return false;
  }
  await env.EMAIL.send({
    from: { email: env.EMAIL_FROM, name: 'Make PDF Accessible' },
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  return true;
}

/**
 * Tell the tenant jobs are waiting, at most once an hour. Never throws: a notice that fails is
 * logged, and the job still waits and still answers with its place in line.
 */
export async function notifyWaiting(
  env: Env,
  tenantId: string,
  limit: number,
  runNowUrl: string
): Promise<void> {
  try {
    const mail = await withTenant(env, tenantId, async (tx) => {
      if (!(await claimNotice(tx, 'jobs_waiting'))) return null;
      const counted = await tx.query<{ n: string | number }>(
        `SELECT count(*) AS n FROM jobs
          WHERE tenant_id = app_current_tenant_id() AND status = 'waiting'`
      );
      return waitingMail(
        await noticeRecipients(tx),
        Number(counted[0]?.n ?? 1),
        limit,
        runNowUrl,
        env.ENVIRONMENT ?? 'local'
      );
    });
    if (mail) await sendMail(env, mail);
  } catch (error) {
    console.error('waiting notice failed', tenantId, error);
  }
}
