// Leads to the CRM (Attio). After the API accepts a lead or a site report request (202), the edge
// Worker upserts the visitor into Attio: a Company matched by website domain, a Person matched by
// email and linked to it, and a note on the Person with what they sent. The request is already
// stored in the public bucket, so a CRM failure is logged and dropped, never shown to the visitor.
//
// API: https://docs.attio.com/rest-api (assert = upsert on a unique attribute).

export interface CrmEnv {
  /** Attio workspace access token (a secret); absent where the CRM is off. */
  ATTIO_API_KEY?: string;
}

export const ATTIO_API = 'https://api.attio.com/v2';

/** Mail providers whose domain says nothing about the visitor's institution. */
const FREEMAIL = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
]);

const str = (body: Record<string, unknown>, key: string) => {
  const v = body[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

const hostOf = (url: string | undefined) => {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return undefined;
  }
};

/** The institution's domain: its website, else the email's domain unless it is a mail provider. */
export function companyDomain(body: Record<string, unknown>): string | undefined {
  const site = hostOf(str(body, 'website')) ?? hostOf(str(body, 'site_url'));
  if (site) return site;
  const email = str(body, 'email');
  const domain = email?.split('@')[1]?.toLowerCase();
  return domain && !FREEMAIL.has(domain) ? domain : undefined;
}

export function splitName(full: string): { first_name: string; last_name: string; full_name: string } {
  const parts = full.trim().split(/\s+/);
  const last = parts.length > 1 ? parts.pop()! : '';
  return { first_name: parts.join(' '), last_name: last, full_name: full.trim() };
}

export interface CrmLead {
  kind: string;
  recordId: string;
  body: Record<string, unknown>;
}

const NOTE_FIELDS: Array<[string, string]> = [
  ['source', 'Form'],
  ['role', 'Role'],
  ['website', 'Website'],
  ['site_url', 'Site'],
  ['institution_type', 'Institution type'],
  ['message', 'Message'],
];

export function noteFor(lead: CrmLead): { title: string; content: string } {
  const title =
    lead.kind === 'site_report'
      ? 'Site report request'
      : str(lead.body, 'source') === 'pilot'
        ? 'Pilot request'
        : 'Contact request';
  const lines = NOTE_FIELDS.flatMap(([key, label]) => {
    const v = str(lead.body, key);
    return v ? [`${label}: ${v}`] : [];
  });
  lines.push('', `Website form, record ${lead.recordId}.`);
  return { title: `${title} (website)`, content: lines.join('\n') };
}

type Fetch = typeof fetch;

class AttioError extends Error {}

async function attio(
  fetcher: Fetch,
  token: string,
  method: string,
  path: string,
  data: unknown
): Promise<Record<string, unknown>> {
  const response = await fetcher(`${ATTIO_API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ data }),
  });
  if (!response.ok) {
    // Attio's error bodies describe the request, not the visitor; keep only the status and code.
    let code = '';
    try {
      code = String(((await response.json()) as Record<string, unknown>).code ?? '');
    } catch {
      // not JSON
    }
    throw new AttioError(`${method} ${path.split('?')[0]} ${response.status} ${code}`.trim());
  }
  return (await response.json()) as Record<string, unknown>;
}

const recordIdOf = (result: Record<string, unknown>) =>
  ((result.data as Record<string, unknown>)?.id as Record<string, unknown>)?.record_id as
    | string
    | undefined;

/** Upsert the company and person, and note the request on the person. */
export async function sendToCrm(env: CrmEnv, lead: CrmLead, fetcher: Fetch = fetch): Promise<void> {
  const token = env.ATTIO_API_KEY;
  const email = str(lead.body, 'email');
  if (!token || !email) return;
  try {
    const domain = companyDomain(lead.body);
    let companyId: string | undefined;
    if (domain) {
      const companyValues: Record<string, unknown> = { domains: [domain] };
      const institution = str(lead.body, 'institution');
      if (institution) companyValues.name = institution;
      companyId = recordIdOf(
        await attio(fetcher, token, 'PUT', '/objects/companies/records?matching_attribute=domains', {
          values: companyValues,
        })
      );
    }

    const personValues: Record<string, unknown> = { email_addresses: [email] };
    const name = str(lead.body, 'name');
    if (name) personValues.name = [splitName(name)];
    const role = str(lead.body, 'role');
    if (role) personValues.job_title = role;
    if (companyId) {
      personValues.company = [{ target_object: 'companies', target_record_id: companyId }];
    }
    const personId = recordIdOf(
      await attio(
        fetcher,
        token,
        'PUT',
        '/objects/people/records?matching_attribute=email_addresses',
        { values: personValues }
      )
    );
    if (!personId) throw new AttioError('person upsert returned no record id');

    const note = noteFor(lead);
    await attio(fetcher, token, 'POST', '/notes', {
      parent_object: 'people',
      parent_record_id: personId,
      title: note.title,
      format: 'plaintext',
      content: note.content,
    });
  } catch (error) {
    console.error('crm: lead not sent', error instanceof Error ? error.message : 'unknown');
  }
}
