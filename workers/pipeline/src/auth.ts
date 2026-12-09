// Who is calling the jobs API, and for which tenant (ADR-0007, ADR-0008).
//
// Two ways in, both resolved to a tenant and a set of permissions here; nothing downstream
// reads a tenant from the request itself:
//
// - An API key (`Authorization: Bearer mpa_...`, or `X-API-Key`), for scripts and
//   integrations. Stored hashed in `api_keys`; it acts for the tenant it was made in, with
//   its scopes.
// - A signed-in person: the session cookie or a bearer session token, checked by the auth
//   Worker (workers/auth) over the AUTH service binding. Their role in `memberships` decides
//   what they may do; `X-Tenant-Id` picks one of their tenants when they have several.
import { HttpError } from './api.ts';
import { setActor } from './actor.ts';
import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { isUuid } from './keys.ts';

export type Permission =
  | 'jobs:read'
  | 'jobs:write'
  | 'documents:delete'
  | 'inventory:read'
  | 'inventory:write'
  | 'triage:write'
  | 'webhooks:manage'
  | 'connectors:manage'
  | 'billing:manage'
  | 'members:manage'
  | 'connector';

export interface Principal {
  kind: 'api_key' | 'session';
  tenantId: string;
  /** Our `users` id for a person; null for an API key. */
  userId: string | null;
  /** The `api_keys` id when an API key is calling. */
  apiKeyId?: string;
  permissions: readonly string[];
}

/** Keys made before scopes were enforced carry none; they keep working as they did. */
const LEGACY_KEY_SCOPES = [
  'jobs:read',
  'jobs:write',
  'documents:read',
  'evidence:read',
];

const KEY_PREFIXES = ['mpa_', 'accesspdf_'];

export function presentedApiKey(request: Request): string | null {
  const header = request.headers.get('x-api-key');
  if (header) return header.trim();
  const auth = request.headers.get('authorization') ?? '';
  const match = auth.match(/^Bearer\s+(\S+)$/i);
  const token = match?.[1];
  if (token && KEY_PREFIXES.some((p) => token.startsWith(p))) return token;
  return null;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value)
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

function requestedTenant(request: Request): string | null {
  const value = request.headers.get('x-tenant-id');
  if (!value) return null;
  if (!isUuid(value))
    throw new HttpError(400, 'INVALID_TENANT', 'X-Tenant-Id must be a UUID');
  return value.toLowerCase();
}

async function fromApiKey(
  env: Env,
  key: string,
  request: Request
): Promise<Principal> {
  const hash = await sha256Hex(key);
  const rows = await withLookup(env, { 'app.api_key_hash': hash }, (tx) =>
    tx.query<{ id: string; tenant_id: string; scopes: string[] }>(
      `SELECT id, tenant_id, scopes FROM api_keys
        WHERE key_hash = $1 AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > now())`,
      [hash]
    )
  );
  const row = rows[0];
  if (!row)
    throw new HttpError(401, 'INVALID_API_KEY', 'the API key is not valid');
  const requested = requestedTenant(request);
  if (requested && requested !== row.tenant_id) {
    throw new HttpError(
      403,
      'WRONG_TENANT',
      'this API key belongs to another tenant'
    );
  }
  await withTenant(env, row.tenant_id, (tx) =>
    tx.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [row.id])
  ).catch((error) => console.warn('could not record API key use', error));
  return {
    kind: 'api_key',
    tenantId: row.tenant_id,
    userId: null,
    apiKeyId: row.id,
    permissions: row.scopes.length ? row.scopes : LEGACY_KEY_SCOPES,
  };
}

interface SessionAnswer {
  user: { id: string };
  active: { tenantId: string; permissions: string[] } | null;
}

async function fromSession(env: Env, request: Request): Promise<Principal> {
  const cookie = request.headers.get('cookie');
  const authorization = request.headers.get('authorization');
  if (!cookie && !authorization) {
    throw new HttpError(
      401,
      'SIGN_IN_REQUIRED',
      'sign in, or send an API key as Authorization: Bearer <key>'
    );
  }
  if (!env.AUTH) {
    throw new HttpError(
      503,
      'AUTH_UNAVAILABLE',
      'sign-in is not available here; use an API key'
    );
  }
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  if (authorization) headers.set('authorization', authorization);
  const requested = requestedTenant(request);
  if (requested) headers.set('x-tenant-id', requested);
  let response: Response;
  try {
    response = await env.AUTH.fetch('https://auth.internal/v1/session', {
      headers,
    });
  } catch (error) {
    console.error('auth Worker unreachable', error);
    throw new HttpError(
      503,
      'AUTH_UNAVAILABLE',
      'sign-in is not available right now'
    );
  }
  if (response.status === 401)
    throw new HttpError(401, 'SIGN_IN_REQUIRED', 'sign in first');
  if (response.status === 403) {
    throw new HttpError(
      403,
      'NOT_A_MEMBER',
      'you are not a member of that tenant'
    );
  }
  if (!response.ok) {
    throw new HttpError(
      503,
      'AUTH_UNAVAILABLE',
      `sign-in check failed (${response.status})`
    );
  }
  const session = (await response.json()) as SessionAnswer;
  if (!session.active) {
    throw new HttpError(
      403,
      'NO_TENANT',
      'you do not belong to any organization yet'
    );
  }
  return {
    kind: 'session',
    tenantId: session.active.tenantId,
    userId: session.user.id,
    permissions: session.active.permissions,
  };
}

export async function authenticate(
  request: Request,
  env: Env
): Promise<Principal> {
  const key = presentedApiKey(request);
  const principal = await (key
    ? fromApiKey(env, key, request)
    : fromSession(env, request));
  setActor(principal);
  return principal;
}

export function requirePermission(
  principal: Principal,
  permission: Permission
): void {
  const granted = principal.permissions;
  // An API key may also carry `admin`, or the dotted spelling (inventory.read) that the API
  // service accepts (services/api/app/permissions.py).
  const allowed =
    granted.includes(permission) ||
    (principal.kind === 'api_key' &&
      (granted.includes('admin') ||
        granted.includes(permission.replace(':', '.'))));
  if (!allowed) {
    throw new HttpError(
      403,
      'FORBIDDEN',
      principal.kind === 'api_key'
        ? `this API key lacks the ${permission} scope`
        : `your role does not allow ${permission}`
    );
  }
}
