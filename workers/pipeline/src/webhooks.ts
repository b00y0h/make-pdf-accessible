// Signed webhooks (Integrations PRD, locked decision 6). A tenant registers endpoints; each job
// event they subscribe to becomes a `webhook_deliveries` row and a message on the job-events
// Queue, and the consumer POSTs it, retrying with backoff for about 24 hours.
//
//   GET    /v1/webhooks/endpoints                 the tenant's endpoints      webhooks:manage
//   POST   /v1/webhooks/endpoints                 {url, events?, description?}
//                                                 answers the signing secret, once
//   PATCH  /v1/webhooks/endpoints/:id             {url?, events?, description?, active?}
//   DELETE /v1/webhooks/endpoints/:id
//   POST   /v1/webhooks/endpoints/:id/rotate      a new secret; the old one stops at once
//   POST   /v1/webhooks/endpoints/:id/test        sends a webhook.test event now
//   GET    /v1/webhooks/deliveries                ?endpoint_id=&status=&limit=
//   POST   /v1/webhooks/deliveries/:id/replay     send it again now
//
// Every request carries `X-MPA-Signature: t=<unix seconds>, v1=<hex HMAC-SHA256 of
// "<t>.<raw body>">` keyed with the endpoint's secret. Receivers reject a t more than five
// minutes old. Secrets are stored encrypted with WEBHOOK_KEK (AES-GCM, the endpoint id as
// associated data), so reading the database alone is not enough to sign.
import { trimTrailingSlashes } from './strings.ts';
import { HttpError, json, presentJob } from './api.ts';
import { type Principal, authenticate, requirePermission } from './auth.ts';
import { type Tx, withTenant } from './db.ts';
import {
  type Env,
  type JobEvent,
  type WebhookAttempt,
  isLocal,
} from './env.ts';
import { isUuid } from './keys.ts';
import { getJob } from './store.ts';

export const WEBHOOK_EVENTS = [
  'job.waiting',
  'job.completed',
  'job.failed',
  'job.partial',
  'publication.verified',
  'inventory.drift',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
const DEFAULT_EVENTS: WebhookEvent[] = [
  'job.waiting',
  'job.completed',
  'job.failed',
];

/**
 * Seconds to wait before each retry. With the first try that is nine attempts over about 22.6
 * hours; a Queue message can be delayed at most 12 hours, which the last step uses.
 */
export const BACKOFF_SECONDS = [
  10, 60, 300, 1_800, 3_600, 10_800, 21_600, 43_200,
] as const;
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;
/** A receiver gets this long to answer. */
export const TIMEOUT_MS = 10_000;
export const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_ENDPOINTS = 20;

export const isWebhookPath = (pathname: string): boolean =>
  pathname === '/v1/webhooks' || pathname.startsWith('/v1/webhooks/');

// --- signing -------------------------------------------------------------------------------

const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer | Uint8Array): string =>
  Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');

const fromHex = (value: string): Uint8Array => {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) throw new Error('not hex');
  return Uint8Array.from(value.match(/../g)!, (b) => parseInt(b, 16));
};

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** A new signing secret: `whsec_` and 32 random bytes. */
export function newSecret(): string {
  return `whsec_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

/** The `X-MPA-Signature` value for `body` sent at unix time `t`. */
export async function signatureHeader(
  secret: string,
  body: string,
  t: number
): Promise<string> {
  return `t=${t}, v1=${await hmacHex(secret, `${t}.${body}`)}`;
}

/** What every receiver we ship does: parse, check the age, compare in constant time. */
export async function verifySignature(
  secret: string,
  body: string,
  header: string,
  now = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const parts = new Map(
    header.split(',').map((p) => {
      const [k, ...v] = p.trim().split('=');
      return [k ?? '', v.join('=')] as const;
    })
  );
  const t = Number(parts.get('t'));
  const given = parts.get('v1') ?? '';
  if (!Number.isInteger(t) || Math.abs(now - t) > SIGNATURE_TOLERANCE_SECONDS)
    return false;
  const expected = await hmacHex(secret, `${t}.${body}`);
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++)
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// --- secrets at rest -----------------------------------------------------------------------

async function kek(env: Env): Promise<CryptoKey> {
  const raw = env.WEBHOOK_KEK?.trim();
  if (!raw)
    throw new HttpError(
      503,
      'WEBHOOKS_NOT_CONFIGURED',
      'webhooks need WEBHOOK_KEK on this stage'
    );
  const bytes = fromHex(raw);
  if (bytes.byteLength !== 32) throw new Error('WEBHOOK_KEK must be 32 bytes');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}

/** IV (12 bytes) followed by the AES-GCM ciphertext; the endpoint id binds it to its row. */
export async function encryptSecret(
  env: Env,
  endpointId: string,
  secret: string
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(endpointId) },
    await kek(env),
    encoder.encode(secret)
  );
  const out = new Uint8Array(12 + sealed.byteLength);
  out.set(iv);
  out.set(new Uint8Array(sealed), 12);
  return out;
}

export async function decryptSecret(
  env: Env,
  endpointId: string,
  sealed: Uint8Array
): Promise<string> {
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: sealed.slice(0, 12),
      additionalData: encoder.encode(endpointId),
    },
    await kek(env),
    sealed.slice(12)
  );
  return new TextDecoder().decode(plain);
}

/** node-postgres returns bytea as a Buffer; a Uint8Array view works for both. */
const asBytes = (value: unknown): Uint8Array =>
  value instanceof Uint8Array
    ? value
    : typeof value === 'string' && value.startsWith('\\x')
      ? fromHex(value.slice(2))
      : new Uint8Array(0);

// --- endpoint URLs -------------------------------------------------------------------------

const PRIVATE_HOST =
  /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[.*\])$/i;

/** https and a public host; plain http to any host only on a local stack. */
export function checkEndpointUrl(value: unknown, local: boolean): string {
  if (typeof value !== 'string' || value.length > 2048)
    throw new HttpError(400, 'INVALID_URL', 'url must be an https URL');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'INVALID_URL', 'url must be an https URL');
  }
  if (url.username || url.password)
    throw new HttpError(400, 'INVALID_URL', 'url must not carry credentials');
  if (local) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw new HttpError(400, 'INVALID_URL', 'url must be http(s)');
  } else if (url.protocol !== 'https:' || PRIVATE_HOST.test(url.hostname)) {
    throw new HttpError(
      400,
      'INVALID_URL',
      'url must be https on a public host'
    );
  }
  url.hash = '';
  return url.toString();
}

function checkEvents(value: unknown): WebhookEvent[] {
  if (value === undefined) return DEFAULT_EVENTS;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((e) => (WEBHOOK_EVENTS as readonly unknown[]).includes(e))
  )
    throw new HttpError(
      400,
      'INVALID_EVENTS',
      `events is a list of ${WEBHOOK_EVENTS.join(', ')}`
    );
  return [...new Set(value as WebhookEvent[])];
}

// --- routes --------------------------------------------------------------------------------

const ENDPOINT_COLUMNS = `id, url, description, events, secret_hint, active, created_at,
  updated_at`;
const DELIVERY_COLUMNS = `id, endpoint_id, event_id, event, status, attempts, last_status,
  last_error, last_attempt_at, next_attempt_at, delivered_at, created_at`;

const notFound = (what: string) =>
  new HttpError(404, 'NOT_FOUND', `no such ${what}`);

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await request.json();
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'INVALID_BODY', 'send a JSON object');
}

export async function handleWebhooks(
  request: Request,
  env: Env
): Promise<Response> {
  const principal = await authenticate(request, env);
  requirePermission(principal, 'webhooks:manage');
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean); // v1 webhooks ...
  const method = request.method;

  if (parts[2] === 'endpoints') {
    const id = parts[3];
    if (id === undefined) {
      if (method === 'GET') return listEndpoints(env, principal);
      if (method === 'POST')
        return createEndpoint(env, principal, await body(request));
    } else {
      if (!isUuid(id)) throw notFound('endpoint');
      if (parts.length === 4) {
        if (method === 'PATCH')
          return updateEndpoint(env, principal, id, await body(request));
        if (method === 'DELETE') return deleteEndpoint(env, principal, id);
      }
      if (parts.length === 5 && method === 'POST') {
        if (parts[4] === 'rotate') return rotateSecret(env, principal, id);
        if (parts[4] === 'test') return sendTest(env, principal, id);
      }
    }
  }
  if (parts[2] === 'deliveries') {
    if (parts.length === 3 && method === 'GET')
      return listDeliveries(env, principal, url.searchParams);
    const id = parts[3];
    if (parts.length === 5 && parts[4] === 'replay' && method === 'POST') {
      if (!id || !isUuid(id)) throw notFound('delivery');
      return replay(env, principal, id);
    }
  }
  throw new HttpError(404, 'NOT_FOUND', 'no such route');
}

async function listEndpoints(env: Env, principal: Principal) {
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query(
      `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints ORDER BY created_at, id`
    )
  );
  return json({ endpoints: rows });
}

async function createEndpoint(
  env: Env,
  principal: Principal,
  input: Record<string, unknown>
) {
  const target = checkEndpointUrl(input.url, isLocal(env));
  const events = checkEvents(input.events);
  const description =
    typeof input.description === 'string'
      ? input.description.slice(0, 200)
      : null;
  const id = crypto.randomUUID();
  const secret = newSecret();
  const sealed = await encryptSecret(env, id, secret);
  const row = await withTenant(env, principal.tenantId, async (tx) => {
    const count = await tx.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM webhook_endpoints'
    );
    if ((count[0]?.n ?? 0) >= MAX_ENDPOINTS)
      throw new HttpError(
        409,
        'TOO_MANY_ENDPOINTS',
        `a tenant can have ${MAX_ENDPOINTS} endpoints`
      );
    const rows = await tx.query(
      `INSERT INTO webhook_endpoints (id, tenant_id, url, description, events,
                                      secret_encrypted, secret_hint, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${ENDPOINT_COLUMNS}`,
      [
        id,
        principal.tenantId,
        target,
        description,
        events,
        sealed,
        secret.slice(0, 10),
        principal.userId,
      ]
    );
    return rows[0];
  });
  return json({ endpoint: row, secret }, 201);
}

async function updateEndpoint(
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
  if ('url' in input) set('url', checkEndpointUrl(input.url, isLocal(env)));
  if ('events' in input) set('events', checkEvents(input.events));
  if ('description' in input)
    set(
      'description',
      typeof input.description === 'string'
        ? input.description.slice(0, 200)
        : null
    );
  if ('active' in input) {
    if (typeof input.active !== 'boolean')
      throw new HttpError(400, 'INVALID_ACTIVE', 'active is true or false');
    set('active', input.active);
  }
  if (!sets.length)
    throw new HttpError(400, 'NOTHING_TO_CHANGE', 'send a field to change');
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query(
      `UPDATE webhook_endpoints SET ${sets.join(', ')} WHERE id = $1
       RETURNING ${ENDPOINT_COLUMNS}`,
      values
    )
  );
  if (!rows[0]) throw notFound('endpoint');
  return json({ endpoint: rows[0] });
}

async function deleteEndpoint(env: Env, principal: Principal, id: string) {
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query('DELETE FROM webhook_endpoints WHERE id = $1 RETURNING id', [id])
  );
  if (!rows[0]) throw notFound('endpoint');
  return new Response(null, { status: 204 });
}

async function rotateSecret(env: Env, principal: Principal, id: string) {
  const secret = newSecret();
  const sealed = await encryptSecret(env, id, secret);
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query(
      `UPDATE webhook_endpoints SET secret_encrypted = $2, secret_hint = $3
        WHERE id = $1 RETURNING ${ENDPOINT_COLUMNS}`,
      [id, sealed, secret.slice(0, 10)]
    )
  );
  if (!rows[0]) throw notFound('endpoint');
  return json({ endpoint: rows[0], secret });
}

async function sendTest(env: Env, principal: Principal, id: string) {
  const eventId = crypto.randomUUID();
  const payload = {
    id: eventId,
    type: 'webhook.test',
    created_at: new Date().toISOString(),
    tenant_id: principal.tenantId,
    data: { message: 'A test event from Make PDF Accessible.' },
  };
  const deliveryId = await withTenant(env, principal.tenantId, async (tx) => {
    const found = await tx.query(
      'SELECT 1 FROM webhook_endpoints WHERE id = $1',
      [id]
    );
    if (!found[0]) throw notFound('endpoint');
    return insertDelivery(tx, principal.tenantId, id, payload);
  });
  const delivery = await attemptDelivery(env, principal.tenantId, deliveryId!);
  return json({ delivery }, 202);
}

async function listDeliveries(
  env: Env,
  principal: Principal,
  params: URLSearchParams
) {
  const where: string[] = [];
  const values: unknown[] = [];
  const endpoint = params.get('endpoint_id');
  if (endpoint) {
    if (!isUuid(endpoint)) throw notFound('endpoint');
    values.push(endpoint);
    where.push(`endpoint_id = $${values.length}`);
  }
  const status = params.get('status');
  if (status) {
    if (!['pending', 'delivered', 'failed'].includes(status))
      throw new HttpError(
        400,
        'INVALID_STATUS',
        'status is pending, delivered or failed'
      );
    values.push(status);
    where.push(`status = $${values.length}`);
  }
  const limit = Math.min(
    Math.max(Number(params.get('limit') ?? 50) || 50, 1),
    200
  );
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query(
      `SELECT ${DELIVERY_COLUMNS} FROM webhook_deliveries
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
      values
    )
  );
  return json({ deliveries: rows });
}

async function replay(env: Env, principal: Principal, id: string) {
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query(
      `UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = now()
        WHERE id = $1 RETURNING id`,
      [id]
    )
  );
  if (!rows[0]) throw notFound('delivery');
  const delivery = await attemptDelivery(env, principal.tenantId, id, {
    replay: true,
  });
  return json({ delivery }, 202);
}

// --- fan-out and delivery ------------------------------------------------------------------

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

async function insertDelivery(
  tx: Tx,
  tenantId: string,
  endpointId: string,
  payload: { id: string; type: string }
): Promise<string | null> {
  const text = JSON.stringify(payload);
  const rows = await tx.query<{ id: string }>(
    `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event, payload,
                                     payload_sha256, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (endpoint_id, event_id) DO NOTHING RETURNING id`,
    [
      tenantId,
      endpointId,
      payload.id,
      payload.type,
      text,
      await sha256Hex(text),
    ]
  );
  return rows[0]?.id ?? null;
}

const isWebhookEvent = (type: string): type is WebhookEvent =>
  (WEBHOOK_EVENTS as readonly string[]).includes(type);

/** The base URL that links in a payload point at. */
export const publicBase = (env: Env): string =>
  trimTrailingSlashes(env.PUBLIC_URL || 'http://localhost:8787');

/** One event as receivers get it. */
export interface WebhookPayload {
  id: string;
  type: WebhookEvent;
  created_at: string;
  tenant_id: string;
  data: Record<string, unknown>;
}

/**
 * A delivery row for each active endpoint that subscribes to `payload.type` (an event already
 * delivered adds none), and the Queue messages that send them. The caller sends those after
 * its transaction commits.
 */
export async function deliveriesFor(
  tx: Tx,
  payload: WebhookPayload
): Promise<WebhookAttempt[]> {
  const endpoints = await tx.query<{ id: string }>(
    'SELECT id FROM webhook_endpoints WHERE active AND $1 = ANY (events)',
    [payload.type]
  );
  const attempts: WebhookAttempt[] = [];
  for (const target of endpoints) {
    const id = await insertDelivery(tx, payload.tenant_id, target.id, payload);
    if (id)
      attempts.push({
        kind: 'webhook.attempt',
        tenant_id: payload.tenant_id,
        delivery_id: id,
      });
  }
  return attempts;
}

export async function sendAttempts(
  env: Env,
  attempts: readonly WebhookAttempt[]
): Promise<void> {
  if (attempts.length)
    await env.JOB_EVENTS.sendBatch(attempts.map((body) => ({ body })));
}

/** For job events some endpoint subscribes to. Runs in the job-events consumer. */
export async function fanOut(
  env: Env,
  tx: Tx,
  tenantId: string,
  events: readonly JobEvent[]
): Promise<WebhookAttempt[]> {
  const wanted = events.filter((e) => e.id && isWebhookEvent(e.type));
  if (!wanted.length) return [];
  const any = await tx.query(
    'SELECT 1 FROM webhook_endpoints WHERE active LIMIT 1'
  );
  if (!any.length) return [];
  const attempts: WebhookAttempt[] = [];
  for (const event of wanted) {
    const job = await getJob(tx, event.job_id);
    if (!job) continue;
    attempts.push(
      ...(await deliveriesFor(tx, {
        id: event.id,
        type: event.type as WebhookEvent,
        created_at: event.at,
        tenant_id: tenantId,
        data: { job: presentJob(job, publicBase(env)) },
      }))
    );
  }
  return attempts;
}

interface DeliveryRow extends Record<string, unknown> {
  id: string;
  endpoint_id: string;
  event: string;
  payload: unknown;
  status: string;
  attempts: number;
  rescheduled: boolean;
  url: string;
  active: boolean;
  secret_encrypted: unknown;
}

export interface AttemptOutcome {
  id: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: string | null;
}

/** The seconds to wait after the n-th failed attempt (1-based), or null to give up. */
export const retryDelay = (attempts: number): number | null =>
  attempts < MAX_ATTEMPTS ? BACKOFF_SECONDS[attempts - 1]! : null;

/**
 * Send one delivery now. The HTTP call runs outside any transaction. A failure schedules the
 * next try on the Queue; a replay gets one try and keeps its backoff from then on.
 */
export async function attemptDelivery(
  env: Env,
  tenantId: string,
  deliveryId: string,
  options: { replay?: boolean; queued?: boolean } = {}
): Promise<AttemptOutcome | null> {
  const row = (
    await withTenant(env, tenantId, (tx) =>
      tx.query<DeliveryRow>(
        `SELECT d.id, d.endpoint_id, d.event, d.payload, d.status, d.attempts,
                d.next_attempt_at > now() + interval '5 seconds' AS rescheduled,
                e.url, e.active, e.secret_encrypted
           FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
          WHERE d.id = $1`,
        [deliveryId]
      )
    )
  )[0];
  if (!row || row.status !== 'pending' || !row.active) return null;
  // A replay moved the next try: the message for the old one has nothing left to do.
  if (options.queued && row.rescheduled) return null;

  const body =
    typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload);
  let status: number | null = null;
  let error: string | null = null;
  try {
    const secret = await decryptSecret(
      env,
      row.endpoint_id,
      asBytes(row.secret_encrypted)
    );
    const response = await fetch(row.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        'user-agent': 'MakePDFAccessible-Webhooks/1.0',
        'x-mpa-event': row.event,
        'x-mpa-delivery': row.id,
        'x-mpa-signature': await signatureHeader(
          secret,
          body,
          Math.floor(Date.now() / 1000)
        ),
      },
      body,
    });
    status = response.status;
    await response.body?.cancel();
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch (e) {
    error =
      e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 300) : 'error';
  }

  const attempts = row.attempts + 1;
  const delivered = error === null;
  const delay = delivered ? null : retryDelay(options.replay ? 1 : attempts);
  const next = delay === null ? null : new Date(Date.now() + delay * 1000);
  const outcome: AttemptOutcome = {
    id: row.id,
    status: delivered ? 'delivered' : next ? 'pending' : 'failed',
    attempts,
    last_status: status,
    last_error: error,
    next_attempt_at: next?.toISOString() ?? null,
  };
  await withTenant(env, tenantId, (tx) =>
    tx.query(
      `UPDATE webhook_deliveries
          SET status = $2, attempts = $3, last_status = $4, last_error = $5,
              last_attempt_at = now(), next_attempt_at = $6,
              delivered_at = CASE WHEN $2 = 'delivered' THEN now() END
        WHERE id = $1`,
      [row.id, outcome.status, attempts, status, error, outcome.next_attempt_at]
    )
  );
  if (delay !== null) {
    await env.JOB_EVENTS.send(
      { kind: 'webhook.attempt', tenant_id: tenantId, delivery_id: row.id },
      { delaySeconds: delay }
    );
  }
  return outcome;
}
