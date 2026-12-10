// API keys a person makes in the dashboard for their own scripts (Integrations PRD success
// criterion 5: a key with `jobs:write` runs the whole flow from curl). Connector keys are made
// by connectors.ts and connect.ts and are not listed or revoked here.
//
//   GET  /v1/api-keys                  the tenant's keys, newest first      connectors:manage
//   POST /v1/api-keys                  {name, scopes?, expires_in_days?}
//                                      answers the key, once                connectors:manage
//   POST /v1/api-keys/:id/revoke       the key stops working at once        connectors:manage
//
// Only a signed-in person may manage keys: a key cannot make or revoke keys. A key never gets
// a scope its maker does not hold, and never a management scope. Keys are stored as their
// SHA-256 (auth.ts looks them up by it); the database's audit trigger records each change.
import { HttpError, json } from './api.ts';
import { type Principal, authenticate, requirePermission } from './auth.ts';
import { withTenant } from './db.ts';
import type { Env } from './env.ts';
import { isUuid } from './keys.ts';
import { sha256Text } from './connectors.ts';

/** Scopes a dashboard-made key may carry, in the order the dashboard shows them. */
export const KEY_SCOPES = [
  'jobs:read',
  'jobs:write',
  'documents:read',
  'evidence:read',
  'inventory:read',
  'inventory:write',
] as const;
export type KeyScope = (typeof KEY_SCOPES)[number];

/** What a new key gets when the request names no scopes: run jobs and read the results. */
export const DEFAULT_KEY_SCOPES: KeyScope[] = [
  'jobs:read',
  'jobs:write',
  'documents:read',
  'evidence:read',
];

/**
 * Scopes that need no permission of their own beyond holding a session that can see the
 * results: a person who can read jobs can read documents and evidence too (roles.ts READ).
 */
const IMPLIED_BY: Partial<Record<KeyScope, string>> = {
  'documents:read': 'jobs:read',
  'evidence:read': 'jobs:read',
};

const MAX_EXPIRY_DAYS = 730;

export const isApiKeyPath = (pathname: string): boolean =>
  /^\/v1\/api-keys(\/|$)/.test(pathname);

export const newApiKey = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return `mpa_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
};

/** The scopes to store for a new key, or an error saying why the request is refused. */
export function checkScopes(
  value: unknown,
  holder: readonly string[]
): KeyScope[] {
  if (value === undefined || value === null) {
    return DEFAULT_KEY_SCOPES.filter((s) => holds(holder, s));
  }
  if (!Array.isArray(value) || !value.length)
    throw new HttpError(400, 'INVALID_SCOPES', 'scopes is a list of scopes');
  const out: KeyScope[] = [];
  for (const scope of value) {
    if (!(KEY_SCOPES as readonly unknown[]).includes(scope))
      throw new HttpError(
        400,
        'INVALID_SCOPES',
        `scopes are ${KEY_SCOPES.join(', ')}`
      );
    if (!holds(holder, scope as KeyScope))
      throw new HttpError(
        403,
        'FORBIDDEN',
        `you cannot give a key ${scope}, because you do not have it`
      );
    if (!out.includes(scope as KeyScope)) out.push(scope as KeyScope);
  }
  return out;
}

function holds(holder: readonly string[], scope: KeyScope): boolean {
  const via = IMPLIED_BY[scope];
  return holder.includes(scope) || (!!via && holder.includes(via));
}

export function checkName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100)
    throw new HttpError(
      400,
      'INVALID_NAME',
      'name is 1 to 100 characters, so you can tell keys apart'
    );
  return value.trim();
}

export function checkExpiry(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_EXPIRY_DAYS
  )
    throw new HttpError(
      400,
      'INVALID_EXPIRY',
      `expires_in_days is a whole number from 1 to ${MAX_EXPIRY_DAYS}`
    );
  return value;
}

const KEY_COLUMNS = `id, name, prefix, scopes, created_at, last_used_at, expires_at, revoked_at,
  created_by`;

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

function requirePerson(principal: Principal): void {
  if (principal.kind !== 'session')
    throw new HttpError(
      403,
      'SIGN_IN_REQUIRED',
      'API keys are managed by a signed-in person, not by another key'
    );
}

export async function handleApiKeys(
  request: Request,
  env: Env
): Promise<Response> {
  const principal = await authenticate(request, env);
  requirePerson(principal);
  requirePermission(principal, 'connectors:manage');
  const parts = new URL(request.url).pathname.split('/').filter(Boolean);
  const method = request.method;

  if (parts.length === 2 && method === 'GET') {
    const keys = await withTenant(env, principal.tenantId, (tx) =>
      tx.query(
        `SELECT ${KEY_COLUMNS} FROM api_keys WHERE kind = 'user'
          ORDER BY revoked_at IS NOT NULL, created_at DESC, id`
      )
    );
    return json({ keys, scopes: KEY_SCOPES });
  }

  if (parts.length === 2 && method === 'POST') {
    const body = await readBody(request);
    const name = checkName(body.name);
    const scopes = checkScopes(body.scopes, principal.permissions);
    if (!scopes.length)
      throw new HttpError(
        403,
        'FORBIDDEN',
        'your role cannot give a key any scope'
      );
    const days = checkExpiry(body.expires_in_days);
    const key = newApiKey();
    const hash = await sha256Text(key);
    const rows = await withTenant(env, principal.tenantId, (tx) =>
      tx.query(
        `INSERT INTO api_keys (tenant_id, name, key_hash, prefix, scopes, kind, created_by,
                               expires_at)
         VALUES ($1, $2, $3, $4, $5, 'user', $6,
                 CASE WHEN $7::int IS NULL THEN NULL
                      ELSE now() + make_interval(days => $7::int) END)
         RETURNING ${KEY_COLUMNS}`,
        [
          principal.tenantId,
          name,
          hash,
          key.slice(0, 12),
          scopes,
          principal.userId,
          days,
        ]
      )
    );
    return json({ key, api_key: rows[0] }, 201);
  }

  const id = parts[2];
  if (
    parts.length === 4 &&
    parts[3] === 'revoke' &&
    method === 'POST' &&
    id &&
    isUuid(id)
  ) {
    const rows = await withTenant(env, principal.tenantId, (tx) =>
      tx.query(
        `UPDATE api_keys SET revoked_at = coalesce(revoked_at, now())
          WHERE id = $1 AND kind = 'user' RETURNING ${KEY_COLUMNS}`,
        [id]
      )
    );
    if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'no such API key');
    return json({ api_key: rows[0] });
  }

  throw new HttpError(404, 'NOT_FOUND', 'no such route');
}
