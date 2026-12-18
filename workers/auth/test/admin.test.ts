import { describe, expect, it } from 'vitest';
import {
  type AdminCaller,
  handleAdminRoutes,
  isAdminPath,
  likePattern,
  listQuery,
  overviewDays,
  requirePlatformAdmin,
  systemTenantKeyAlias,
} from '../src/admin.ts';
import type { Env } from '../src/env.ts';

const env = {
  PLATFORM_ADMIN_EMAILS: 'Ops@Example.com, second@example.com',
} as Env;
const ok: AdminCaller = {
  email: 'ops@example.com',
  emailVerified: true,
  twoFactorEnabled: true,
};
const USER = '5b8c7f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';

function fakePool(rows: Record<string, unknown>[]) {
  const seen: { sql: string; params?: unknown[] }[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    seen.push({ sql, params });
    if (sql.startsWith('DELETE FROM auth.session'))
      return { rows: [], rowCount: 3 };
    if (sql.includes('FROM auth.account'))
      return { rows: [{ provider: 'credential' }, { provider: 'state-u' }] };
    if (sql.includes('FROM users u')) return { rows };
    return { rows: [] };
  };
  return {
    seen,
    pool: {
      query,
      connect: async () => ({ query, release: () => {} }),
    } as never,
  };
}

const row = {
  id: USER,
  email: 'sam@state.example.edu',
  name: 'Sam',
  created_at: new Date('2026-12-01T00:00:00Z'),
  last_login_at: null,
  auth_user_id: 'auth-1',
  email_verified: true,
  two_factor: false,
  sessions: 2,
  memberships: [
    {
      tenantId: 't',
      name: 'State University',
      slug: 'state-u',
      plan: 'campus',
      role: 'editor',
      since: '2026-12-01T00:00:00Z',
    },
  ],
};

const call = (
  pool: never,
  path: string,
  method = 'GET',
  who: AdminCaller = ok
) =>
  handleAdminRoutes(
    {
      env,
      pool,
      request: new Request(`https://auth.test${path}`, { method }),
      caller: who,
    },
    path.split('?')[0]!.split('/').slice(3).filter(Boolean)
  );

describe('platform admin', () => {
  it('lets in only operators with a verified address and two-step sign-in', () => {
    expect(() => requirePlatformAdmin(env, ok)).not.toThrow();
    expect(() =>
      requirePlatformAdmin(env, { ...ok, email: 'SECOND@example.com' })
    ).not.toThrow();
    expect(() =>
      requirePlatformAdmin(env, { ...ok, email: 'owner@state.example.edu' })
    ).toThrow(/administrators only/);
    expect(() =>
      requirePlatformAdmin(env, { ...ok, emailVerified: false })
    ).toThrow(/verify/);
    expect(() =>
      requirePlatformAdmin(env, { ...ok, twoFactorEnabled: false })
    ).toThrow(/two-step/);
    expect(() => requirePlatformAdmin({} as Env, ok)).toThrow(
      /administrators only/
    );
  });

  it('reads paging and search, and escapes LIKE', () => {
    expect(listQuery(new URLSearchParams('q= Sam &offset=50'))).toEqual({
      q: 'sam',
      offset: 50,
      limit: 50,
    });
    expect(() => listQuery(new URLSearchParams('limit=500'))).toThrow();
    expect(() => listQuery(new URLSearchParams('offset=-1'))).toThrow();
    expect(likePattern('50%_a\\b')).toBe('%50\\%\\_a\\\\b%');
    expect(isAdminPath('/v1/admin/users')).toBe(true);
    expect(isAdminPath('/v1/administrators')).toBe(false);
  });

  it('lists users with their organizations, as a platform admin', async () => {
    const { pool, seen } = fakePool([row]);
    const response = await call(pool, '/v1/admin/users?q=state');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      users: Record<string, unknown>[];
      nextOffset: number | null;
    };
    expect(body.nextOffset).toBeNull();
    expect(body.users[0]).toMatchObject({
      id: USER,
      email: 'sam@state.example.edu',
      createdAt: '2026-12-01T00:00:00.000Z',
      lastLoginAt: null,
      twoFactor: false,
      activeSessions: 2,
    });
    // The list query ran with the platform admin setting on.
    expect(
      seen.some(
        (q) =>
          q.sql.startsWith('SELECT set_config') &&
          q.params?.[0] === 'app.platform_admin' &&
          q.params?.[1] === 'on'
      )
    ).toBe(true);
  });

  it('shows one user and ends their sessions', async () => {
    const { pool, seen } = fakePool([row]);
    const one = (await (
      await call(pool, `/v1/admin/users/${USER}`)
    ).json()) as {
      user: { signInMethods: string[] };
    };
    expect(one.user.signInMethods).toEqual(['password', 'state-u']);
    const ended = await call(pool, `/v1/admin/users/${USER}/sign-out`, 'POST');
    expect(await ended.json()).toEqual({ ended: 3 });
    expect(seen.find((q) => q.sql.startsWith('DELETE'))?.params).toEqual([
      'auth-1',
    ]);
  });

  it('tells an operator who they are, and refuses anyone else', async () => {
    const { pool, seen } = fakePool([]);
    const me = await call(pool, '/v1/admin/me', 'GET', {
      ...ok,
      email: 'Ops@Example.com',
    });
    expect(await me.json()).toEqual({ email: 'ops@example.com' });
    expect(seen).toEqual([]);
    await expect(
      call(pool, '/v1/admin/me', 'GET', { ...ok, email: 'dean@college.edu' })
    ).rejects.toThrow(/platform administrators only/);
  });

  it('refuses before touching the database', async () => {
    const { pool, seen } = fakePool([row]);
    await expect(
      call(pool, '/v1/admin/users', 'GET', { ...ok, twoFactorEnabled: false })
    ).rejects.toThrow(/two-step/);
    expect(seen).toEqual([]);
    await expect(call(pool, '/v1/admin/users/nope')).rejects.toThrow(
      /no such user/
    );
  });
});

describe('overviewDays', () => {
  it('defaults to 30 days and refuses odd windows', () => {
    expect(overviewDays(new URLSearchParams())).toBe(30);
    expect(overviewDays(new URLSearchParams('days=90'))).toBe(90);
    for (const bad of ['0', '401', '2.5', 'x'])
      expect(() => overviewDays(new URLSearchParams(`days=${bad}`))).toThrow();
  });
});

describe('System tenant keys', () => {
  it('use the alias the platform stack creates', () => {
    expect(
      systemTenantKeyAlias(
        'alias/pdf-accessibility-prod-data-',
        '0b6f3c1e-8f7a-4c2d-9e51-3a9d2b7c4f10'
      )
    ).toBe(
      'alias/pdf-accessibility-prod-data-tenant-0b6f3c1e-8f7a-4c2d-9e51-3a9d2b7c4f10'
    );
  });
});
