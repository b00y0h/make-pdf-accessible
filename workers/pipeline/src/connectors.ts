// Connectors and publications (Integrations PRD). A connector is a WordPress site, a Drupal
// site, an LTI deployment or an API client acting through its own connector key; after a job
// finishes it publishes the result in its CMS and records that here. We then check the change
// is live with our own HTTP request, and tell webhook receivers (`publication.verified`).
//
//   POST /v1/connectors                    {kind, external_id, name?, site_id?, config?}
//                                          answers the connector key, once   connectors:manage
//   GET  /v1/connectors                    the tenant's connectors           connectors:manage
//   PATCH /v1/connectors/:id               {name?, site_id?, config?}         connectors:manage
//   POST /v1/connectors/:id/revoke         the key stops working             connectors:manage
//   GET  /v1/connectors/me                 the calling connector             connector key
//   POST /v1/publications                  {job_id, kind, target_url, target_ref?,
//                                           redirect_from_url?}               connector key
//   GET  /v1/publications                  ?connector_id=&job_id=            inventory:read
//   POST /v1/publications/:id/verify       check now                         connector key or
//                                                                            connectors:manage
//
// Verification, a few seconds after a publication is recorded and again after 30 s, 1, 2 and
// 5 minutes until it passes:
// - html_page: the page answers 200 with HTML, and redirect_from_url (when given) answers a
//   permanent redirect (301 or 308) to it.
// - replace_pdf: the file at target_url has the same SHA-256 as the job's tagged PDF.
// - lms_file, lms_module_item: the target answers 200.
import { sealed } from './objectkeys.ts';
import { trimTrailingSlashes } from './strings.ts';
import { HttpError, json } from './api.ts';
import { type Principal, authenticate, requirePermission } from './auth.ts';
import { type Tx, withTenant } from './db.ts';
import type { Env, PublicationVerify } from './env.ts';
import { isUuid } from './keys.ts';
import { PROFILES } from './recipe.ts';
import { getJob } from './store.ts';
import { deliveriesFor, sendAttempts } from './webhooks.ts';

export const CONNECTOR_KINDS = ['wordpress', 'drupal', 'lti', 'api'] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];
export const PUBLICATION_KINDS = [
  'replace_pdf',
  'html_page',
  'lms_file',
  'lms_module_item',
] as const;
export type PublicationKind = (typeof PUBLICATION_KINDS)[number];
export const PUBLISH_POLICIES = [
  'replace_pdf',
  'draft_html',
  'auto_publish',
] as const;

/** What a connector key may do: run jobs, read results and the inventory, publish. */
export const CONNECTOR_SCOPES = [
  'connector',
  'jobs:read',
  'jobs:write',
  'documents:read',
  'evidence:read',
  'inventory:read',
];

/** Seconds before each verification try; the first comes right after the record. */
export const VERIFY_DELAYS = [5, 30, 60, 120, 300] as const;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_PDF_BYTES = 100 * 1024 * 1024;

export const isConnectorPath = (pathname: string): boolean =>
  /^\/v1\/(connectors|publications)(\/|$)/.test(pathname);

const notFound = (what: string) =>
  new HttpError(404, 'NOT_FOUND', `no such ${what}`);

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await request.json();
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'INVALID_BODY', 'send a JSON object');
}

function httpUrl(value: unknown, field: string): string {
  if (typeof value === 'string' && value.length <= 2048) {
    try {
      const url = new URL(value);
      if (
        (url.protocol === 'https:' || url.protocol === 'http:') &&
        !url.username &&
        !url.password
      ) {
        url.hash = '';
        return url.toString();
      }
    } catch {
      // fall through
    }
  }
  throw new HttpError(400, 'INVALID_URL', `${field} must be an http(s) URL`);
}

/** The publish policy a connector applies; unknown keys are refused, not kept. */
export function checkConfig(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'INVALID_CONFIG', 'config is an object');
  const config = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(config)) {
    if (key === 'publish') {
      if (!(PUBLISH_POLICIES as readonly unknown[]).includes(v))
        throw new HttpError(
          400,
          'INVALID_CONFIG',
          `config.publish is ${PUBLISH_POLICIES.join(', ')}`
        );
    } else if (key === 'redirect') {
      if (typeof v !== 'boolean')
        throw new HttpError(
          400,
          'INVALID_CONFIG',
          'config.redirect is true or false'
        );
    } else if (key === 'profile') {
      if (!(PROFILES as readonly unknown[]).includes(v))
        throw new HttpError(
          400,
          'INVALID_CONFIG',
          `config.profile is one of ${PROFILES.join(', ')}`
        );
    } else {
      throw new HttpError(
        400,
        'INVALID_CONFIG',
        `config has no setting ${key}; use publish, redirect or profile`
      );
    }
    out[key] = v;
  }
  return out;
}

export const randomKey = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return `mpa_conn_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
};

export async function sha256Text(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

export const CONNECTOR_COLUMNS = `c.id, c.kind, c.external_id, c.name, c.site_id, c.config, c.status,
  c.created_at, c.last_seen_at, k.prefix AS key_prefix, k.last_used_at AS key_last_used_at`;
const PUBLICATION_COLUMNS = `id, connector_id, document_id, job_id, kind, target_ref,
  target_url, redirect_from_url, published_at, verified_at, verify_attempts, verify_error`;

export async function handleConnectors(
  request: Request,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  const principal = await authenticate(request, env);
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  const method = request.method;

  if (parts[1] === 'connectors') {
    if (parts.length === 3 && parts[2] === 'me' && method === 'GET') {
      const connector = await callingConnector(env, principal, true);
      const tenant = await withTenant(env, principal.tenantId, (tx) =>
        tx.query('SELECT name, plan FROM tenants WHERE id = $1', [
          principal.tenantId,
        ])
      );
      return json({ connector, tenant: tenant[0] ?? null });
    }
    // A site disconnecting itself: its key and connector stop working.
    if (
      parts.length === 4 &&
      parts[2] === 'me' &&
      parts[3] === 'revoke' &&
      method === 'POST'
    ) {
      const connector = await callingConnector(env, principal);
      return revokeConnector(env, principal, connector.id);
    }
    requirePermission(principal, 'connectors:manage');
    if (parts.length === 2) {
      if (method === 'GET') return listConnectors(env, principal);
      if (method === 'POST')
        return createConnector(env, principal, await readBody(request));
    }
    const id = parts[2];
    if (id && isUuid(id)) {
      if (parts.length === 3 && method === 'PATCH')
        return updateConnector(env, principal, id, await readBody(request));
      if (parts.length === 4 && parts[3] === 'revoke' && method === 'POST')
        return revokeConnector(env, principal, id);
    }
  }
  if (parts[1] === 'publications') {
    if (parts.length === 2 && method === 'POST')
      return createPublication(env, principal, await readBody(request), ctx);
    if (parts.length === 2 && method === 'GET') {
      requirePermission(principal, 'inventory:read');
      return listPublications(env, principal, url.searchParams);
    }
    const id = parts[2];
    if (parts.length === 4 && parts[3] === 'verify' && method === 'POST') {
      if (!id || !isUuid(id)) throw notFound('publication');
      if (!principal.permissions.includes('connector'))
        requirePermission(principal, 'connectors:manage');
      const result = await verifyPublication(env, principal.tenantId, id, {
        force: true,
      });
      if (!result) throw notFound('publication');
      return json({ publication: result });
    }
  }
  throw new HttpError(404, 'NOT_FOUND', 'no such route');
}

async function listConnectors(env: Env, principal: Principal) {
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query(
      `SELECT ${CONNECTOR_COLUMNS} FROM connectors c
         LEFT JOIN api_keys k ON k.id = c.api_key_id
        ORDER BY c.created_at, c.id`
    )
  );
  return json({ connectors: rows });
}

async function createConnector(
  env: Env,
  principal: Principal,
  input: Record<string, unknown>
) {
  const kind = input.kind;
  if (!(CONNECTOR_KINDS as readonly unknown[]).includes(kind))
    throw new HttpError(
      400,
      'INVALID_KIND',
      `kind is ${CONNECTOR_KINDS.join(', ')}`
    );
  const externalId =
    kind === 'wordpress' || kind === 'drupal'
      ? trimTrailingSlashes(httpUrl(input.external_id, 'external_id'))
      : typeof input.external_id === 'string' &&
          input.external_id.trim() &&
          input.external_id.length <= 500
        ? input.external_id.trim()
        : (() => {
            throw new HttpError(
              400,
              'INVALID_EXTERNAL_ID',
              'external_id names the site, issuer or client'
            );
          })();
  const siteId = input.site_id ?? null;
  if (siteId !== null && (typeof siteId !== 'string' || !isUuid(siteId)))
    throw new HttpError(400, 'INVALID_SITE', 'site_id is a site id');
  const name =
    typeof input.name === 'string' ? input.name.slice(0, 200) : externalId;
  const config = checkConfig(input.config);
  const key = randomKey();
  const keyHash = await sha256Text(key);

  const row = await withTenant(env, principal.tenantId, async (tx) => {
    if (siteId) {
      const site = await tx.query('SELECT 1 FROM sites WHERE id = $1', [
        siteId,
      ]);
      if (!site[0]) throw new HttpError(400, 'INVALID_SITE', 'no such site');
    }
    const existing = await tx.query(
      'SELECT 1 FROM connectors WHERE kind = $1 AND external_id = $2',
      [kind, externalId]
    );
    if (existing[0])
      throw new HttpError(
        409,
        'CONNECTOR_EXISTS',
        'this site is already connected; revoke it or use its key'
      );
    const keys = await tx.query<{ id: string }>(
      `INSERT INTO api_keys (tenant_id, name, key_hash, prefix, scopes, kind, created_by)
       VALUES ($1, $2, $3, $4, $5, 'connector', $6) RETURNING id`,
      [
        principal.tenantId,
        `Connector: ${name}`.slice(0, 200),
        keyHash,
        key.slice(0, 16),
        CONNECTOR_SCOPES,
        principal.userId,
      ]
    );
    const made = await tx.query<{ id: string }>(
      `INSERT INTO connectors (tenant_id, site_id, kind, external_id, name, api_key_id,
                               config, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        principal.tenantId,
        siteId,
        kind,
        externalId,
        name,
        keys[0]!.id,
        JSON.stringify(config),
        principal.userId,
      ]
    );
    return (
      await tx.query(
        `SELECT ${CONNECTOR_COLUMNS} FROM connectors c
           LEFT JOIN api_keys k ON k.id = c.api_key_id WHERE c.id = $1`,
        [made[0]!.id]
      )
    )[0];
  });
  return json({ connector: row, api_key: key }, 201);
}

async function updateConnector(
  env: Env,
  principal: Principal,
  id: string,
  input: Record<string, unknown>
) {
  const sets: string[] = [];
  const values: unknown[] = [id];
  const set = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  if ('name' in input)
    set(
      'name',
      typeof input.name === 'string' ? input.name.slice(0, 200) : null
    );
  if ('config' in input)
    set('config', JSON.stringify(checkConfig(input.config)));
  if ('site_id' in input) {
    const siteId = input.site_id;
    if (siteId !== null && (typeof siteId !== 'string' || !isUuid(siteId)))
      throw new HttpError(400, 'INVALID_SITE', 'site_id is a site id');
    set('site_id', siteId);
  }
  if (!sets.length)
    throw new HttpError(400, 'NOTHING_TO_CHANGE', 'send a field to change');
  const rows = await withTenant(env, principal.tenantId, async (tx) => {
    const updated = await tx.query(
      `UPDATE connectors SET ${sets.join(', ')} WHERE id = $1 RETURNING id`,
      values
    );
    if (!updated[0]) return [];
    return tx.query(
      `SELECT ${CONNECTOR_COLUMNS} FROM connectors c
         LEFT JOIN api_keys k ON k.id = c.api_key_id WHERE c.id = $1`,
      [id]
    );
  });
  if (!rows[0]) throw notFound('connector');
  return json({ connector: rows[0] });
}

async function revokeConnector(env: Env, principal: Principal, id: string) {
  const rows = await withTenant(env, principal.tenantId, async (tx) => {
    const done = await tx.query<{ api_key_id: string | null }>(
      `UPDATE connectors SET status = 'revoked' WHERE id = $1 RETURNING api_key_id`,
      [id]
    );
    if (done[0]?.api_key_id)
      await tx.query(
        'UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1',
        [done[0].api_key_id]
      );
    return done;
  });
  if (!rows[0]) throw notFound('connector');
  return new Response(null, { status: 204 });
}

interface ConnectorRow extends Record<string, unknown> {
  id: string;
  kind: ConnectorKind;
  status: string;
}

/** The connector whose key is calling; 403 for any other caller. */
async function callingConnector(
  env: Env,
  principal: Principal,
  touch = false
): Promise<ConnectorRow> {
  if (!principal.apiKeyId || !principal.permissions.includes('connector'))
    throw new HttpError(403, 'FORBIDDEN', 'this route needs a connector key');
  const rows = await withTenant(env, principal.tenantId, async (tx) => {
    if (touch)
      await tx.query(
        'UPDATE connectors SET last_seen_at = now() WHERE api_key_id = $1',
        [principal.apiKeyId]
      );
    return tx.query<ConnectorRow>(
      `SELECT ${CONNECTOR_COLUMNS} FROM connectors c
         LEFT JOIN api_keys k ON k.id = c.api_key_id
        WHERE c.api_key_id = $1 AND c.status = 'active'`,
      [principal.apiKeyId]
    );
  });
  if (!rows[0])
    throw new HttpError(403, 'FORBIDDEN', 'this key has no active connector');
  return rows[0];
}

async function createPublication(
  env: Env,
  principal: Principal,
  input: Record<string, unknown>,
  ctx?: ExecutionContext
) {
  const connector = await callingConnector(env, principal, true);
  const kind = input.kind;
  if (!(PUBLICATION_KINDS as readonly unknown[]).includes(kind))
    throw new HttpError(
      400,
      'INVALID_KIND',
      `kind is ${PUBLICATION_KINDS.join(', ')}`
    );
  const jobId = input.job_id;
  if (typeof jobId !== 'string' || !isUuid(jobId))
    throw new HttpError(400, 'INVALID_JOB', 'job_id is a job id');
  const target = httpUrl(input.target_url, 'target_url');
  const from =
    input.redirect_from_url === undefined || input.redirect_from_url === null
      ? null
      : httpUrl(input.redirect_from_url, 'redirect_from_url');
  if (from && kind !== 'html_page')
    throw new HttpError(
      400,
      'INVALID_REDIRECT',
      'only an html_page publication has a redirect'
    );
  const ref =
    typeof input.target_ref === 'string'
      ? input.target_ref.slice(0, 200)
      : null;

  const row = await withTenant(env, principal.tenantId, async (tx) => {
    const job = await getJob(tx, jobId);
    if (!job) throw notFound('job');
    if (!['completed', 'partial'].includes(job.status) || !job.output_key)
      throw new HttpError(409, 'JOB_NOT_FINISHED', 'the job has no output yet');
    const rows = await tx.query(
      `INSERT INTO publications (tenant_id, connector_id, document_id, job_id, kind,
                                 target_ref, target_url, redirect_from_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${PUBLICATION_COLUMNS}`,
      [
        principal.tenantId,
        connector.id,
        job.document_id,
        jobId,
        kind,
        ref,
        target,
        from,
      ]
    );
    return rows[0]!;
  });
  const message: PublicationVerify = {
    kind: 'publication.verify',
    tenant_id: principal.tenantId,
    publication_id: row.id as string,
  };
  const send = env.JOB_EVENTS.send(message, {
    delaySeconds: VERIFY_DELAYS[0],
  });
  if (ctx) ctx.waitUntil(send);
  else await send;
  return json({ publication: row }, 201);
}

async function listPublications(
  env: Env,
  principal: Principal,
  params: URLSearchParams
) {
  const where: string[] = [];
  const values: unknown[] = [];
  for (const column of ['connector_id', 'job_id', 'document_id']) {
    const value = params.get(column);
    if (!value) continue;
    if (!isUuid(value)) throw notFound(column.replace('_id', ''));
    values.push(value);
    where.push(`${column} = $${values.length}`);
  }
  const limit = Math.min(
    Math.max(Number(params.get('limit') ?? 50) || 50, 1),
    200
  );
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query(
      `SELECT ${PUBLICATION_COLUMNS} FROM publications
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY published_at DESC, id DESC LIMIT ${limit}`,
      values
    )
  );
  return json({ publications: rows });
}

// --- verification --------------------------------------------------------------------------

/** Same address once the fragment and a trailing slash are set aside. */
export function sameUrl(a: string, b: string): boolean {
  const norm = (value: string) => {
    const url = new URL(value);
    url.hash = '';
    return trimTrailingSlashes(url.toString());
  };
  try {
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

/** Checks the redirect answer itself: permanent, and pointing at the page. */
export function redirectProblem(
  status: number,
  location: string | null,
  from: string,
  target: string
): string | null {
  if (status !== 301 && status !== 308)
    return `${from} answered ${status}, not a permanent redirect (301 or 308)`;
  if (!location) return `${from} redirects without a Location`;
  const resolved = new URL(location, from).toString();
  return sameUrl(resolved, target)
    ? null
    : `${from} redirects to ${resolved}, not ${target}`;
}

const fetchOptions = (redirect: 'follow' | 'manual'): RequestInit => ({
  redirect,
  signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  headers: { 'user-agent': 'MakePDFAccessible-Verify/1.0' },
});

async function digestStream(
  stream: ReadableStream<Uint8Array>
): Promise<string> {
  const digest = new crypto.DigestStream('SHA-256');
  await stream.pipeTo(digest);
  return Array.from(new Uint8Array(await digest.digest), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

interface PublicationRow extends Record<string, unknown> {
  id: string;
  kind: PublicationKind;
  target_url: string;
  redirect_from_url: string | null;
  verified_at: string | null;
  verify_attempts: number;
  output_key: string | null;
}

/** Null when the publication is live as recorded; otherwise what is wrong. */
async function check(env: Env, row: PublicationRow): Promise<string | null> {
  if (row.kind === 'html_page') {
    const page = await fetch(row.target_url, fetchOptions('follow'));
    const type = page.headers.get('content-type') ?? '';
    await page.body?.cancel();
    if (page.status !== 200) return `${row.target_url} answered ${page.status}`;
    if (!type.includes('html'))
      return `${row.target_url} is ${type || 'untyped'}, not an HTML page`;
    if (row.redirect_from_url) {
      const old = await fetch(row.redirect_from_url, fetchOptions('manual'));
      await old.body?.cancel();
      return redirectProblem(
        old.status,
        old.headers.get('location'),
        row.redirect_from_url,
        row.target_url
      );
    }
    return null;
  }
  if (row.kind === 'replace_pdf') {
    if (!row.output_key) return 'the job has no output';
    const prefix = row.output_key.replace(/output\.(pdf|html)$/, '');
    const ours = await sealed(env, env.ARTIFACTS).get(`${prefix}output.pdf`);
    if (!ours) return 'the tagged PDF is missing from storage';
    const expected = await digestStream(ours.body);
    const theirs = await fetch(row.target_url, fetchOptions('follow'));
    if (theirs.status !== 200 || !theirs.body) {
      await theirs.body?.cancel();
      return `${row.target_url} answered ${theirs.status}`;
    }
    if (Number(theirs.headers.get('content-length') ?? 0) > MAX_PDF_BYTES) {
      await theirs.body.cancel();
      return `${row.target_url} is larger than any PDF we make`;
    }
    const got = await digestStream(theirs.body);
    return got === expected
      ? null
      : `${row.target_url} is not the tagged PDF (sha256 ${got.slice(0, 12)})`;
  }
  const target = await fetch(row.target_url, fetchOptions('follow'));
  await target.body?.cancel();
  return target.status === 200
    ? null
    : `${row.target_url} answered ${target.status}`;
}

/**
 * Check one publication now. A pass sets verified_at and sends `publication.verified` to
 * webhook receivers; a miss schedules the next try unless `force` (a manual check) or the
 * tries are used up.
 */
export async function verifyPublication(
  env: Env,
  tenantId: string,
  id: string,
  options: { force?: boolean } = {}
): Promise<Record<string, unknown> | null> {
  const row = (
    await withTenant(env, tenantId, (tx) =>
      tx.query<PublicationRow>(
        `SELECT p.${PUBLICATION_COLUMNS.replace(/,\s*/g, ', p.')}, j.output_key
           FROM publications p LEFT JOIN jobs j ON j.id = p.job_id
          WHERE p.id = $1`,
        [id]
      )
    )
  )[0];
  if (!row) return null;
  if (row.verified_at && !options.force) return row;

  let problem: string | null;
  try {
    problem = await check(env, row);
  } catch (error) {
    problem =
      error instanceof Error
        ? `${error.name}: ${error.message}`.slice(0, 300)
        : 'the check failed';
  }
  const attempts = row.verify_attempts + 1;
  const result = await withTenant(env, tenantId, async (tx: Tx) => {
    const updated = await tx.query(
      `UPDATE publications
          SET verify_attempts = $2, verify_error = $3,
              verified_at = CASE WHEN $3::text IS NULL THEN coalesce(verified_at, now())
                                 ELSE NULL END
        WHERE id = $1 RETURNING ${PUBLICATION_COLUMNS}`,
      [id, attempts, problem]
    );
    const publication = updated[0]!;
    const sends =
      problem === null && !row.verified_at
        ? await deliveriesFor(tx, {
            id: crypto.randomUUID(),
            type: 'publication.verified',
            created_at: new Date().toISOString(),
            tenant_id: tenantId,
            data: { publication },
          })
        : [];
    return { publication, sends };
  });
  await sendAttempts(env, result.sends);
  const next = VERIFY_DELAYS[attempts];
  if (problem !== null && !options.force && next !== undefined) {
    await env.JOB_EVENTS.send(
      { kind: 'publication.verify', tenant_id: tenantId, publication_id: id },
      { delaySeconds: next }
    );
  }
  return result.publication;
}
