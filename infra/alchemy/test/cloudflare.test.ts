import { describe, expect, it } from 'vitest';
import { ENVIRONMENTS } from '../src/config.ts';
import {
  headersFile,
  securityHeaders,
} from '../src/constructs/security-headers.ts';
import { offlineCloudflareResponse } from '../src/offline-cloudflare.ts';
import { marketingCsp, marketingDomain } from '../src/platform/marketing.ts';
import { expireAfterDays, incomingCors } from '../src/platform/r2.ts';

const api = (path: string) =>
  new URL(`https://api.cloudflare.com/client/v4${path}`);

describe('offline Cloudflare API', () => {
  it('answers list calls with an empty page', async () => {
    const response = offlineCloudflareResponse(
      'GET',
      api('/accounts/abc/r2/buckets')
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, result: [] });
    const zones = offlineCloudflareResponse(
      'GET',
      api('/zones?name=makepdfaccessible.com')
    );
    expect(await zones.json()).toMatchObject({ success: true, result: [] });
  });

  it('answers reads of one object with not found', async () => {
    const response = offlineCloudflareResponse(
      'GET',
      api('/accounts/abc/r2/buckets/pdf-accessibility-dev-incoming')
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ success: false });
  });

  it('finds a Secrets Store secret searched for by name, so lookups bind offline', async () => {
    const response = offlineCloudflareResponse(
      'GET',
      api(
        '/accounts/abc/secrets_store/stores/s1/secrets?search=pdf-accessibility-dev-pipeline-roles-anywhere-cert&order=name'
      )
    );
    expect(await response.json()).toMatchObject({
      success: true,
      result: [
        {
          name: 'pdf-accessibility-dev-pipeline-roles-anywhere-cert',
          store_id: 's1',
          status: 'active',
        },
      ],
    });
  });

  it('refuses every write, so an offline run can never change anything', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const response = offlineCloudflareResponse(
        method,
        api('/accounts/abc/r2/buckets')
      );
      expect(response.status).toBe(405);
    }
  });
});

describe('marketing Worker (Deployment Spec 11)', () => {
  it('sends the headers the CloudFront response headers policy sent', () => {
    const names = securityHeaders("default-src 'self'").map(([name]) => name);
    expect(names).toEqual([
      'X-Content-Type-Options',
      'X-Frame-Options',
      'Referrer-Policy',
      'Strict-Transport-Security',
      'Content-Security-Policy',
      'X-XSS-Protection',
      'Permissions-Policy',
      'Cross-Origin-Opener-Policy',
    ]);
  });

  it("writes them as a _headers rule for every path, with the environment's API in the CSP", () => {
    const file = headersFile(marketingCsp(ENVIRONMENTS.staging));
    const lines = file.split('\n');
    expect(lines[0]).toBe('/*');
    expect(file).toContain(
      '  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload'
    );
    expect(file).toContain(
      "connect-src 'self' https://pdf-accessibility-staging-api.pdf-accessible-nonprod.workers.dev " +
        'https://pdf-accessibility-staging-public.8bdf17844823b3a670768deba26d5021.r2.cloudflarestorage.com ' +
        'https://pdf-accessibility-staging-pipeline.pdf-accessible-nonprod.workers.dev'
    );
    expect(headersFile(marketingCsp(ENVIRONMENTS.prod))).toContain(
      "connect-src 'self' https://api.makepdfaccessible.com " +
        'https://pdf-accessibility-prod-public.d752af9db393a2e9fac43f60af3edcf8.r2.cloudflarestorage.com ' +
        // The free report starts its crawl on the app.
        'https://app.makepdfaccessible.com ' +
        'https://cloudflareinsights.com'
    );
    // Cloudflare Web Analytics runs in prod only.
    expect(headersFile(marketingCsp(ENVIRONMENTS.prod))).toContain(
      "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://static.cloudflareinsights.com"
    );
    expect(file).not.toContain('cloudflareinsights');
    // The free report's Turnstile widget, everywhere.
    expect(file).toContain(
      "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com;"
    );
    expect(file).toMatch(
      /frame-src [^;]*https:\/\/challenges\.cloudflare\.com/
    );
    expect(file).toContain(
      '/_next/static/*\n  Cache-Control: public, max-age=31536000, immutable'
    );
    // _headers values must be single-line.
    for (const line of lines.filter((l) => l.startsWith('  ')))
      expect(line).toMatch(/^ {2}[\w-]+: \S/);
  });

  it('serves the apex in prod and redirects www to it', () => {
    expect(marketingDomain(ENVIRONMENTS.prod)).toEqual({
      name: 'makepdfaccessible.com',
      redirects: ['www.makepdfaccessible.com'],
      zoneName: 'makepdfaccessible.com',
    });
  });

  it('has no custom domain in the nonprod account, whose Workers cannot use the prod zone', () => {
    expect(marketingDomain(ENVIRONMENTS.dev)).toBeUndefined();
    expect(marketingDomain(ENVIRONMENTS.staging)).toBeUndefined();
  });
});

describe('R2 buckets', () => {
  it('expires working files after the given number of days', () => {
    const [rule] = expireAfterDays(7);
    expect(rule?.deleteObjectsTransition?.condition).toEqual({
      type: 'Age',
      maxAge: 7 * 86400,
    });
    expect(rule?.prefix).toBe('');
  });

  it("lets only the environment's dashboard upload to incoming", () => {
    const [rule] = incomingCors(ENVIRONMENTS.dev);
    expect(rule?.allowedOrigins).toEqual([
      'https://dashboard-dev.makepdfaccessible.com',
    ]);
    expect(rule?.allowedMethods).toEqual(['PUT', 'HEAD']);
  });
});
