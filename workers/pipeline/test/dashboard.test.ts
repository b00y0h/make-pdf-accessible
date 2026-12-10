import { describe, expect, it } from 'vitest';
import { forwardToDashboard, isDashboardPath } from '../src/dashboard.ts';
import type { Env } from '../src/env.ts';

const bound = {
  DASHBOARD: { fetch: async () => new Response('') },
} as unknown as Env;

describe('the dashboard on the app origin', () => {
  it('takes every path outside the API, and only where it is bound', () => {
    for (const path of [
      '/',
      '/dashboard',
      '/settings/audit',
      '/_next/static/chunks/main.js',
      '/api/pipeline/v1/jobs',
      '/api/session',
      '/v1x',
    ])
      expect(isDashboardPath(path, bound), path).toBe(true);
    for (const path of ['/v1', '/v1/', '/v1/jobs', '/v1/nothing-here'])
      expect(isDashboardPath(path, bound), path).toBe(false);
    expect(isDashboardPath('/dashboard', {} as Env)).toBe(false);
  });

  it('passes the request through unchanged, cookie included', async () => {
    let seen: Request | undefined;
    const env = {
      DASHBOARD: {
        fetch: async (input: Request) => {
          seen = input;
          return new Response('<h1>Overview</h1>', {
            headers: { 'content-type': 'text/html' },
          });
        },
      },
    } as unknown as Env;
    const response = await forwardToDashboard(
      new Request('https://app.example/dashboard?tab=1', {
        headers: { cookie: 'session=1' },
      }),
      env
    );
    expect(seen?.url).toBe('https://app.example/dashboard?tab=1');
    expect(seen?.headers.get('cookie')).toBe('session=1');
    expect(await response.text()).toBe('<h1>Overview</h1>');
  });
});
