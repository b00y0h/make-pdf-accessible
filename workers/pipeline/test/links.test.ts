import { describe, expect, it } from 'vitest';
import { outputFile } from '../src/api.ts';
import {
  HTML_PAGE_CSP,
  REFRESH_SECONDS,
  isLinkPath,
  linkFormat,
  linkProfile,
  matchLinkRoute,
  statusPage,
} from '../src/links.ts';

const TENANT = '00000000-0000-4000-8000-000000000001';
const SHA = 'a'.repeat(64);

describe('link routes', () => {
  it('reads a tenant id and a sha256', () => {
    expect(matchLinkRoute(`/v1/links/${TENANT}/${SHA}`)).toEqual({
      tenantId: TENANT,
      sha256: SHA,
    });
    expect(
      matchLinkRoute(`/v1/links/${TENANT.toUpperCase()}/${SHA.toUpperCase()}/`)
    ).toEqual({
      tenantId: TENANT,
      sha256: SHA,
    });
  });

  it('refuses anything else', () => {
    expect(matchLinkRoute(`/v1/links/acme/${SHA}`)).toBeNull();
    expect(matchLinkRoute(`/v1/links/${TENANT}/${SHA.slice(1)}`)).toBeNull();
    expect(matchLinkRoute(`/v1/links/${TENANT}/${SHA}/extra`)).toBeNull();
    expect(isLinkPath('/v1/links/x')).toBe(true);
    expect(isLinkPath('/v1/jobs')).toBe(false);
  });
});

describe('status page', () => {
  it('is an accessible page that checks again no faster than every 10 s', () => {
    const html = statusPage('preparing', 'https://example.edu/a.pdf');
    expect(REFRESH_SECONDS).toBeGreaterThanOrEqual(10);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain(`content="${REFRESH_SECONDS}"`);
    expect(html).toContain('role="status"');
    expect(html).toContain('<h1>Preparing the accessible version</h1>');
    expect(html).toContain('href="https://example.edu/a.pdf"');
  });

  it('escapes the source address and refreshes only while preparing', () => {
    const html = statusPage(
      'failed',
      'https://example.edu/"><script>x</script>'
    );
    expect(html).not.toContain('<script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
    expect(html).not.toContain('http-equiv="refresh"');
    expect(statusPage('not_found')).not.toContain('Open the original');
  });
});

describe('which version a link serves', () => {
  it('serves the HTML page for documents triaged convert_html', () => {
    expect(linkProfile('convert_html')).toBe('html_first');
    expect(outputFile(linkProfile('convert_html'))).toBe('output.html');
    for (const decision of [null, 'remediate_pdf', 'review', 'keep_as_is'])
      expect(outputFile(linkProfile(decision))).toBe('output.pdf');
  });

  it('gives the tagged PDF on ?format=pdf', () => {
    expect(linkFormat(new URL('https://x.test/v1/links/a/b?format=pdf'))).toBe(
      'pdf'
    );
    expect(linkFormat(new URL('https://x.test/v1/links/a/b'))).toBe('auto');
    expect(linkFormat(new URL('https://x.test/v1/links/a/b?format=x'))).toBe(
      'auto'
    );
  });

  it('serves HTML pages that can run nothing', () => {
    expect(HTML_PAGE_CSP).toContain("default-src 'none'");
    expect(HTML_PAGE_CSP).not.toContain('script-src');
  });
});
