// SSE-C on R2 with per-prefix data keys (ADR-0008 layer 3, ADR-0013, migration 0023).
//
// Every object outside `incoming` is written with a customer key: a 256-bit data key from KMS
// (through the pipeline Container, mpa_pipeline.datakeys) under the tenant's tier key, with the
// tenant id in the encryption context. One key covers one prefix: an original, the artifacts of
// one document and recipe (shared by jobs as a cache), or one job's working pages. The wrapped
// copy is stored in `object_keys`; the plaintext stays in this isolate's memory for a few minutes.
//
// `sealed(env, bucket)` stands in for an R2 binding. Reads work whatever was written: an object
// whose prefix has no key, or that was stored before its prefix got one (a job running across
// the deploy that turned encryption on), is read without a key. Writes are encrypted only when
// R2_SSEC is "1", so a deploy first ships code that can read encrypted objects everywhere, and a
// later one starts writing them.
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { originalKey } from './keys.ts';
import { callPipeline, ensureOk } from './pipeline.ts';

/** Plaintext keys are kept this long, then fetched again from KMS. */
const CACHE_MS = 5 * 60_000;
const CACHE_MAX = 500;
const cache = new Map<string, { key: string; at: number }>();

const TENANT =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//;

/** The tenant and key prefix an object belongs to, or null for objects not encrypted. */
export function keyScope(
  objectKey: string
): { tenantId: string; prefix: string } | null {
  const tenant = TENANT.exec(objectKey);
  if (!tenant) return null;
  const parts = objectKey.split('/');
  switch (parts[1]) {
    case 'originals':
      return parts.length === 3
        ? { tenantId: tenant[1]!, prefix: objectKey }
        : null;
    case 'artifacts':
      return parts.length > 4
        ? { tenantId: tenant[1]!, prefix: `${parts.slice(0, 4).join('/')}/` }
        : null;
    case 'pages':
      return parts.length > 3
        ? { tenantId: tenant[1]!, prefix: `${parts.slice(0, 3).join('/')}/` }
        : null;
    default:
      return null;
  }
}

/** Which KMS key wraps a tenant's data keys: its own, else its tier's. */
export function wrappingKeyId(
  aliasPrefix: string,
  plan: string,
  kmsKeyArn: string | null
): string {
  if (kmsKeyArn) return kmsKeyArn;
  return `${aliasPrefix}${plan === 'campus' || plan === 'system' ? 'campus' : 'team'}`;
}

const toHex = (base64: string): string =>
  Array.from(atob(base64), (c) =>
    c.charCodeAt(0).toString(16).padStart(2, '0')
  ).join('');

function remember(cacheKey: string, key: string): string {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, { key, at: Date.now() });
  return key;
}

async function keysCall(
  env: Env,
  path: '/keys/generate' | '/keys/decrypt',
  body: Record<string, string>
): Promise<{ plaintext_b64: string; wrapped_b64?: string; key_arn: string }> {
  const response = await ensureOk(
    await callPipeline(env, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    path
  );
  return (await response.json()) as {
    plaintext_b64: string;
    wrapped_b64?: string;
    key_arn: string;
  };
}

type Stored = { key_arn: string; wrapped: string };

async function storedKey(
  env: Env,
  tenantId: string,
  prefix: string
): Promise<Stored | undefined> {
  const [row] = await withTenant(env, tenantId, (tx) =>
    tx.query<Stored>(
      // Postgres wraps base64 at 76 characters; send it on one line.
      `SELECT key_arn, translate(encode(wrapped_key, 'base64'), E'\\n', '') AS wrapped
         FROM object_keys WHERE prefix = $1`,
      [prefix]
    )
  );
  return row;
}

/**
 * The hex SSE-C key for a prefix. `create`: make one when the prefix has none (writes);
 * otherwise null means "no key: the object is stored without one" (reads).
 */
export async function prefixKey(
  env: Env,
  tenantId: string,
  prefix: string,
  create: boolean
): Promise<string | null> {
  const cacheKey = `${tenantId}|${prefix}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.key;

  let stored = await storedKey(env, tenantId, prefix);
  if (!stored) {
    if (!create) return null;
    const [tenant] = await withTenant(env, tenantId, (tx) =>
      tx.query<{ plan: string; kms_key_arn: string | null }>(
        'SELECT plan, kms_key_arn FROM tenants WHERE id = $1',
        [tenantId]
      )
    );
    const made = await keysCall(env, '/keys/generate', {
      tenant_id: tenantId,
      key_id: wrappingKeyId(
        env.DATA_KEY_ALIAS_PREFIX ?? '',
        tenant?.plan ?? 'free',
        tenant?.kms_key_arn ?? null
      ),
    });
    const [inserted] = await withTenant(env, tenantId, (tx) =>
      tx.query<{ prefix: string }>(
        `INSERT INTO object_keys (tenant_id, prefix, key_arn, wrapped_key)
         VALUES ($1, $2, $3, decode($4, 'base64'))
         ON CONFLICT (tenant_id, prefix) DO NOTHING
         RETURNING prefix`,
        [tenantId, prefix, made.key_arn, made.wrapped_b64]
      )
    );
    if (inserted) return remember(cacheKey, toHex(made.plaintext_b64));
    // Another writer stored a key for this prefix first: use theirs.
    stored = await storedKey(env, tenantId, prefix);
    if (!stored) throw new Error(`object key for ${prefix} vanished`);
  }
  const opened = await keysCall(env, '/keys/decrypt', {
    tenant_id: tenantId,
    wrapped_b64: stored.wrapped,
  });
  return remember(cacheKey, toHex(opened.plaintext_b64));
}

/** Whether this deploy writes new objects with SSE-C. */
export const encryptsWrites = (env: Env): boolean =>
  env.R2_SSEC === '1' && Boolean(env.DATA_KEY_ALIAS_PREFIX);

export type SealedBucket = Pick<R2Bucket, 'delete' | 'list'> & {
  get(key: string): Promise<R2ObjectBody | null>;
  head(key: string): Promise<R2Object | null>;
  put(
    key: string,
    value: Parameters<R2Bucket['put']>[1],
    options?: R2PutOptions
  ): Promise<R2Object | null>;
};

/** An R2 bucket whose objects are sealed with their prefix's data key. */
export function sealed(env: Env, bucket: R2Bucket): SealedBucket {
  return {
    async get(key) {
      const scope = keyScope(key);
      const ssecKey = scope
        ? await prefixKey(env, scope.tenantId, scope.prefix, false)
        : null;
      if (ssecKey) {
        try {
          return await bucket.get(key, { ssecKey });
        } catch (error) {
          // Stored before its prefix had a key: read it as it was written.
          console.warn('sealed get: reading without a key', key, error);
        }
      }
      return bucket.get(key);
    },
    async head(key) {
      try {
        return await bucket.head(key);
      } catch {
        // R2 may refuse to describe an encrypted object without its key; it exists.
        const scope = keyScope(key);
        const ssecKey = scope
          ? await prefixKey(env, scope.tenantId, scope.prefix, false)
          : null;
        if (!ssecKey) throw new Error(`cannot read ${key}`);
        const object = await bucket.get(key, {
          ssecKey,
          range: { offset: 0, length: 1 },
        });
        return object;
      }
    },
    async put(key, value, options) {
      const scope = encryptsWrites(env) ? keyScope(key) : null;
      if (!scope) return bucket.put(key, value, options);
      const ssecKey = await prefixKey(env, scope.tenantId, scope.prefix, true);
      return bucket.put(key, value, { ...options, ssecKey: ssecKey! });
    },
    delete: (keys) => bucket.delete(keys),
    list: (options) => bucket.list(options),
  };
}

/** Forget a deleted document's keys: whatever is left of its objects can never be read. */
export async function shredKeys(
  env: Env,
  tenantId: string,
  prefixes: string[],
  likePrefixes: string[] = []
): Promise<number> {
  for (const prefix of [...prefixes, ...likePrefixes]) {
    cache.delete(`${tenantId}|${prefix}`);
  }
  const rows = await withTenant(env, tenantId, (tx) =>
    tx.query<{ prefix: string }>(
      `DELETE FROM object_keys
        WHERE prefix = ANY($1::text[])
           OR EXISTS (SELECT 1 FROM unnest($2::text[]) p
                       WHERE left(object_keys.prefix, length(p)) = p)
        RETURNING prefix`,
      [prefixes, likePrefixes]
    )
  );
  for (const { prefix } of rows) cache.delete(`${tenantId}|${prefix}`);
  return rows.length;
}

/** The hourly cron: drop keys of working pages R2 has already expired. */
export async function expirePageKeys(env: Env): Promise<number> {
  const rows = await withLookup(env, { 'app.object_key_expiry': 'on' }, (tx) =>
    tx.query<{ prefix: string }>(
      `DELETE FROM object_keys
        WHERE split_part(prefix, '/', 2) = 'pages'
          AND created_at < now() - interval '8 days'
        RETURNING prefix`
    )
  );
  return rows.length;
}

export const isSealDiagPath = (pathname: string): boolean =>
  pathname === '/v1/diag/sealed';

/**
 * GET /v1/diag/sealed?job=<id> (outside prod): is this job's original sealed in R2? Reads it
 * once without a key, which R2 must refuse, and once with its key. The deploy smoke test
 * (infra smoke-pipeline.mjs) proves SSE-C with it, since local R2 ignores customer keys.
 */
export async function handleSealDiag(
  request: Request,
  env: Env
): Promise<Response> {
  if (env.ENVIRONMENT === 'prod')
    throw new HttpError(404, 'NOT_FOUND', 'no such route');
  if (request.method !== 'GET')
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');
  const principal = await authenticate(request, env);
  requirePermission(principal, 'jobs:read');
  const jobId = new URL(request.url).searchParams.get('job') ?? '';
  const [job] = await withTenant(env, principal.tenantId, (tx) =>
    tx.query<{ source_sha256: string }>(
      'SELECT source_sha256 FROM jobs WHERE id::text = $1',
      [jobId]
    )
  );
  if (!job) throw new HttpError(404, 'NOT_FOUND', 'no such job');
  const key = originalKey(principal.tenantId, job.source_sha256);
  const scope = keyScope(key)!;
  let ssecKey: string | null;
  try {
    ssecKey = await prefixKey(env, scope.tenantId, scope.prefix, false);
  } catch (error) {
    // Report why the key could not be opened instead of a bare 500.
    return json({
      sealed_writes: encryptsWrites(env),
      key_stored: null,
      key_error: String(error).slice(0, 300),
    });
  }
  let plainRead: string;
  try {
    const object = await env.ORIGINALS.get(key);
    plainRead = object ? 'readable' : 'missing';
  } catch {
    plainRead = 'refused';
  }
  let sealedRead = 'no_key';
  if (ssecKey) {
    try {
      const object = await env.ORIGINALS.get(key, { ssecKey });
      sealedRead = object ? 'ok' : 'missing';
    } catch (error) {
      sealedRead = `error: ${String(error).slice(0, 200)}`;
    }
  }
  return json({
    sealed_writes: encryptsWrites(env),
    key_stored: ssecKey !== null,
    plain_read: plainRead,
    sealed_read: sealedRead,
  });
}
