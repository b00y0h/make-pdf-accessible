import { createHmac } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { session, setOption } from './helpers.mjs';

// Publish-back against a fake API (the e2e helper plugin answers https://api.e2e.test in
// process). Named to run after the inventory specs, whose counts it would otherwise change.
test.describe.configure({ mode: 'serial' });

const SECRET = 'whsec_e2e_secret';
let admin;
let visitor;

test.beforeAll(async ({ baseURL }) => {
  admin = await session(baseURL, 'admin', 'password');
  visitor = await session(baseURL);
  await setOption(
    visitor,
    'make_pdf_accessible_api_base',
    'https://api.e2e.test'
  );
  await setOption(visitor, 'make_pdf_accessible_api_key', 'mpa_conn_e2e');
  await setOption(visitor, 'make_pdf_accessible_webhook_secret', SECRET);
  await setOption(visitor, 'make_pdf_accessible_redirect', '1');
  await visitor.get('/?e2e_api_log=clear');
});

test.afterAll(async () => {
  await Promise.all([admin.dispose(), visitor.dispose()]);
});

async function upload(name) {
  return (await visitor.get(`/?e2e_upload_pdf=${name}`)).json();
}

async function state(id) {
  return (await visitor.get(`/?e2e_attachment=${id}`)).json();
}

async function apiLog() {
  return (await visitor.get('/?e2e_api_log=1')).json();
}

/** Choose "Make accessible" in the Media Library list, as a person would. */
async function makeAccessible(page, id) {
  await page.goto('/wp-admin/upload.php?mode=list');
  const row = page.locator(`#post-${id}`);
  const button = row.locator('.column-make_pdf_accessible a.button');
  // On failure, say what the row holds and whether the column is shown.
  const seen = await row.evaluate((tr) => {
    const td = tr.querySelector('.column-make_pdf_accessible');
    return {
      column: td ? getComputedStyle(td).display : 'missing',
      viewport: window.innerWidth,
      cells: [...tr.children].map(
        (c) => `${c.className}: ${getComputedStyle(c).display}`
      ),
      html: td ? td.innerHTML.slice(0, 300) : '',
    };
  });
  await expect(button, JSON.stringify(seen)).toBeVisible({ timeout: 10_000 });
  await button.click();
  await expect(page.locator('.notice-success')).toContainText('Sent 1 PDF');
}

async function logIn(page) {
  await page.goto('/wp-login.php');
  await page.fill('#user_login', 'admin');
  await page.fill('#user_pass', 'password');
  await page.click('#wp-submit');
  await page.waitForURL(/wp-admin/);
}

test('the settings page says whether the connector key works', async () => {
  const html = await (
    await admin.get(
      '/wp-admin/options-general.php?page=make-pdf-accessible-settings&settings-updated=true'
    )
  ).text();
  expect(html).toContain('Connected as E2E site.');
  expect(html).toContain('/wp-json/make-pdf-accessible/v1/webhook');
});

test('replace the PDF: the tagged file takes its address, the original is kept', async ({
  page,
}) => {
  await setOption(visitor, 'make_pdf_accessible_publish_policy', 'replace_pdf');
  const pdf = await upload('e2e-replace');
  await logIn(page);
  await makeAccessible(page, pdf.id);

  const sent = (await apiLog()).find((c) => c.path === '/v1/jobs');
  expect(sent.query).toContain('profile=pdf_ua1_standard');
  expect(sent.auth).toBe('Bearer mpa_conn_e2e');
  expect(sent.body).toBeGreaterThan(100);
  expect((await state(pdf.id)).status).toBe('queued');

  await visitor.get(`/?e2e_complete=${pdf.id}`);
  const done = await state(pdf.id);
  expect(done.status, done.error).toBe('published');
  const served = await visitor.get(pdf.url);
  expect(await served.text()).toContain('E2E-TAGGED-PDF');
  const original = await visitor.get(
    pdf.url.replace(/\.pdf$/, '-original.pdf')
  );
  expect(original.status()).toBe(200);
  expect(await original.text()).not.toContain('E2E-TAGGED-PDF');

  const recorded = (await apiLog()).find((c) => c.path === '/v1/publications');
  expect(JSON.parse(recorded.body)).toMatchObject({
    job_id: '00000000-0000-4000-8000-0000000000a1',
    kind: 'replace_pdf',
    target_url: pdf.url,
    target_ref: `attachment:${pdf.id}`,
  });
});

test('make a page: a draft first, then a 301 from the PDF once it is published', async ({
  page,
}) => {
  await visitor.get('/?e2e_api_log=clear');
  await setOption(visitor, 'make_pdf_accessible_publish_policy', 'draft_html');
  const pdf = await upload('e2e-handbook');
  await logIn(page);
  await makeAccessible(page, pdf.id);
  expect((await apiLog())[0].query).toContain('profile=html_first');

  await visitor.get(`/?e2e_complete=${pdf.id}`);
  const draft = await state(pdf.id);
  expect(draft.status, draft.error).toBe('draft_ready');
  expect(draft.page_status).toBe('draft');
  expect(draft.page_content).toContain('E2E-HTML-BODY');
  expect(draft.page_content).not.toContain('alert');
  const originalName = pdf.url
    .split('/')
    .pop()
    .replace(/\.pdf$/, '-original.pdf');
  expect(draft.page_content).toContain(originalName);
  // Until the page is published, the PDF stays where it was.
  expect((await visitor.get(pdf.url, { maxRedirects: 0 })).status()).toBe(200);

  const published = await (
    await visitor.get(`/?e2e_publish=${draft.page}`)
  ).json();
  // The page has its own address, not the front page's.
  expect(published.url).toContain('e2e-handbook');
  // Playground answers a missing static file itself, so ask WordPress to handle the
  // old address the way Apache or nginx would hand it over (see the e2e mu-plugin).
  const oldPath = new URL(pdf.url).pathname;
  const moved = await visitor.get(
    `/?e2e_as_path=${encodeURIComponent(oldPath)}`,
    { maxRedirects: 0 }
  );
  expect(moved.status()).toBe(301);
  expect(moved.headers().location).toBe(published.url);
  const pageHtml = await (await visitor.get(published.url)).text();
  expect(pageHtml).toContain('E2E-HTML-BODY');
  const original = await visitor.get(
    pdf.url.replace(/\.pdf$/, '-original.pdf')
  );
  expect(original.status()).toBe(200);

  const after = await state(pdf.id);
  expect(after.status).toBe('published');
  const recorded = (await apiLog()).find((c) => c.path === '/v1/publications');
  expect(JSON.parse(recorded.body)).toMatchObject({
    job_id: '00000000-0000-4000-8000-0000000000b2',
    kind: 'html_page',
    target_url: published.url,
    redirect_from_url: pdf.url,
  });
});

test('the webhook accepts only signed, fresh requests', async () => {
  const body = JSON.stringify({
    id: 'evt',
    type: 'job.completed',
    data: { job: { id: '00000000-0000-4000-8000-0000000000ff' } },
  });
  const sign = (t) =>
    `t=${t}, v1=${createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex')}`;
  const send = (signature) =>
    visitor.post('/wp-json/make-pdf-accessible/v1/webhook', {
      headers: {
        'content-type': 'application/json',
        'x-mpa-signature': signature,
      },
      data: body,
    });
  const now = Math.floor(Date.now() / 1000);
  expect((await send(sign(now))).status()).toBe(200);
  expect((await send(sign(now - 600))).status()).toBe(401);
  expect((await send('t=1, v1=00')).status()).toBe(401);
});

test('the Media Library filters to PDFs and shows each one’s status', async ({
  page,
}) => {
  await logIn(page);
  await page.goto('/wp-admin/upload.php?mode=list');
  await page
    .locator('#attachment-filter')
    .selectOption('post_mime_type:application/pdf');
  await page.locator('#post-query-submit').click();
  await expect(page).toHaveURL(
    /attachment-filter=post_mime_type%3Aapplication%2Fpdf/
  );
  const rows = page.locator('#the-list tr');
  await expect(rows.first().locator('.filename')).toBeVisible();
  for (const name of await rows.locator('.filename').allInnerTexts()) {
    expect(name).toMatch(/\.pdf\s*$/);
  }
  await expect(page.locator('thead th.column-make_pdf_accessible')).toHaveText(
    'Accessibility'
  );
});

test('selected PDFs are sent from the button that appears in the list view', async ({
  page,
}) => {
  await visitor.get('/?e2e_api_log=clear');
  await setOption(visitor, 'make_pdf_accessible_publish_policy', 'replace_pdf');
  const first = await upload('e2e-selected-one');
  const second = await upload('e2e-selected-two');
  await logIn(page);
  await page.goto('/wp-admin/upload.php?mode=list');
  const button = page.locator('#posts-filter .make-pdf-accessible-selected');
  await expect(button).toBeHidden();
  await page.locator(`#cb-select-${first.id}`).check();
  await page.locator(`#cb-select-${second.id}`).check();
  await expect(button).toHaveText('Make 2 selected PDFs accessible');
  await button.click();
  await expect(page.locator('.notice-success')).toContainText('Sent 2 PDF');
  // Sent during the request, not left to WP-Cron.
  expect((await apiLog()).filter((c) => c.path === '/v1/jobs')).toHaveLength(2);
  expect((await state(first.id)).status).toBe('queued');
});

test('the file’s edit screen has a button that sends it and comes back', async ({
  page,
}) => {
  await visitor.get('/?e2e_api_log=clear');
  // An earlier spec turns on Auto-Process, which queues uploads; this one starts unsent.
  await setOption(visitor, 'make_pdf_accessible_auto_process', '0');
  const pdf = await upload('e2e-edit-screen');
  await logIn(page);
  await page.goto(`/wp-admin/post.php?post=${pdf.id}&action=edit`);
  await expect(page.getByText('Not sent yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Make accessible' }).click();
  await expect(page).toHaveURL(
    new RegExp(`post\\.php\\?post=${pdf.id}&action=edit`)
  );
  await expect(page.locator('.notice-success')).toContainText('Sent 1 PDF');
  await expect(page.getByText('Waiting to be sent')).toBeVisible();
});

test('the grid view’s Bulk select offers a Make accessible button', async ({
  page,
}) => {
  await visitor.get('/?e2e_api_log=clear');
  const pdf = await upload('e2e-grid');
  await logIn(page);
  await page.goto('/wp-admin/upload.php?mode=grid');
  await page.locator('.select-mode-toggle-button').click();
  const button = page.locator('.media-toolbar .make-pdf-accessible-selected');
  await expect(button).toBeHidden();
  await page.locator(`.attachments li[data-id="${pdf.id}"]`).click();
  await expect(button).toHaveText('Make 1 selected PDF accessible');
  await button.click();
  await expect(page.locator('.notice-success')).toContainText('Sent 1 PDF');
  expect((await apiLog()).filter((c) => c.path === '/v1/jobs')).toHaveLength(1);
});
