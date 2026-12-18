// Platform administration: the operators named in PLATFORM_ADMIN_EMAILS see every user, with
// their organizations and roles, and can end a user's sessions. Tenant owners and admins manage
// their own members in tenants.ts; this is the cross-tenant view behind the dashboard's admin
// users screen.
//
//   GET  /v1/admin/users                 ?q=&offset=&limit=  users, newest first
//   GET  /v1/admin/users/:id             one user: organizations, sign-in methods, sessions
//   POST /v1/admin/users/:id/sign-out    end all of the user's sessions
//   GET  /v1/admin/overview              ?days=30  counts across tenants: users, tenants,
//                                        documents, jobs by status, usage by stage
//   GET  /v1/admin/me                    {email}: the caller is an operator (the pipeline
//                                        Worker's prospect crawls ask this first)
//   PUT  /v1/admin/tenants/:id/data-key  a System tenant's own KMS key wraps its data keys
//   DELETE /v1/admin/tenants/:id/data-key  back to the tier key (old objects still open)
//
// An operator needs a verified address and two-step sign-in on: these routes reach every
// tenant's people. The rows come through the platform_admin_read policies (services/db 0026),
// which only this Worker's role can use.
import type pg from 'pg';
import { withContext } from './db.ts';
import { type Env, list } from './env.ts';
import { HttpError, json } from './http.ts';
import { PROVIDER } from './identity.ts';

const MAX_LIMIT = 100;

export const isAdminPath = (pathname: string): boolean =>
  /^\/v1\/admin(\/|$)/.test(pathname);

/** Lower-cased addresses of the platform's operators. */
export const platformAdmins = (env: Env): string[] =>
  list(env.PLATFORM_ADMIN_EMAILS).map((e) => e.toLowerCase());

export interface AdminCaller {
  email: string;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
}

/** Refuse anyone who is not an operator with a verified address and two-step sign-in. */
export function requirePlatformAdmin(env: Env, who: AdminCaller): void {
  if (!platformAdmins(env).includes(who.email.toLowerCase()))
    throw new HttpError(403, 'FORBIDDEN', 'platform administrators only');
  if (!who.emailVerified)
    throw new HttpError(
      403,
      'EMAIL_NOT_VERIFIED',
      'verify your e-mail address first'
    );
  if (!who.twoFactorEnabled)
    throw new HttpError(
      403,
      'MFA_REQUIRED',
      'turn on two-step sign-in on your account page first'
    );
}

const USER_COLUMNS = `
  u.id, u.email, u.name, u.created_at, u.last_login_at,
  a.id AS auth_user_id, coalesce(a."emailVerified", false) AS email_verified,
  coalesce(a."twoFactorEnabled", false) AS two_factor,
  (SELECT count(*)::int FROM auth.session s
     WHERE s."userId" = a.id AND s."expiresAt" > now()) AS sessions,
  coalesce((
    SELECT json_agg(json_build_object(
             'tenantId', t.id, 'name', t.name, 'slug', t.slug, 'plan', t.plan,
             'role', m.role, 'since', m.created_at)
           ORDER BY m.created_at)
      FROM memberships m JOIN tenants t ON t.id = m.tenant_id
     WHERE m.user_id = u.id AND t.status <> 'deleted'), '[]'::json) AS memberships`;

const USER_FROM = `
  FROM users u
  LEFT JOIN user_identities i ON i.user_id = u.id AND i.provider = '${PROVIDER}'
  LEFT JOIN auth."user" a ON a.id = i.subject`;

export interface AdminUserRow extends Record<string, unknown> {
  id: string;
  email: string;
  name: string | null;
  created_at: Date | string;
  last_login_at: Date | string | null;
  auth_user_id: string | null;
  email_verified: boolean;
  two_factor: boolean;
  sessions: number;
  memberships: {
    tenantId: string;
    name: string;
    slug: string;
    plan: string;
    role: string;
    since: string;
  }[];
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

export function presentUser(row: AdminUserRow) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    createdAt: iso(row.created_at),
    lastLoginAt: iso(row.last_login_at),
    emailVerified: row.email_verified,
    twoFactor: row.two_factor,
    activeSessions: row.sessions,
    memberships: row.memberships,
  };
}

/** Paging and search for the user list; refuses what it cannot use. */
export function listQuery(params: URLSearchParams) {
  const q = (params.get('q') ?? '').trim().toLowerCase().slice(0, 200);
  const offset = Number(params.get('offset') ?? 0);
  const limit = Number(params.get('limit') ?? 50);
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000)
    throw new HttpError(400, 'INVALID_OFFSET', 'offset is a whole number');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    throw new HttpError(400, 'INVALID_LIMIT', `limit is 1 to ${MAX_LIMIT}`);
  return { q, offset, limit };
}

interface OverviewCounts extends Record<string, unknown> {
  users: number;
  new_users: number;
  tenants: number;
  documents: number;
}

/** The overview's window: ?days=, 1 to 400, default 30. */
export function overviewDays(params: URLSearchParams): number {
  const raw = params.get('days');
  if (raw === null) return 30;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 400)
    throw new HttpError(
      400,
      'INVALID_DAYS',
      'days is a whole number from 1 to 400'
    );
  return days;
}

/** A LIKE pattern that matches the text literally. */
export const likePattern = (text: string): string =>
  `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function handleAdminRoutes(
  ctx: { env: Env; pool: pg.Pool; request: Request; caller: AdminCaller },
  segments: string[]
): Promise<Response> {
  const { env, pool, request } = ctx;
  requirePlatformAdmin(env, ctx.caller);
  const url = new URL(request.url);
  const admin = <T>(fn: Parameters<typeof withContext<T>>[2]) =>
    withContext(pool, { platformAdmin: 'on' }, fn);

  if (
    segments[0] === 'overview' &&
    segments.length === 1 &&
    request.method === 'GET'
  ) {
    const days = overviewDays(url.searchParams);
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const result = await admin(async (tx) => ({
      counts: (
        await tx.query<OverviewCounts>(
          `SELECT (SELECT count(*)::int FROM users) AS users,
                  (SELECT count(*)::int FROM users WHERE created_at >= $1) AS new_users,
                  (SELECT count(*)::int FROM tenants WHERE status <> 'deleted') AS tenants,
                  (SELECT count(*)::int FROM documents) AS documents`,
          [since]
        )
      )[0],
      jobs: await tx.query<{ status: string; jobs: number; pages: number }>(
        `SELECT status, count(*)::int AS jobs, coalesce(sum(page_count), 0)::int AS pages
           FROM jobs WHERE created_at >= $1 GROUP BY status ORDER BY status`,
        [since]
      ),
      usage: await tx.query<{
        stage: string;
        meter: string;
        model: string;
        quantity: string;
      }>(
        `SELECT stage, meter, model, sum(quantity)::text AS quantity
           FROM usage_meters WHERE created_at >= $1
          GROUP BY stage, meter, model ORDER BY stage, meter, model`,
        [since]
      ),
      recent: await tx.query<{
        id: string;
        status: string;
        page_count: number | null;
        created_at: string;
        tenant: string | null;
      }>(
        `SELECT j.id, j.status, j.page_count, j.created_at, t.name AS tenant
           FROM jobs j LEFT JOIN tenants t ON t.id = j.tenant_id
          ORDER BY j.created_at DESC LIMIT 10`
      ),
    }));
    return json({
      days,
      since,
      ...(result.counts ?? {
        users: 0,
        new_users: 0,
        tenants: 0,
        documents: 0,
      }),
      jobs: result.jobs,
      usage: result.usage.map((r) => ({ ...r, quantity: Number(r.quantity) })),
      recent_jobs: result.recent,
    });
  }
  if (segments.length === 1 && segments[0] === 'me') {
    if (request.method !== 'GET')
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'GET only');
    return json({ email: ctx.caller.email.toLowerCase() });
  }
  if (segments[0] === 'tenants') return tenantDataKey(ctx, segments, pool);

  // segments: ['users'] | ['users', id] | ['users', id, 'sign-out']
  if (segments[0] !== 'users')
    throw new HttpError(404, 'NOT_FOUND', 'no such route');

  if (segments.length === 1 && request.method === 'GET') {
    const { q, offset, limit } = listQuery(url.searchParams);
    const rows = await admin((tx) =>
      tx.query<AdminUserRow>(
        `SELECT ${USER_COLUMNS} ${USER_FROM}
          WHERE $1 = '' OR lower(u.email) LIKE $2 OR lower(coalesce(u.name, '')) LIKE $2
             OR EXISTS (SELECT 1 FROM memberships m JOIN tenants t ON t.id = m.tenant_id
                         WHERE m.user_id = u.id
                           AND (lower(t.name) LIKE $2 OR lower(t.slug) LIKE $2))
          ORDER BY u.created_at DESC, u.id
          LIMIT $3 OFFSET $4`,
        [q, likePattern(q), limit + 1, offset]
      )
    );
    return json({
      users: rows.slice(0, limit).map(presentUser),
      nextOffset: rows.length > limit ? offset + limit : null,
    });
  }

  const id = segments[1];
  if (!id || !/^[0-9a-f-]{36}$/i.test(id))
    throw new HttpError(404, 'NOT_FOUND', 'no such user');

  const one = async () => {
    const rows = await admin((tx) =>
      tx.query<AdminUserRow>(
        `SELECT ${USER_COLUMNS} ${USER_FROM} WHERE u.id = $1`,
        [id]
      )
    );
    if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'no such user');
    return rows[0];
  };

  if (segments.length === 2 && request.method === 'GET') {
    const row = await one();
    const methods = row.auth_user_id
      ? (
          await pool.query<{ provider: string }>(
            `SELECT "providerId" AS provider FROM auth.account WHERE "userId" = $1
              ORDER BY "createdAt"`,
            [row.auth_user_id]
          )
        ).rows.map((r) =>
          r.provider === 'credential' ? 'password' : r.provider
        )
      : [];
    return json({ user: { ...presentUser(row), signInMethods: methods } });
  }

  if (
    segments.length === 3 &&
    segments[2] === 'sign-out' &&
    request.method === 'POST'
  ) {
    const row = await one();
    const ended = row.auth_user_id
      ? ((
          await pool.query('DELETE FROM auth.session WHERE "userId" = $1', [
            row.auth_user_id,
          ])
        ).rowCount ?? 0)
      : 0;
    console.log('platform admin ended sessions', {
      by: ctx.caller.email,
      user: id,
      ended,
    });
    return json({ ended });
  }

  throw new HttpError(404, 'NOT_FOUND', 'no such route');
}

/** The alias of a System tenant's own key (infra/alchemy platform/kms.ts systemTenantKeyAlias). */
export const systemTenantKeyAlias = (prefix: string, tenantId: string) =>
  `${prefix}tenant-${tenantId}`;

/**
 * Point a System tenant at its own key, or back at the tier key. The key must exist first:
 * add the tenant to `systemTenantKeys` in infra/alchemy config.ts and deploy the platform
 * stack, or the tenant's next upload fails. Objects already written keep their wrapped keys,
 * which KMS opens with whichever key wrapped them.
 */
async function tenantDataKey(
  ctx: { env: Env; request: Request; caller: AdminCaller },
  segments: string[],
  pool: pg.Pool
): Promise<Response> {
  const [, id, leaf] = segments;
  if (segments.length !== 3 || leaf !== 'data-key')
    throw new HttpError(404, 'NOT_FOUND', 'no such route');
  if (!id || !/^[0-9a-f-]{36}$/i.test(id))
    throw new HttpError(404, 'NOT_FOUND', 'no such tenant');
  const method = ctx.request.method;
  if (method !== 'PUT' && method !== 'DELETE')
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use PUT or DELETE');
  const prefix = ctx.env.DATA_KEY_ALIAS_PREFIX;
  if (!prefix)
    throw new HttpError(
      503,
      'NOT_CONFIGURED',
      'this environment has no data keys'
    );
  const key = method === 'PUT' ? systemTenantKeyAlias(prefix, id) : null;
  const tenant = await withContext(
    pool,
    { platformAdmin: 'on', tenantId: id },
    async (tx) => {
      const [row] = await tx.query<{ slug: string; plan: string }>(
        'SELECT slug, plan FROM tenants WHERE id = $1',
        [id]
      );
      if (!row) throw new HttpError(404, 'NOT_FOUND', 'no such tenant');
      if (key && row.plan !== 'system')
        throw new HttpError(
          409,
          'NOT_SYSTEM_TIER',
          'only System tenants get their own key'
        );
      await tx.query('UPDATE tenants SET kms_key_arn = $2 WHERE id = $1', [
        id,
        key,
      ]);
      return row;
    }
  );
  console.log('platform admin set tenant data key', {
    by: ctx.caller.email,
    tenant: id,
    key: key ?? 'tier',
  });
  return json({ tenantId: id, slug: tenant.slug, kmsKey: key });
}
