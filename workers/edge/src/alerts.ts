// Email alerts for the marketing forms: after the API accepts a lead or a site report request
// (202), the edge Worker emails what the visitor sent to the team, through the Cloudflare Email
// Sending binding. The API has already stored the request (intake/ in the public bucket), so an
// alert that fails to send loses nothing; it is logged and dropped.

/** Routes whose accepted requests raise an alert, and the id field of their 202 body. */
export const ALERT_ROUTES: Record<string, { kind: string; idField: string }> = {
  '/v1/public/leads': { kind: 'lead', idField: 'lead_id' },
  '/v1/public/site-report': { kind: 'site_report', idField: 'report_id' },
};

export interface LeadAlertEnv {
  /** The send_email binding; absent where alerts are off (no sending domain). */
  LEAD_ALERTS?: SendEmail;
  LEAD_ALERT_FROM?: string;
  LEAD_ALERT_TO?: string;
}

export interface Alert {
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
}

const FIELDS: Array<[string, string]> = [
  ['name', 'Name'],
  ['email', 'Email'],
  ['institution', 'Institution'],
  ['role', 'Role'],
  ['website', 'Website'],
  ['site_url', 'Site'],
  ['institution_type', 'Institution type'],
  ['source', 'Form'],
  ['message', 'Message'],
];

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ').slice(0, 120);

/**
 * Reserved example domains (RFC 2606) never belong to a real visitor; the post-deploy smoke test
 * (infra/alchemy/scripts/smoke-api.mjs) uses them, so they raise no alert.
 */
const isExampleAddress = (email: string | undefined) =>
  !!email && /@(.+\.)?example\.(com|org|net|edu)$/i.test(email);

/**
 * The alert for one accepted request, or null when the body is not an object or comes from a
 * reserved example address.
 */
export function buildAlert(
  kind: string,
  requestBody: unknown,
  recordId: string,
  environment: string
): Alert | null {
  if (!requestBody || typeof requestBody !== 'object') return null;
  const body = requestBody as Record<string, unknown>;
  const value = (key: string) => {
    const v = body[key];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };

  if (isExampleAddress(value('email'))) return null;

  const rows = FIELDS.flatMap(([key, label]) => {
    const v = value(key);
    return v ? [[label, v] as const] : [];
  });
  const who = value('institution') ?? value('site_url') ?? value('email') ?? 'unknown';
  const what =
    kind === 'site_report'
      ? 'Site report request'
      : value('source') === 'pilot'
        ? 'Pilot request'
        : 'Contact request';
  const prefix = environment === 'prod' ? '' : `[${environment}] `;
  const footer = `Record ${recordId}, kept in the public bucket under intake/${kind}/.`;

  const text = [...rows.map(([label, v]) => `${label}: ${v}`), '', footer].join('\n');
  const html =
    '<table cellpadding="4">' +
    rows
      .map(
        ([label, v]) =>
          `<tr><th align="left" valign="top">${escapeHtml(label)}</th>` +
          `<td style="white-space:pre-wrap">${escapeHtml(v)}</td></tr>`
      )
      .join('') +
    `</table><p>${escapeHtml(footer)}</p>`;

  const email = value('email');
  return {
    subject: oneLine(`${prefix}${what}: ${who}`),
    text,
    html,
    ...(email && /^[^\s@<>]+@[^\s@<>]+$/.test(email) ? { replyTo: email } : {}),
  };
}

/** Send the alert; failures are logged without the visitor's data. */
export async function sendAlert(env: LeadAlertEnv, alert: Alert): Promise<void> {
  if (!env.LEAD_ALERTS || !env.LEAD_ALERT_FROM || !env.LEAD_ALERT_TO) return;
  try {
    await env.LEAD_ALERTS.send({
      from: { name: 'Make PDF Accessible', email: env.LEAD_ALERT_FROM },
      to: env.LEAD_ALERT_TO.split(',').map((address) => address.trim()),
      subject: alert.subject,
      text: alert.text,
      html: alert.html,
      ...(alert.replyTo ? { replyTo: alert.replyTo } : {}),
    });
  } catch (error) {
    console.error('lead alert not sent', error instanceof Error ? error.message : 'unknown');
  }
}
