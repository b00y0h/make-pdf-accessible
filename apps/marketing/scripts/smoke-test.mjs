#!/usr/bin/env node
// Post-deploy smoke test for the marketing site (ADR-0009, docs/ADR-COMPLETION-PLAN.md section 7).
//
//   SITE_URL=https://makepdfaccessible.com \
//   EXPECT_WWW_REDIRECT=www.makepdfaccessible.com \
//   node scripts/smoke-test.mjs
//
// Checks, without following redirects:
// - /, /pricing/ and /free-report/ return 200;
// - / sends strict-transport-security, content-security-policy and x-frame-options: DENY;
// - a random /smoke-missing-<id>/ returns 404;
// - when EXPECT_WWW_REDIRECT names a host, https://<host>/pricing/ returns 301 with location
//   https://<apex>/pricing/, where <apex> is SITE_URL's host. The www redirect keeps the path as
//   it is: Alchemy's Worker redirect rule (domain.redirects) has no trailing-slash option, so
//   https://<host>/pricing goes to https://<apex>/pricing, whose own redirect adds the slash.
// Exits 1 if any check fails, 2 if SITE_URL is missing. SMOKE_WWW_BASE_URL replaces
// https://<host> for the redirect request; it exists for the unit tests, never set it in CI.
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const PAGES = ['/', '/pricing/', '/free-report/'];
const DEFAULT_TIMEOUT_MS = 15_000;

async function get(url, timeoutMs) {
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  await response.body?.cancel();
  return response;
}

/**
 * Runs every check and collects the results; never throws for a failed check.
 * @param {object} options
 * @param {string} options.siteUrl Base URL of the deployed site, e.g. https://makepdfaccessible.com
 * @param {string} [options.expectWwwRedirect] Host expected to 301 to the apex, or empty to skip
 * @param {string} [options.wwwBaseUrl] Overrides https://<expectWwwRedirect> (tests only)
 * @param {number} [options.timeoutMs] Per-request timeout
 * @returns {Promise<{passes: string[], failures: string[]}>}
 */
export async function runSmokeChecks({
  siteUrl,
  expectWwwRedirect = '',
  wwwBaseUrl = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const base = siteUrl.replace(/\/+$/, '');
  const passes = [];
  const failures = [];
  const expect = (ok, message) => (ok ? passes : failures).push(message);

  async function status(label, url, wanted) {
    try {
      const response = await get(url, timeoutMs);
      expect(
        response.status === wanted,
        `${label} -> ${response.status} (expected ${wanted})`
      );
      return response;
    } catch (error) {
      failures.push(`${label} -> request failed: ${error.message}`);
      return null;
    }
  }

  for (const path of PAGES) {
    const response = await status(path, `${base}${path}`, 200);
    if (path !== '/' || !response) continue;
    for (const header of [
      'strict-transport-security',
      'content-security-policy',
    ]) {
      expect(
        response.headers.has(header),
        `/ ${header}: ${response.headers.has(header) ? 'present' : 'missing'}`
      );
    }
    const frame = response.headers.get('x-frame-options');
    expect(
      frame?.trim().toUpperCase() === 'DENY',
      `/ x-frame-options: ${frame ?? 'missing'} (expected DENY)`
    );
  }

  const missing = `/smoke-missing-${randomUUID().replaceAll('-', '').slice(0, 12)}/`;
  await status(missing, `${base}${missing}`, 404);

  if (expectWwwRedirect) {
    const apex = new URL(base).host;
    const from = `${(wwwBaseUrl || `https://${expectWwwRedirect}`).replace(/\/+$/, '')}/pricing/`;
    const wanted = `https://${apex}/pricing/`;
    const response = await status(
      `www redirect https://${expectWwwRedirect}/pricing/`,
      from,
      301
    );
    if (response) {
      const location = response.headers.get('location');
      expect(
        location === wanted,
        `www redirect location: ${location ?? 'missing'} (expected ${wanted})`
      );
    }
  }

  return { passes, failures };
}

async function main() {
  const siteUrl = process.env.SITE_URL;
  if (!siteUrl) {
    console.error(
      'SITE_URL is required, e.g. SITE_URL=https://makepdfaccessible.com'
    );
    process.exit(2);
  }
  const { passes, failures } = await runSmokeChecks({
    siteUrl,
    expectWwwRedirect: process.env.EXPECT_WWW_REDIRECT ?? '',
    wwwBaseUrl: process.env.SMOKE_WWW_BASE_URL ?? '',
  });
  for (const line of passes) console.log(`ok   ${line}`);
  for (const line of failures) console.error(`FAIL ${line}`);
  if (failures.length > 0) {
    console.error(`\n${failures.length} smoke check(s) failed for ${siteUrl}`);
    console.error(
      'Headers come from the _headers file the Worker serves (src/constructs/security-headers.ts); ' +
        'the 404 page comes from its 404-page handling, and the www redirect from the Alchemy ' +
        'redirect rule (infra/alchemy/src/platform/marketing.ts).'
    );
    process.exit(1);
  }
  console.log(`\nAll ${passes.length} smoke checks passed for ${siteUrl}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
