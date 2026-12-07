#!/usr/bin/env node
// End-to-end sign-in against the local Keycloak, in a real browser (Playwright, Chromium):
// SAML (State University) and OIDC (Northwind College) through the hosted sign-in page, the
// refusals that keep tenants apart, and the SSO requirement. Needs `make local-sso` running
// (auth Worker on :8788, Keycloak on :8180, campuses seeded).
//
//   make local-sso-e2e    (Playwright is a devDependency of workers/auth)
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
function loadChromium() {
  for (const name of ['playwright', '@playwright/test']) {
    try {
      return require(name).chromium;
    } catch {}
  }
  throw new Error(
    'Playwright is not installed: run pnpm install in workers/auth'
  );
}
const chromium = loadChromium();

const BASE = process.env.MPA_AUTH_URL ?? 'http://localhost:8788';
// The jobs API, which checks sessions through the auth Worker (skipped when not running).
const API = process.env.MPA_LOCAL_API ?? 'http://localhost:8787';
const apiUp = await fetch(`${API}/healthz`)
  .then((r) => r.ok)
  .catch(() => false);
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  FAIL  ${name}\n        ${error.message.split('\n')[0]}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function session(page) {
  return page.evaluate(async () => {
    const res = await fetch('/v1/session', { credentials: 'include' });
    return { status: res.status, body: await res.json() };
  });
}

/** Identifier-first sign-in through the hosted page, then the IdP's own login form. */
async function ssoSignIn(page, email, password) {
  await page.goto(`${BASE}/sign-in`);
  await page.getByLabel('Work e-mail').fill(email);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForURL(/localhost:8180/, { timeout: 15000 });
  await page.locator('#username').fill(email);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
}

// CHROMIUM_PATH: use an already-installed Chromium instead of Playwright's download.
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}
);
try {
  await check(
    'SAML: State University sign-in joins the tenant as viewer',
    async () => {
      const page = await (await browser.newContext()).newPage();
      await ssoSignIn(page, 'ada@stateu.test', 'campus-password-1');
      await page.waitForURL(`${BASE}/account`, { timeout: 15000 });
      const s = await session(page);
      assert(s.status === 200, `session HTTP ${s.status}`);
      const m = s.body.memberships.find((x) => x.name === 'State University');
      assert(
        m,
        `no State University membership: ${JSON.stringify(s.body.memberships)}`
      );
      assert(m.role === 'viewer', `role ${m.role}`);
      assert(
        s.body.memberships.length === 1,
        'SSO users get no personal workspace'
      );
      if (apiUp) {
        // Same cookie, another Worker: the jobs API asks the auth Worker who this is.
        const list = await page.context().request.get(`${API}/v1/jobs`);
        assert(
          list.status() === 200,
          `viewer GET /v1/jobs: HTTP ${list.status()}`
        );
        const upload = await page.context().request.post(`${API}/v1/jobs`, {
          headers: { 'content-type': 'application/pdf' },
          data: Buffer.from('%PDF-1.7\n%%EOF\n'),
        });
        assert(
          upload.status() === 403,
          `viewer upload: HTTP ${upload.status()}, expected 403`
        );
      }
    }
  );

  await check('SAML: a second sign-in reuses the same account', async () => {
    const page = await (await browser.newContext()).newPage();
    await ssoSignIn(page, 'ada@stateu.test', 'campus-password-1');
    await page.waitForURL(`${BASE}/account`, { timeout: 15000 });
    const s = await session(page);
    assert(s.body.memberships.length === 1, JSON.stringify(s.body.memberships));
  });

  await check(
    'SAML: an address outside the verified domains is refused',
    async () => {
      const page = await (await browser.newContext()).newPage();
      // eve@elsewhere.test signs in at State University's IdP, which vouches for her address;
      // State University has not verified elsewhere.test, so we refuse it.
      await page.goto(`${BASE}/sign-in`);
      await page.getByLabel('Work e-mail').fill('ada@stateu.test');
      await page.getByRole('button', { name: 'Continue' }).click();
      await page.waitForURL(/localhost:8180/, { timeout: 15000 });
      await page.locator('#username').fill('eve@elsewhere.test');
      await page.locator('#password').fill('campus-password-1');
      await page.locator('#kc-login').click();
      await page.waitForURL(/\/sign-in\?.*error=/, { timeout: 15000 });
      const s = await session(page);
      assert(s.status === 401, `expected no session, got ${s.status}`);
    }
  );

  await check(
    'OIDC: Northwind College sign-in joins the tenant as editor',
    async () => {
      const page = await (await browser.newContext()).newPage();
      await ssoSignIn(page, 'grace@northwind.test', 'campus-password-1');
      await page.waitForURL(`${BASE}/account`, { timeout: 15000 });
      const s = await session(page);
      const m = s.body.memberships.find((x) => x.name === 'Northwind College');
      assert(m && m.role === 'editor', JSON.stringify(s.body.memberships));
    }
  );

  await check(
    'SSO required: a password sign-up at stateu.test is refused',
    async () => {
      const res = await fetch(`${BASE}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE },
        body: JSON.stringify({
          email: 'mallory@stateu.test',
          password: 'long-enough-password',
          name: 'Mallory',
        }),
      });
      const body = await res.json();
      assert(res.status === 403, `HTTP ${res.status}`);
      assert(body.code === 'SSO_REQUIRED', JSON.stringify(body));
    }
  );

  await check(
    'Password: the demo owner signs in and owns three tenants',
    async () => {
      const page = await (await browser.newContext()).newPage();
      await page.goto(`${BASE}/sign-in`);
      await page.getByLabel('Work e-mail').fill('demo@example.com');
      await page.getByRole('button', { name: 'Continue' }).click();
      await page.getByLabel('Password').fill('demo-password-1');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL(`${BASE}/account`, { timeout: 15000 });
      const s = await session(page);
      const owned = s.body.memberships
        .filter((x) => x.role === 'owner')
        .map((x) => x.name);
      assert(owned.length >= 3, JSON.stringify(owned));
      if (apiUp) {
        const stateu = s.body.memberships.find(
          (x) => x.name === 'State University'
        );
        const pick = await page.context().request.get(`${API}/v1/jobs`, {
          headers: { 'x-tenant-id': stateu.tenantId },
        });
        assert(
          pick.status() === 200,
          `owner picks a tenant: HTTP ${pick.status()}`
        );
        const other = await page.context().request.get(`${API}/v1/jobs`, {
          headers: { 'x-tenant-id': '00000000-0000-4000-8000-0000000000ff' },
        });
        assert(
          other.status() === 403,
          `not a member: HTTP ${other.status()}, expected 403`
        );
      }
    }
  );
} finally {
  await browser.close();
}

if (failures.length) {
  console.log(`\n${failures.length} sign-in check(s) failed`);
  process.exit(1);
}
console.log(
  `\nall sign-in checks passed${apiUp ? '' : ` (jobs API at ${API} not running: its checks skipped)`}`
);
