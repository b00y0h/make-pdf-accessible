/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  platformAdminEmails,
  sessionFromHeaders,
  signInPageUrl,
  toDashboardSession,
} from '@/lib/session';

const ANSWER = {
  user: {
    id: '0b6f7a52-2a8e-4bb8-9a55-4f1d6c2e9a10',
    authUserId: 'ba_123',
    email: 'Ops@Example.com',
    name: 'Ops',
  },
  memberships: [{ tenantId: 't1', slug: 'acme', name: 'Acme', role: 'owner' }],
  active: { tenantId: 't1', role: 'owner', permissions: ['jobs:read'] },
  expiresAt: '2026-12-15T00:00:00.000Z',
};

function answering(status: number, body: unknown = ANSWER) {
  return jest.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
  );
}

const ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ENV };
});

describe('dashboard session', () => {
  it('asks the auth Worker with only the cookie', async () => {
    process.env.AUTH_URL = 'https://auth.example.test/';
    const fetcher = answering(200);
    const session = await sessionFromHeaders(
      new Headers({
        cookie: 'better-auth.session_token=abc',
        authorization: 'Bearer something',
        'x-tenant-id': 't2',
      }),
      fetcher as unknown as typeof fetch
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://auth.example.test/v1/session');
    const sent = new Headers(init?.headers);
    expect(sent.get('cookie')).toBe('better-auth.session_token=abc');
    expect(sent.get('authorization')).toBeNull();
    expect(sent.get('x-tenant-id')).toBeNull();
    expect(session?.user.id).toBe(ANSWER.user.id);
    expect(session?.active?.tenantId).toBe('t1');
  });

  it('treats no cookie and a 401 as signed out', async () => {
    const fetcher = answering(401, { error_code: 'UNAUTHENTICATED' });
    expect(
      await sessionFromHeaders(
        new Headers(),
        fetcher as unknown as typeof fetch
      )
    ).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      await sessionFromHeaders(
        new Headers({ cookie: 'x=1' }),
        fetcher as unknown as typeof fetch
      )
    ).toBeNull();
  });

  it('does not mistake an outage for a signed-out visitor', async () => {
    const fetcher = answering(502, {});
    await expect(
      sessionFromHeaders(
        new Headers({ cookie: 'x=1' }),
        fetcher as unknown as typeof fetch
      )
    ).rejects.toThrow('502');
  });

  it('makes only the listed operators platform admins', () => {
    expect(platformAdminEmails(' ops@example.com, ,B@x.org ')).toEqual([
      'ops@example.com',
      'b@x.org',
    ]);
    expect(toDashboardSession(ANSWER, ['ops@example.com'])?.user.role).toBe(
      'admin'
    );
    // Owning a tenant does not make anyone a platform admin.
    expect(toDashboardSession(ANSWER, [])?.user.role).toBe('user');
    expect(toDashboardSession({ user: { id: 'x' } }, [])).toBeNull();
  });

  it('sends people to the sign-in page and back to the dashboard', () => {
    process.env.NEXT_PUBLIC_SIGN_IN_URL = 'https://signin.example.test';
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.test';
    const url = new URL(signInPageUrl('/inventory?site=1'));
    expect(url.origin + url.pathname).toBe(
      'https://signin.example.test/sign-in'
    );
    expect(url.searchParams.get('redirect')).toBe(
      'https://app.example.test/inventory?site=1'
    );
    expect(url.searchParams.get('mode')).toBeNull();
    const signUp = new URL(signInPageUrl('/dashboard', { signUp: true }));
    expect(signUp.searchParams.get('mode')).toBe('signup');
  });
});
