import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/api.ts';
import { type BatchAnswer, runCrawl } from '../src/crawl.ts';
import {
  checkTurnstile,
  claimToken,
  claimUrl,
  corsHeaders,
  handleFreeCrawls,
  inviteMail,
  isDisposableEmail,
  isFreeCrawlPath,
  newToken,
  normalizeSite,
  parseFreeCrawl,
  readyMail,
  TURNSTILE_VERIFY_URL,
  verifyMail,
  verifyPage,
  verifyUrl,
  visitorKey,
} from '../src/freecrawl.ts';
import type { Env } from '../src/env.ts';
import { FREE_CRAWL_MAX_PAGES } from '../src/limits.ts';
import { SELF_SERVE, upgradeParams, upgradeTenantOf } from '../src/billing.ts';
import { isUuid } from '../src/keys.ts';

const KEK = 'a'.repeat(64);
const TENANT = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';

describe('the free crawl request', () => {
  it('keeps the site origin and counts the host without www', () => {
    expect(normalizeSite('www.Example.edu/about')).toEqual({
      origin: 'https://www.example.edu',
      host: 'example.edu',
    });
    expect(normalizeSite('http://library.example.edu:8080')).toEqual({
      origin: 'http://library.example.edu:8080',
      host: 'library.example.edu',
    });
  });

  it('refuses what is not a public site name', () => {
    for (const bad of [
      '',
      'localhost',
      '10.0.0.1',
      'https://[::1]/',
      'https://u:p@x.edu',
      42,
    ]) {
      expect(normalizeSite(bad)).toBeNull();
    }
  });

  it('checks the email and the consent, in the form’s own words', () => {
    const ok = parseFreeCrawl({
      site_url: 'example.edu',
      email: ' Web@Example.EDU ',
      consent: true,
      institution_type: 'Community college',
      turnstile_token: ' tok ',
    });
    expect(ok).toEqual({
      siteUrl: 'https://example.edu',
      host: 'example.edu',
      email: 'web@example.edu',
      institutionType: 'Community college',
      turnstileToken: 'tok',
    });
    const fails = (body: unknown) => {
      try {
        parseFreeCrawl(body);
      } catch (error) {
        return (error as HttpError).errorCode;
      }
      return null;
    };
    expect(fails({ site_url: 'x', email: 'a@b.edu', consent: true })).toBe(
      'INVALID_SITE'
    );
    expect(fails({ site_url: 'x.edu', email: 'nope', consent: true })).toBe(
      'INVALID_EMAIL'
    );
    expect(fails({ site_url: 'x.edu', email: 'a@b.edu', consent: 'yes' })).toBe(
      'CONSENT_REQUIRED'
    );
    expect(fails(null)).toBe('INVALID_SITE');
    expect(
      fails({ site_url: 'x.edu', email: 'me@mailinator.com', consent: true })
    ).toBe('DISPOSABLE_EMAIL');
  });

  it('refuses throwaway e-mail domains and the domains under them', () => {
    expect(isDisposableEmail('a@mailinator.com')).toBe(true);
    expect(isDisposableEmail('a@MAILINATOR.com')).toBe(true);
    expect(isDisposableEmail('a@inbox.mailinator.com')).toBe(true);
    expect(isDisposableEmail('a@guerrillamail.com')).toBe(true);
    expect(isDisposableEmail('web@example.edu')).toBe(false);
    expect(isDisposableEmail('someone@gmail.com')).toBe(false);
    expect(isDisposableEmail('a@com')).toBe(false);
  });

  it('is served on its public paths only', () => {
    expect(isFreeCrawlPath('/v1/public/free-crawls')).toBe(true);
    expect(isFreeCrawlPath('/v1/public/free-crawls/config')).toBe(true);
    expect(isFreeCrawlPath('/free-crawl/verify')).toBe(true);
    expect(isFreeCrawlPath('/v1/public/free-crawls/x')).toBe(false);
    expect(isFreeCrawlPath('/free-crawl/claim')).toBe(false);
  });

  it('crawls up to 10,000 pages', () => {
    expect(FREE_CRAWL_MAX_PAGES).toBe(10_000);
  });
});

describe('Turnstile', () => {
  const answer =
    (body: unknown, seen: FormData[] = []): typeof fetch =>
    async (url, init) => {
      expect(String(url)).toBe(TURNSTILE_VERIFY_URL);
      seen.push(init!.body as FormData);
      return new Response(JSON.stringify(body));
    };
  const env = { TURNSTILE_SECRET_KEY: 'secret', ENVIRONMENT: 'dev' };
  const code = async (p: Promise<void>) =>
    p.then(
      () => null,
      (e: HttpError) => e.errorCode
    );

  it('passes a token Cloudflare accepts, sending the secret and the visitor IP', async () => {
    const seen: FormData[] = [];
    await checkTurnstile(
      env,
      'tok',
      '203.0.113.9',
      answer({ success: true, action: 'free-crawl' }, seen)
    );
    expect(seen[0]!.get('secret')).toBe('secret');
    expect(seen[0]!.get('response')).toBe('tok');
    expect(seen[0]!.get('remoteip')).toBe('203.0.113.9');
  });

  it('refuses a missing, failed or other-page token', async () => {
    expect(
      await code(checkTurnstile(env, '', null, answer({ success: true })))
    ).toBe('TURNSTILE_FAILED');
    expect(
      await code(checkTurnstile(env, 't', null, answer({ success: false })))
    ).toBe('TURNSTILE_FAILED');
    expect(
      await code(
        checkTurnstile(
          env,
          't',
          null,
          answer({ success: true, action: 'login' })
        )
      )
    ).toBe('TURNSTILE_FAILED');
  });

  it('refuses free crawls on a deployed stage without a secret, skips the check locally', async () => {
    const never: typeof fetch = async () => {
      throw new Error('not called');
    };
    expect(
      await code(checkTurnstile({ ENVIRONMENT: 'staging' }, 't', null, never))
    ).toBe('FREE_CRAWLS_DISABLED');
    expect(
      await code(checkTurnstile({ ENVIRONMENT: 'local' }, '', null, never))
    ).toBeNull();
  });

  it('says so when Cloudflare cannot be reached', async () => {
    const down: typeof fetch = async () => {
      throw new Error('down');
    };
    expect(await code(checkTurnstile(env, 't', null, down))).toBe(
      'TURNSTILE_UNAVAILABLE'
    );
  });

  it('serves the site key to the form', async () => {
    const response = await handleFreeCrawls(
      new Request('https://app.example/v1/public/free-crawls/config', {
        headers: { origin: 'https://makepdfaccessible.com' },
      }),
      {
        TURNSTILE_SITE_KEY: '0x4AAA',
        MARKETING_ORIGINS: 'https://makepdfaccessible.com',
        ENVIRONMENT: 'prod',
      } as unknown as Env,
      {} as ExecutionContext
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'https://makepdfaccessible.com'
    );
    expect(await response.json()).toEqual({
      turnstile_site_key: '0x4AAA',
      max_pages: 10_000,
    });
  });
});

describe('the verification link', () => {
  it('is random, URL safe and 43 characters', () => {
    const a = newToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(a);
    expect(verifyUrl('https://app', a)).toBe(
      `https://app/free-crawl/verify?token=${a}`
    );
  });

  it('is e-mailed with what the crawl will do', () => {
    const mail = verifyMail(
      'web@example.edu',
      'example.edu',
      'https://app/v?token=t',
      'dev'
    );
    expect(mail.subject).toBe('[dev] Start your free PDF crawl of example.edu');
    expect(mail.text).toContain('up to 10,000 pages of your site');
    expect(mail.html).toContain('href="https://app/v?token=t"');
  });

  it('opens a page with a Start button, so a mail scanner starts nothing', () => {
    const html = verifyPage({
      kind: 'start',
      host: 'ex<ample>.edu',
      token: 'abc',
    });
    expect(html).toContain('<form method="post" action="/free-crawl/verify">');
    expect(html).toContain('name="token" value="abc"');
    expect(html).toContain('ex&#60;ample&#62;.edu');
    expect(html).not.toContain('<script');
  });

  it('answers a malformed token without touching the database', async () => {
    const response = await handleFreeCrawls(
      new Request('https://app.example/free-crawl/verify?token=nope'),
      { ENVIRONMENT: 'prod' } as unknown as Env,
      {} as ExecutionContext
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('content-security-policy')).toContain(
      "form-action 'self'"
    );
    expect(await response.text()).toContain('This link is not valid');
  });
});

describe('CORS', () => {
  const req = (origin?: string) =>
    new Request('https://app.example/v1/public/free-crawls', {
      headers: origin ? { origin } : {},
    });
  const env = {
    MARKETING_ORIGINS:
      'https://makepdfaccessible.com, https://www.makepdfaccessible.com',
    ENVIRONMENT: 'prod',
  };

  it('allows the marketing origins only', () => {
    expect(
      corsHeaders(req('https://makepdfaccessible.com'), env).get(
        'access-control-allow-origin'
      )
    ).toBe('https://makepdfaccessible.com');
    expect(
      corsHeaders(req('https://evil.example'), env).get(
        'access-control-allow-origin'
      )
    ).toBeNull();
    expect(
      corsHeaders(req('http://localhost:3000'), env).get(
        'access-control-allow-origin'
      )
    ).toBeNull();
  });

  it('allows localhost when running locally', () => {
    expect(
      corsHeaders(req('http://localhost:3000'), {
        MARKETING_ORIGINS: '',
        ENVIRONMENT: 'local',
      }).get('access-control-allow-origin')
    ).toBe('http://localhost:3000');
  });
});

describe('the claim token', () => {
  it('is the same for one free crawl, different for another, and URL safe', async () => {
    const env = { WEBHOOK_KEK: KEK };
    const a = await claimToken(env, 'one');
    expect(await claimToken(env, 'one')).toBe(a);
    expect(await claimToken(env, 'two')).not.toBe(a);
    expect(await claimToken({ WEBHOOK_KEK: 'b'.repeat(64) }, 'one')).not.toBe(
      a
    );
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(claimUrl('https://app.example', a)).toBe(
      `https://app.example/free-crawl/claim?token=${a}`
    );
  });

  it('needs a key', async () => {
    await expect(claimToken({}, 'one')).rejects.toMatchObject({
      errorCode: 'FREE_CRAWLS_DISABLED',
    });
  });

  it('counts visitors by a salted hash, never the address', async () => {
    const key = await visitorKey({ WEBHOOK_KEK: KEK }, '203.0.113.9');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain('203');
    expect(await visitorKey({ WEBHOOK_KEK: KEK }, '203.0.113.10')).not.toBe(
      key
    );
  });
});

describe('the e-mails', () => {
  it('invites the visitor to watch the crawl', () => {
    const mail = inviteMail(
      'web@example.edu',
      'example.edu',
      'https://app/x?token=t',
      'dev'
    );
    expect(mail.to).toEqual(['web@example.edu']);
    expect(mail.subject).toBe('[dev] We are crawling example.edu for PDFs');
    expect(mail.text).toContain('https://app/x?token=t');
    expect(mail.html).toContain('href="https://app/x?token=t"');
  });

  it('says what was found, and links to the claim or the dashboard', () => {
    const unclaimed = readyMail(
      'web@example.edu',
      'example.edu',
      { pdfs: 1234, needWork: 1, pages: 12 },
      { href: 'https://app/claim', claimed: false },
      'prod'
    );
    expect(unclaimed.subject).toBe(
      'Your PDF inventory of example.edu is ready'
    );
    expect(unclaimed.text).toContain(
      '1,234 PDFs found, and 1 PDF (12 pages) look'
    );
    expect(unclaimed.text).toContain('Create your free account');
    const claimed = readyMail(
      'web@example.edu',
      'example.edu',
      { pdfs: 0, needWork: 0, pages: 0 },
      { href: 'https://app/dashboard', claimed: true },
      'prod'
    );
    expect(claimed.text).toContain('found no PDFs');
    expect(claimed.html).toContain('Open your dashboard');
  });

  it('escapes what the visitor typed', () => {
    const mail = inviteMail(
      'a@b.edu',
      '<b>x</b>.edu',
      'https://app/"x',
      'prod'
    );
    expect(mail.html).not.toContain('<b>x</b>');
    expect(mail.html).toContain('&#34;x');
  });
});

describe('the ready step', () => {
  it('runs last, after triage and drift, and never fails the crawl', async () => {
    const names: string[] = [];
    const step = {
      do: (async (name: string, ...rest: unknown[]) => {
        names.push(name);
        return (rest[rest.length - 1] as () => Promise<unknown>)();
      }) as never,
    };
    const answer = (status: BatchAnswer['status']): BatchAnswer =>
      ({ status }) as BatchAnswer;
    const result = await runCrawl(step, {
      batch: async () => answer('completed'),
      announce: async () => 0,
      fail: async () => undefined,
      triage: async () =>
        ({
          items: 0,
          decided: 0,
          unchanged: 0,
          kept_staff: 0,
          next_after: null,
        }) as never,
      ready: async () => {
        throw new Error('mail down');
      },
    });
    expect(result.status).toBe('completed');
    expect(names.at(-1)).toBe('free crawl ready');
  });
});

describe('upgrading an existing tenant', () => {
  const plan = SELF_SERVE.starter!;
  const prices = {
    starter_monthly: 'price_base',
    starter_overage: 'price_over',
  };

  it('names the tenant and returns to the dashboard, without asking for an organization', () => {
    const params = upgradeParams(
      plan,
      'starter',
      'month',
      prices,
      TENANT,
      'https://app.example/settings/billing',
      null
    );
    expect(params.client_reference_id).toBe(TENANT);
    expect(params.metadata).toEqual({
      plan: 'starter',
      interval: 'month',
      tenant_id: TENANT,
    });
    expect(params.subscription_data.metadata.tenant_id).toBe(TENANT);
    expect(params.success_url).toBe(
      'https://app.example/settings/billing?upgrade=done'
    );
    expect(params.cancel_url).toBe(
      'https://app.example/settings/billing?upgrade=cancelled'
    );
    expect(params).not.toHaveProperty('custom_fields');
    expect(params).not.toHaveProperty('customer');
    expect(params.line_items).toEqual([
      { price: 'price_base', quantity: 1 },
      { price: 'price_over' },
    ]);
    expect(
      upgradeParams(
        plan,
        'starter',
        'month',
        prices,
        TENANT,
        'https://a/b',
        'cus_1'
      ).customer
    ).toBe('cus_1');
  });

  it('finds the named tenant in a completed session, and only a real id', () => {
    expect(upgradeTenantOf({ metadata: { tenant_id: TENANT } })).toBe(TENANT);
    expect(upgradeTenantOf({ client_reference_id: TENANT })).toBe(TENANT);
    expect(upgradeTenantOf({ metadata: { plan: 'starter' } })).toBeNull();
    expect(upgradeTenantOf({ metadata: { tenant_id: 'x; drop' } })).toBeNull();
    expect(isUuid(TENANT)).toBe(true);
  });
});
