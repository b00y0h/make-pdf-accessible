import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { session, setOption } from './helpers.mjs';

// One-click connect against the fake API (the e2e helper plugin answers https://api.e2e.test in
// process). The service's connect page is played here: it sends the browser straight back to
// WordPress with a code, as it does after the person approves.
test.describe.configure({ mode: 'serial' });
// Each test logs in and waits for the welcome screen's scan.
test.setTimeout(150_000);

const API = 'https://api.e2e.test';
const SETTINGS =
  '/wp-admin/options-general.php?page=make-pdf-accessible-settings';
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
let visitor;

test.beforeAll(async ({ baseURL }) => {
  visitor = await session(baseURL);
  await setOption(visitor, 'make_pdf_accessible_api_base', API);
  await setOption(visitor, 'make_pdf_accessible_api_key', '');
  await setOption(visitor, 'make_pdf_accessible_webhook_secret', '');
  await visitor.get('/?e2e_api_log=clear');
});

test.afterAll(async () => {
  await setOption(visitor, 'make_pdf_accessible_api_key', '');
  await setOption(visitor, 'make_pdf_accessible_webhook_secret', '');
  await setOption(visitor, 'make_pdf_accessible_api_base', '');
  await visitor.dispose();
});

/** Logs in, keeps the run hermetic, and plays the connect page with `answer`. */
async function start(page, baseURL, answer) {
  const site = new URL(baseURL).host;
  const seen = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.host === site) return route.continue();
    if (url.origin === API && url.pathname === '/connect/wordpress') {
      seen.push(url);
      const back = new URL(url.searchParams.get('return_url'));
      for (const [k, v] of Object.entries(answer)) back.searchParams.set(k, v);
      back.searchParams.set('state', url.searchParams.get('state'));
      return route.fulfill({
        status: 303,
        headers: { location: back.toString() },
      });
    }
    return route.abort();
  });
  await page.goto(
    `/wp-login.php?redirect_to=${encodeURIComponent(baseURL + SETTINGS)}`
  );
  await page.fill('#user_login', 'admin');
  await page.fill('#user_pass', 'password');
  await Promise.all([
    page.waitForURL(/make-pdf-accessible-settings/),
    page.click('#wp-submit'),
  ]);
  await expect(page.locator('#mpa-scan')).toHaveAttribute('data-scanned', '1', {
    timeout: 60_000,
  });
  return seen;
}

async function expectNoViolations(page) {
  const results = await new AxeBuilder({ page })
    .include('#wpbody-content .wrap')
    .withTags(WCAG_TAGS)
    .analyze();
  expect(
    results.violations.map(
      (v) =>
        `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`
    )
  ).toEqual([]);
}

test('a cancelled connect changes nothing', async ({ page, baseURL }) => {
  await start(page, baseURL, { error: 'access_denied' });
  await page.click('text=Create account and connect this site');
  await page.waitForURL(/connect=cancelled/);
  await expect(page.locator('.notice-error')).toContainText(
    'Connecting was cancelled'
  );
  await expect(
    page.locator('text=Create account and connect this site')
  ).toBeVisible();
});

test('one click connects: sign-up, approve, setup, then the connected home', async ({
  page,
  baseURL,
}) => {
  const seen = await start(page, baseURL, { code: 'e2e-code' });
  await expect(page.locator('#mpa-email')).toHaveValue(/@/);
  await page.fill('#mpa-email', 'webmaster@e2e.test');
  await page.click('text=Create account and connect this site');

  // What the site asked the service for.
  await page.waitForURL(/step=setup/);
  const asked = seen[0].searchParams;
  expect(asked.get('mode')).toBe('signup');
  expect(asked.get('email')).toBe('webmaster@e2e.test');
  expect(asked.get('site_url')).toBe(`${baseURL}/`);
  expect(asked.get('webhook_url')).toContain(
    '/wp-json/make-pdf-accessible/v1/webhook'
  );
  expect(asked.get('code_challenge_method')).toBe('S256');

  // The code was traded with the verifier that matches that challenge.
  const log = await (await visitor.get('/?e2e_api_log=1')).json();
  const token = log.find((c) => c.path === '/v1/connect/token');
  const verifier = JSON.parse(token.body).code_verifier;
  expect(createHash('sha256').update(verifier).digest('base64url')).toBe(
    asked.get('code_challenge')
  );
  expect(token.auth).toBe('');

  await expect(page.locator('.mpa-success')).toContainText('Connected.');
  await expect(page.locator('.mpa-success')).toContainText(
    'Connector key and webhook were saved'
  );
  await expectNoViolations(page);

  // Send nothing yet: setup only saves the choices.
  for (const box of await page
    .locator('input[name="ids[]"]:not([disabled])')
    .all())
    await box.uncheck();
  await page.check('input[name="policy"][value="draft_html"]');
  await expect(page.locator('#mpa-setup-submit')).toHaveText('Finish setup');
  await page.click('#mpa-setup-submit');
  await page.waitForURL(/setup=done/);

  await expect(page.locator('.mpa-home-head')).toContainText(
    'Connected as E2E site'
  );
  await expect(page.locator('.mpa-pairs').first()).toContainText(
    'Make a draft page to review'
  );
  await expect(page.locator('.mpa-card').first()).toContainText('Free plan');
  await expectNoViolations(page);

  // From now on the screen opens on the connected home.
  await page.goto(SETTINGS + '&step=');
  await expect(page.locator('#mpa-scan')).toHaveCount(0);
});

test('disconnect revokes the key and returns to the welcome screen', async ({
  page,
  baseURL,
}) => {
  await setOption(visitor, 'make_pdf_accessible_api_key', 'mpa_conn_e2e');
  await page.goto(
    `/wp-login.php?redirect_to=${encodeURIComponent(baseURL + SETTINGS)}`
  );
  await page.fill('#user_login', 'admin');
  await page.fill('#user_pass', 'password');
  await Promise.all([
    page.waitForURL(/make-pdf-accessible-settings/),
    page.click('#wp-submit'),
  ]);
  await page.click('summary:has-text("Connection details")');
  await page.click('text=Disconnect this site');
  await page.waitForURL(/disconnected=1/);
  await expect(page.locator('.notice-success')).toContainText('disconnected');
  await expect(
    page.locator('text=Create account and connect this site')
  ).toBeVisible();
  const log = await (await visitor.get('/?e2e_api_log=1')).json();
  expect(log.some((c) => c.path === '/v1/connectors/me/revoke')).toBe(true);
});
