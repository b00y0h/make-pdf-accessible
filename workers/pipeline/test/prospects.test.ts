import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/api.ts';
import { sha256Hex } from '../src/auth.ts';
import type { Env } from '../src/env.ts';
import { operatorReadyMail } from '../src/freecrawl.ts';
import { FREE_CRAWL_MAX_PAGES } from '../src/limits.ts';
import {
  PROSPECT_MAX_PAGES,
  handleProspects,
  isProspectPath,
  operatorOf,
  operatorKeys,
  parseProspect,
  present,
  prospectSignInUrl,
  type ProspectRow,
} from '../src/prospects.ts';

/** An AUTH binding that answers the operator check with `status` and `body`. */
function authAnswering(status: number, body: unknown) {
  const seen: Request[] = [];
  return {
    seen,
    env: {
      AUTH: {
        fetch: async (input: RequestInfo, init?: RequestInit) => {
          seen.push(new Request(input, init));
          return new Response(JSON.stringify(body), { status });
        },
      },
    } as unknown as Env,
  };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    return (error as HttpError).errorCode;
  }
  return null;
};

describe('a prospect crawl request', () => {
  it('reads the address, the site and the page cap', () => {
    expect(
      parseProspect({
        email: ' Dean@College.EDU ',
        site_url: 'www.college.edu/',
      })
    ).toEqual({
      email: 'dean@college.edu',
      siteUrl: 'https://www.college.edu',
      host: 'college.edu',
      maxPages: FREE_CRAWL_MAX_PAGES,
    });
    expect(
      parseProspect({
        email: 'a@b.edu',
        site_url: 'b.edu',
        max_pages: 25_000,
      }).maxPages
    ).toBe(25_000);
  });

  it('refuses a bad address, site or cap', () => {
    const fails = (body: unknown) => {
      try {
        parseProspect(body);
      } catch (error) {
        return (error as HttpError).errorCode;
      }
      return null;
    };
    expect(fails({ email: 'nope', site_url: 'b.edu' })).toBe('INVALID_EMAIL');
    expect(fails({ email: 'a@b.edu', site_url: 'localhost' })).toBe(
      'INVALID_SITE'
    );
    for (const max of [0, 1.5, PROSPECT_MAX_PAGES + 1, 'lots']) {
      expect(
        fails({ email: 'a@b.edu', site_url: 'b.edu', max_pages: max })
      ).toBe('INVALID_MAX_PAGES');
    }
  });

  it('owns only its own path', () => {
    expect(isProspectPath('/v1/prospects')).toBe(true);
    expect(isProspectPath('/v1/prospects/x')).toBe(false);
  });
});

describe('the operator check', () => {
  it('asks the auth Worker with the caller’s own credentials', async () => {
    const { env, seen } = authAnswering(200, { email: 'ops@example.com' });
    const request = new Request('https://app.test/v1/prospects', {
      headers: { cookie: 'session=1', 'x-other': 'no' },
    });
    expect(await operatorOf(request, env)).toBe('ops@example.com');
    expect(new URL(seen[0]!.url).pathname).toBe('/v1/admin/me');
    expect(seen[0]!.headers.get('cookie')).toBe('session=1');
    expect(seen[0]!.headers.get('x-other')).toBeNull();
  });

  it('refuses the signed out and anyone who is not an operator', async () => {
    const signedOut = new Request('https://app.test/v1/prospects');
    expect(await code(operatorOf(signedOut, authAnswering(200, {}).env))).toBe(
      'SIGN_IN_REQUIRED'
    );
    const withCookie = new Request('https://app.test/v1/prospects', {
      headers: { cookie: 's=1' },
    });
    expect(
      await code(
        operatorOf(
          withCookie,
          authAnswering(403, { message: 'platform administrators only' }).env
        )
      )
    ).toBe('FORBIDDEN');
    expect(await code(operatorOf(withCookie, authAnswering(401, {}).env))).toBe(
      'SIGN_IN_REQUIRED'
    );
    expect(await code(operatorOf(withCookie, {} as Env))).toBe(
      'AUTH_UNAVAILABLE'
    );
  });

  it('accepts a configured operator key without asking the auth Worker', async () => {
    const key = 'mpa_op_' + 'a'.repeat(64);
    const hash = await sha256Hex(key);
    const { env, seen } = authAnswering(200, { email: 'someone@example.com' });
    env.OPERATOR_KEYS = `${'0'.repeat(64)}=other@example.com, ${hash}=Hello@Example.com`;
    for (const headers of <Record<string, string>[]>[
      { authorization: `Bearer ${key}` },
      { 'x-operator-key': key },
    ]) {
      const request = new Request('https://app.test/v1/prospects', { headers });
      expect(await operatorOf(request, env)).toBe('hello@example.com');
    }
    expect(seen).toHaveLength(0);
    const wrong = new Request('https://app.test/v1/prospects', {
      headers: { authorization: `Bearer mpa_op_${'b'.repeat(64)}` },
    });
    expect(await code(operatorOf(wrong, env))).toBe('INVALID_KEY');
    const unset = new Request('https://app.test/v1/prospects', {
      headers: { 'x-operator-key': key },
    });
    expect(await code(operatorOf(unset, authAnswering(200, {}).env))).toBe(
      'INVALID_KEY'
    );
  });

  it('ignores malformed operator key entries', () => {
    const env = {
      OPERATOR_KEYS: `nothex=a@b.co,${'c'.repeat(64)}=not-an-email,,${'D'.repeat(64)}=ok@b.co`,
    } as Env;
    expect([...operatorKeys(env)]).toEqual([['d'.repeat(64), 'ok@b.co']]);
  });

  it('checks the operator before reading anything', async () => {
    const { env } = authAnswering(403, {});
    const request = new Request('https://app.test/v1/prospects', {
      method: 'POST',
      headers: { cookie: 's=1', 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.edu', site_url: 'b.edu' }),
    });
    // No HYPERDRIVE in env: reaching the database would throw something else.
    expect(await code(handleProspects(request, env))).toBe('FORBIDDEN');
  });
});

describe('the link the operator sends', () => {
  it('opens sign-in by e-mailed link, address filled in, back to the crawl', () => {
    const url = new URL(
      prospectSignInUrl(
        'https://app.test',
        'https://app.test/dashboard',
        'dean@college.edu',
        's1'
      )
    );
    expect(url.origin + url.pathname).toBe('https://app.test/sign-in');
    expect(url.searchParams.get('link')).toBe('1');
    expect(url.searchParams.get('email')).toBe('dean@college.edu');
    expect(url.searchParams.get('redirect')).toBe(
      'https://app.test/dashboard?welcome=free-crawl&site=s1'
    );
  });

  it('is on every listed prospect', () => {
    const row = {
      id: 'f1',
      email: 'dean@college.edu',
      site_url: 'https://college.edu',
      host: 'college.edu',
      tenant_id: 't1',
      site_id: 's1',
      crawl_id: 'c1',
      created_by: 'ops@example.com',
      created_at: '2026-12-17T00:00:00Z',
      expires_at: '2027-03-17T00:00:00Z',
      claimed_at: null,
      ready_sent_at: null,
      pdf_count: null,
      need_work_count: null,
      need_work_pages: null,
    } satisfies ProspectRow;
    const shown = present(row, {} as Env, 'https://app.test');
    expect(shown.signed_in_at).toBeNull();
    expect(shown.sign_in_url).toContain('email=dean%40college.edu');
  });

  it('reaches the operator, not the prospect, when the crawl ends', () => {
    const mail = operatorReadyMail(
      'ops@example.com',
      'dean@college.edu',
      'college.edu',
      { pdfs: 1234, needWork: 900, pages: 15_000 },
      'https://app.test/sign-in?link=1',
      'prod'
    );
    expect(mail.to).toEqual(['ops@example.com']);
    expect(mail.subject).toBe(
      'Prospect crawl of college.edu finished: 1,234 PDFs'
    );
    expect(mail.text).toContain('900 PDFs (15,000 pages) need work');
    expect(mail.text).toContain('https://app.test/sign-in?link=1');
  });
});
