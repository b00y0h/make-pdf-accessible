import { describe, expect, it } from 'vitest';
import { forwardToAuth, isAuthPath } from '../src/authproxy.ts';
import type { Env } from '../src/env.ts';

describe('sign-in on the app origin', () => {
  it('forwards the auth Worker paths and nothing of ours', () => {
    for (const path of [
      '/sign-in',
      '/sign-in/link',
      '/account',
      '/billing/claim',
      '/api/auth/sign-in/email',
      '/api/auth/sso/saml2/sp/acs/entra-saml',
      '/v1/session',
      '/v1/sign-in/discover',
      '/v1/billing/claim',
      '/invite',
      '/v1/invitations/accept',
      '/free-crawl/claim',
      '/v1/free-crawl/claim',
      '/v1/tenants',
      '/v1/tenants/abc/sso',
      '/v1/admin/users',
    ])
      expect(isAuthPath(path), path).toBe(true);
    for (const path of [
      '/',
      '/v1/jobs',
      '/v1/billing',
      '/v1/billing/start',
      '/v1/crawls/x',
      '/v1/public/free-crawls',
      '/connect/wordpress',
      '/api/authx',
      '/sign-in/../v1/jobs',
      '/v1/admin',
      '/v1/invitations',
      '/invites',
      '/v1/administrators',
    ])
      expect(isAuthPath(path), path).toBe(false);
  });

  it('passes the request through unchanged and the answer back, cookies included', async () => {
    let seen: Request | undefined;
    const env = {
      AUTH: {
        fetch: async (input: Request) => {
          seen = input;
          return new Response('ok', {
            status: 302,
            headers: {
              'set-cookie': 'session=1; Path=/',
              location: '/account',
            },
          });
        },
      },
    } as unknown as Env;
    const request = new Request(
      'https://app.example/api/auth/sign-in/email?x=1',
      {
        method: 'POST',
        headers: { origin: 'https://app.example', cookie: 'a=b' },
        body: '{"email":"a@b.edu"}',
      }
    );
    const response = await forwardToAuth(request, env);
    expect(response.status).toBe(302);
    expect(response.headers.get('set-cookie')).toBe('session=1; Path=/');
    expect(seen?.url).toBe('https://app.example/api/auth/sign-in/email?x=1');
    expect(seen?.method).toBe('POST');
    expect(seen?.headers.get('cookie')).toBe('a=b');
    expect(await seen?.text()).toBe('{"email":"a@b.edu"}');
  });

  it('answers 503 where no auth Worker is bound', async () => {
    const response = await forwardToAuth(
      new Request('https://app.example/sign-in'),
      {} as Env
    );
    expect(response.status).toBe(503);
  });
});
