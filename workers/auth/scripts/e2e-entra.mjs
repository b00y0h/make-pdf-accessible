#!/usr/bin/env node
// Signs in to the local auth Worker through a real Microsoft Entra test tenant, in a browser.
// Needs make local-sso running and scripts/seed-entra.mjs done (same .entra.env values, plus
// ENTRA_TEST_PASSWORD for the test users).
//
//   node scripts/e2e-entra.mjs open      user consent allowed: ada signs in over OIDC (and
//                                        accepts the consent prompt) and over SAML
//   node scripts/e2e-entra.mjs blocked   user consent blocked: grace's OIDC sign-in must stop
//                                        at "Need admin approval"
// HEADED=1 shows the browser; HEADED=1 TYPE_PASSWORD_MYSELF=1 leaves the password for you to
// type in it. Screenshots go to /tmp/mpa-entra-e2e.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = (() => {
  for (const name of ['playwright', '@playwright/test']) {
    try {
      return require(name);
    } catch {}
  }
  throw new Error(
    'Playwright is not installed: run pnpm install in workers/auth'
  );
})();

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = process.env.MPA_AUTH_URL ?? 'http://localhost:8788';
const SHOTS = '/tmp/mpa-entra-e2e';
const file = path.join(HERE, '.entra.env');
const env = {
  ...(fs.existsSync(file)
    ? Object.fromEntries(
        fs
          .readFileSync(file, 'utf8')
          .split('\n')
          .filter((l) => l.includes('=') && !l.startsWith('#'))
          .map((l) => [
            l.slice(0, l.indexOf('=')).trim(),
            l.slice(l.indexOf('=') + 1).trim(),
          ])
      )
    : {}),
  ...process.env,
};
const mode = process.argv[2] ?? 'open';
fs.mkdirSync(SHOTS, { recursive: true });
const failures = [];

async function signIn(browser, { user, providerId, label }) {
  const context = await browser.newContext();
  const page = await context.newPage();
  let step = 0;
  const shot = (tag) =>
    page
      .screenshot({ path: `${SHOTS}/${label}-${++step}-${tag}.png` })
      .catch(() => {});
  const start = await context.request.post(`${BASE}/api/auth/sign-in/sso`, {
    headers: { origin: BASE },
    data: { providerId, callbackURL: `${BASE}/account`, loginHint: user },
  });
  const { url } = await start.json();
  if (!url) throw new Error(`sign-in/sso: HTTP ${start.status()}`);
  await page.goto(url);
  const outcome = { consentPrompt: false, adminApproval: false };
  let passwordTries = 0;
  for (let i = 0; i < 20 && !page.url().startsWith(BASE); i++) {
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    await page.waitForTimeout(1500); // Microsoft's pages slide in; never go network-idle
    const text = (
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).replace(/\s+/g, ' ');
    await shot('ms');
    const visible = (sel) =>
      page
        .locator(sel)
        .first()
        .isVisible()
        .catch(() => false);
    if (await visible('input[name=loginfmt]:visible')) {
      await typeInto(page, 'input[name=loginfmt]:visible', user);
      await page.locator('input[type=submit]:visible').first().click();
    } else if (await visible('input[type=password]:visible')) {
      if (++passwordTries > 2) {
        throw new Error(
          'Microsoft did not accept the password; check ENTRA_TEST_PASSWORD'
        );
      }
      if (process.env.TYPE_PASSWORD_MYSELF) {
        console.log(`        type ${user}'s password in the browser window`);
        await page
          .locator('input[type=password]:visible')
          .first()
          .waitFor({ state: 'hidden', timeout: 180_000 });
        continue;
      }
      await typeInto(
        page,
        'input[type=password]:visible',
        env.ENTRA_TEST_PASSWORD
      );
      await page.locator('input[type=submit]:visible').first().click();
    } else if (
      /Need admin approval|needs permission to access resources/i.test(text)
    ) {
      outcome.adminApproval = true;
      break;
    } else if (/Permissions requested/i.test(text)) {
      outcome.consentPrompt = true;
      await page.getByRole('button', { name: /Accept/ }).click();
    } else if (/Stay signed in/i.test(text)) {
      await page
        .getByRole('button', { name: /^No$/ })
        .or(page.locator('#idBtn_Back'))
        .first()
        .click();
    } else if (/Skip for now|Ask later/i.test(text)) {
      await page
        .getByText(/Skip for now|Ask later/)
        .first()
        .click();
    } else if (/AADSTS\d+/.test(text)) {
      throw new Error(text.match(/AADSTS\d+[^.]*\./)?.[0] ?? 'Entra error');
    }
    await page.waitForTimeout(1500);
  }
  await page.waitForTimeout(1000);
  await shot('end');
  const session = await context.request.get(`${BASE}/v1/session`);
  outcome.session = session.ok() ? await session.json() : null;
  outcome.finalUrl = page.url();
  await context.close();
  return outcome;
}

/** Types like a person: Microsoft's page ignores values set without key events. */
async function typeInto(page, selector, value) {
  if (!value) throw new Error(`nothing to type into ${selector}`);
  const field = page.locator(selector).first();
  await field.click();
  await field.fill('');
  await field.pressSequentially(value, { delay: 25 });
  if ((await field.inputValue()) !== value) {
    throw new Error(`could not type into ${selector}`);
  }
}

async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(
      `  FAIL  ${name}\n        ${String(error.message).split('\n')[0]}`
    );
  }
}
function memberOfEntraTest(session) {
  const m = session?.memberships?.find((x) => x.slug === 'entra-test');
  if (!m)
    throw new Error(`no entra-test membership: ${JSON.stringify(session)}`);
  return m;
}

const browser = await chromium.launch({
  headless: !process.env.HEADED,
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
const domain = env.ENTRA_DOMAIN;
if (mode === 'open') {
  await check(
    'OIDC: ada signs in through Entra and joins as viewer',
    async () => {
      const r = await signIn(browser, {
        user: `ada@${domain}`,
        providerId: 'entra-open',
        label: 'oidc-ada',
      });
      console.log(`        consent prompt shown: ${r.consentPrompt}`);
      const m = memberOfEntraTest(r.session);
      if (m.role !== 'viewer') throw new Error(`role ${m.role}`);
    }
  );
  await check(
    'SAML: ada signs in through Entra (persistent NameID)',
    async () => {
      const r = await signIn(browser, {
        user: `ada@${domain}`,
        providerId: 'entra-saml',
        label: 'saml-ada',
      });
      memberOfEntraTest(r.session);
    }
  );
} else {
  await check(
    'Consent blocked: grace is stopped at "Need admin approval"',
    async () => {
      const r = await signIn(browser, {
        user: `grace@${domain}`,
        providerId: 'entra-open',
        label: 'oidc-grace',
      });
      if (!r.adminApproval)
        throw new Error(`no admin-approval page; ended at ${r.finalUrl}`);
      if (r.session) throw new Error('grace got a session');
    }
  );
}
await browser.close();
console.log(
  failures.length
    ? `\n${failures.length} failed; screenshots in ${SHOTS}`
    : `\nall Entra checks passed (screenshots in ${SHOTS})`
);
process.exit(failures.length ? 1 : 0);
