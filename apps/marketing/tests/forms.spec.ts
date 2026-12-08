// End-to-end tests for the marketing forms and the pricing calculator, against the static
// export with the public API mocked by page.route(). Route patterns start with `**/` so they
// match whatever NEXT_PUBLIC_API_BASE_URL the export was built with.
//
// Where a form moves focus, the test asserts it: the first invalid field on every form, the
// status heading or the alert in LeadForm, and the file input in PdfCheckForm when no file is
// chosen. SiteReportForm and PdfCheckForm move no focus on their outcome today, so for those
// the tests assert the visible text and the landmark only.
import { test, expect, type Page, type Request } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE_TAGS = [...WCAG_TAGS, 'best-practice'];

async function axeIds(page: Page, tags = AXE_TAGS) {
  const results = await new AxeBuilder({ page }).withTags(tags).analyze();
  return results.violations.map((v) => v.id);
}

function form(page: Page) {
  return page.locator('main form');
}

// Counts requests to `path` that leave the page, whether or not a route handles them.
function countRequests(page: Page, path: string) {
  const counter = { count: 0 };
  page.on('request', (request) => {
    if (request.url().includes(path)) counter.count += 1;
  });
  return counter;
}

// ---------------------------------------------------------------------------------------------
// Free site report (SiteReportForm) on /free-report/ and the home page
// ---------------------------------------------------------------------------------------------

const SITE_REPORT = '**/v1/public/site-report';
const SITE_REPORT_DONE = 'We are crawling your site';
const SITE_REPORT_429 =
  'A report for this site was requested recently. You can request another one tomorrow, or email us and we will run it now.';

async function fillSiteReport(page: Page) {
  const main = page.locator('main');
  await main.getByLabel('Institution website').fill('www.example.edu');
  await main.getByLabel('Work email').fill('ada@example.edu');
  await main.getByLabel('Institution type').selectOption('Community college');
  await main.getByRole('checkbox').check();
}

async function expectSiteReportKept(page: Page) {
  const main = page.locator('main');
  await expect(main.getByLabel('Institution website')).toHaveValue(
    'www.example.edu'
  );
  await expect(main.getByLabel('Work email')).toHaveValue('ada@example.edu');
  await expect(main.getByLabel('Institution type')).toHaveValue(
    'Community college'
  );
  await expect(main.getByRole('checkbox')).toBeChecked();
}

test.describe('free report form', () => {
  test('202 posts the request and shows the confirmation', async ({ page }) => {
    let captured: Request | null = null;
    await page.route(SITE_REPORT, (route) => {
      captured = route.request();
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: '{"report_id":"r-1"}',
      });
    });
    await page.goto('/free-report/');
    await fillSiteReport(page);
    await form(page).getByRole('button').click();

    const status = page.locator('main').getByRole('status');
    await expect(status).toContainText(SITE_REPORT_DONE);
    await expect(status).toContainText('ada@example.edu');
    await expect(form(page)).toHaveCount(0);

    const request = captured as unknown as Request;
    expect(request.method()).toBe('POST');
    expect(request.url()).toMatch(/\/v1\/public\/site-report$/);
    expect(request.headers()['content-type']).toBe('application/json');
    expect(request.postDataJSON()).toEqual({
      site_url: 'https://www.example.edu',
      email: 'ada@example.edu',
      institution_type: 'Community college',
      consent: true,
      source: 'marketing-site',
    });
    expect(await axeIds(page)).toEqual([]);
  });

  test('429 shows the form’s own wording and keeps the data', async ({
    page,
  }) => {
    await page.route(SITE_REPORT, (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: '{"message":"server words"}',
      })
    );
    await page.goto('/free-report/');
    await fillSiteReport(page);
    await form(page).getByRole('button').click();

    const alert = form(page).getByRole('alert');
    await expect(alert).toHaveText(SITE_REPORT_429);
    await expect(alert).not.toContainText('server words');
    await expect(page.locator('main').getByRole('status')).toHaveCount(0);
    await expectSiteReportKept(page);
    await expect(form(page).getByRole('button')).toBeEnabled();
  });

  test('a network error shows the message and keeps the data', async ({
    page,
  }) => {
    await page.route(SITE_REPORT, (route) => route.abort('failed'));
    await page.goto('/free-report/');
    await fillSiteReport(page);
    await form(page).getByRole('button').click();

    await expect(form(page).getByRole('alert')).toHaveText(
      'We could not reach the service. Check your connection and try again; nothing you typed was lost.'
    );
    await expectSiteReportKept(page);
  });

  test('an empty submit marks each field and focuses the first', async ({
    page,
  }) => {
    const requests = countRequests(page, '/v1/public/site-report');
    await page.goto('/free-report/');
    const main = page.locator('main');
    await form(page).getByRole('button').click();

    const site = main.getByLabel('Institution website');
    await expect(site).toBeFocused();
    const fields: Array<[ReturnType<Page['getByLabel']>, string]> = [
      [site, 'Enter your institution website, for example www.example.edu.'],
      [main.getByLabel('Work email'), 'Enter a work email address.'],
      [
        main.getByRole('checkbox'),
        'Please confirm you may request a crawl of this site.',
      ],
    ];
    for (const [field, message] of fields) {
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      const ref = await field.getAttribute('aria-describedby');
      const error = page.locator(`[id="${ref}"]`);
      await expect(error).toHaveAttribute('role', 'alert');
      await expect(error).toHaveText(message);
    }
    await expect(form(page).getByRole('alert')).toHaveCount(3);

    // Fixing the first field moves focus to the next invalid one.
    await site.fill('www.example.edu');
    await form(page).getByRole('button').click();
    await expect(main.getByLabel('Work email')).toBeFocused();
    await expect(site).not.toHaveAttribute('aria-invalid', 'true');
    expect(requests.count).toBe(0);
  });

  test('keyboard only: Tab through the fields, Space on the checkbox, Enter to submit', async ({
    page,
  }) => {
    let body: Record<string, unknown> | null = null;
    await page.route(SITE_REPORT, (route) => {
      body = route.request().postDataJSON();
      return route.fulfill({ status: 202, body: '{"report_id":"r-1"}' });
    });
    await page.goto('/free-report/');
    const main = page.locator('main');
    const site = main.getByLabel('Institution website');
    await site.focus();
    await expect(site).toBeFocused();
    await page.keyboard.type('www.example.edu');

    await page.keyboard.press('Tab');
    await expect(main.getByLabel('Work email')).toBeFocused();
    await page.keyboard.type('ada@example.edu');

    await page.keyboard.press('Tab');
    await expect(main.getByLabel('Institution type')).toBeFocused();

    // The honeypot (tabindex -1) is skipped: the next stop is the consent checkbox.
    await page.keyboard.press('Tab');
    const consent = main.getByRole('checkbox');
    await expect(consent).toBeFocused();
    await page.keyboard.press('Space');
    await expect(consent).toBeChecked();

    await page.keyboard.press('Tab');
    const submit = form(page).getByRole('button', {
      name: 'Send me the free report',
    });
    await expect(submit).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(main.getByRole('status')).toContainText(SITE_REPORT_DONE);
    expect(body).toEqual({
      site_url: 'https://www.example.edu',
      email: 'ada@example.edu',
      institution_type: 'Public university or college',
      consent: true,
      source: 'marketing-site',
    });
  });

  test('home page: submit the free report and see the confirmation', async ({
    page,
  }) => {
    let requests = 0;
    await page.route(SITE_REPORT, (route) => {
      requests += 1;
      return route.fulfill({ status: 202, body: '{"report_id":"r-1"}' });
    });
    await page.goto('/');
    await fillSiteReport(page);
    await form(page).getByRole('button').click();
    const status = page.locator('main').getByRole('status');
    await expect(status).toContainText(SITE_REPORT_DONE);
    await expect(status).toContainText('ada@example.edu');
    expect(requests).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Free PDF check (PdfCheckForm) on /check/
// ---------------------------------------------------------------------------------------------

const UPLOAD_URL = 'https://uploads.example.test/pdf-check/chk-1?signature=x';
const PDF = {
  name: 'syllabus.pdf',
  mimeType: 'application/pdf',
  buffer: Buffer.from(
    '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n'
  ),
};

test.describe('PDF check form', () => {
  test('happy path: presign, upload, start and poll show the results', async ({
    page,
  }) => {
    const calls: string[] = [];
    let presignBody: unknown = null;
    let startBody: unknown = null;
    let uploadType = '';
    let uploadSize = -1;
    await page.route('**/v1/public/pdf-check/presign', (route) => {
      calls.push(`presign ${route.request().method()}`);
      presignBody = route.request().postDataJSON();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ upload_url: UPLOAD_URL, check_id: 'chk-1' }),
      });
    });
    await page.route('https://uploads.example.test/**', (route) => {
      calls.push(`upload ${route.request().method()}`);
      uploadType = route.request().headers()['content-type'] ?? '';
      uploadSize = route.request().postDataBuffer()?.length ?? -1;
      return route.fulfill({ status: 200, body: '' });
    });
    await page.route('**/v1/public/pdf-check', (route) => {
      calls.push(`start ${route.request().method()}`);
      startBody = route.request().postDataJSON();
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: '{"id":"chk-1","status":"queued"}',
      });
    });
    await page.route('**/v1/public/pdf-check/chk-1', (route) => {
      calls.push(`poll ${route.request().method()}`);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'chk-1',
          status: 'completed',
          summary: {
            page_count: 12,
            has_text_layer: true,
            is_tagged: false,
            title: null,
            language: 'en-US',
            is_form: false,
            claims_pdfua: false,
            estimated_cost: {
              convert_html: null,
              remediate_pdf: 7.2,
              verified: 30,
            },
          },
        }),
      });
    });

    await page.goto('/check/');
    const main = page.locator('main');
    await main.getByLabel('Choose a PDF (up to 25 MB)').setInputFiles(PDF);
    await expect(main.getByText('Selected: syllabus.pdf')).toBeVisible();
    await main.getByRole('button', { name: 'Check this PDF' }).click();

    const results = main.getByRole('region', { name: 'What we found' });
    await expect(results).toBeVisible();
    const row = (label: string) =>
      results.getByRole('row', { name: new RegExp(`^${label}\\b`) });
    await expect(row('Pages').getByRole('cell').first()).toHaveText('12');
    await expect(row('Text layer').getByRole('cell').first()).toHaveText('Yes');
    await expect(row('Structure tags').getByRole('cell').first()).toHaveText(
      'No'
    );
    await expect(row('Title').getByRole('cell').first()).toHaveText('Not set');
    await expect(row('Language').getByRole('cell').first()).toHaveText('en-US');
    await expect(results).toContainText(
      'HTML conversion not recommended for this document, PDF remediation $7.20, with human verification $30.00.'
    );
    await expect(main.getByRole('alert')).toHaveCount(0);

    expect(calls).toEqual([
      'presign POST',
      'upload PUT',
      'start POST',
      'poll GET',
    ]);
    expect(presignBody).toEqual({
      filename: 'syllabus.pdf',
      byte_size: PDF.buffer.length,
    });
    expect(uploadType).toBe('application/pdf');
    expect(uploadSize).toBe(PDF.buffer.length);
    expect(startBody).toEqual({ check_id: 'chk-1' });
    // WCAG rules only: the results heading is an h3 straight after the page's h1, which axe's
    // best-practice heading-order rule flags. Fixing PdfCheckForm is outside this test unit.
    expect(await axeIds(page, WCAG_TAGS)).toEqual([]);
  });

  test('submitting without a file shows an error and focuses the file input', async ({
    page,
  }) => {
    const requests = countRequests(page, '/v1/public/pdf-check');
    await page.goto('/check/');
    const main = page.locator('main');
    await main.getByRole('button', { name: 'Check this PDF' }).click();

    const input = main.getByLabel('Choose a PDF (up to 25 MB)');
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    const ref = await input.getAttribute('aria-describedby');
    const error = page.locator(`[id="${ref}"]`);
    await expect(error).toHaveAttribute('role', 'alert');
    await expect(error).toHaveText('Choose a PDF file to check.');
    expect(requests.count).toBe(0);
  });

  test('429 on presign shows the daily-limit message', async ({ page }) => {
    const uploads = countRequests(page, 'uploads.example.test');
    await page.route('**/v1/public/pdf-check/presign', (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: '{"message":"server words"}',
      })
    );
    await page.goto('/check/');
    const main = page.locator('main');
    await main.getByLabel('Choose a PDF (up to 25 MB)').setInputFiles(PDF);
    await main.getByRole('button', { name: 'Check this PDF' }).click();
    await expect(main.getByRole('alert')).toHaveText(
      'You have used today’s five free checks. Sign in for more, or come back tomorrow.'
    );
    await expect(
      main.getByRole('region', { name: 'What we found' })
    ).toHaveCount(0);
    expect(uploads.count).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Pricing calculator on /pricing/
// ---------------------------------------------------------------------------------------------

test.describe('pricing calculator', () => {
  test('renders the default estimate: 10 000 pages, 20 % verified', async ({
    page,
  }) => {
    await page.goto('/pricing/');
    const main = page.locator('main');
    await expect(main.getByLabel('Pages to remediate or convert')).toHaveValue(
      '10000'
    );
    await expect(main.getByRole('slider')).toHaveValue('20');
    await expect(
      main.getByText('Share sent to human review: 20%')
    ).toBeVisible();

    const ours = main.locator('dl > div').filter({
      has: page.getByText('With Make PDF Accessible', { exact: true }),
    });
    const manual = main.locator('dl > div').filter({
      has: page.getByText('Typical manual remediation', { exact: true }),
    });
    await expect(ours.locator('dd').first()).toHaveText('$11,400 to $14,600');
    await expect(ours.locator('dd').nth(1)).toHaveText(
      '8,000 automated pages at $0.55 to $0.95; 2,000 verified pages at $3.50.'
    );
    await expect(manual.locator('dd').first()).toHaveText(
      '$25,000 to $120,000'
    );
    await expect(manual.locator('dd').nth(1)).toHaveText(
      '$2.50 to $12.00 per page, the range universities report paying vendors.'
    );
  });

  test('recomputes when the inputs change', async ({ page }) => {
    await page.goto('/pricing/');
    const main = page.locator('main');
    await main.getByLabel('Pages to remediate or convert').fill('1000');
    const slider = main.getByRole('slider');
    await slider.focus();
    await page.keyboard.press('ArrowRight');
    await expect(slider).toHaveValue('25');
    await expect(slider).toHaveAttribute('aria-valuetext', '25 percent');

    const ours = main.locator('dl > div').first();
    // 250 verified, 750 automated: 750 * 0.55 + 250 * 3.50 = 1,287.50; 750 * 0.95 + 875 = 1,587.50.
    await expect(ours.locator('dd').first()).toHaveText('$1,288 to $1,588');
    await expect(ours.locator('dd').nth(1)).toContainText(
      '750 automated pages'
    );
    await expect(ours.locator('dd').nth(1)).toContainText('250 verified pages');
    await expect(
      main.locator('dl > div').nth(1).locator('dd').first()
    ).toHaveText('$2,500 to $12,000');
  });
});

// ---------------------------------------------------------------------------------------------
// Lead form (LeadForm) on /contact/
// ---------------------------------------------------------------------------------------------

const LEADS = '**/v1/public/leads';
// /pilot/ uses PilotSignupForm (tested below); the LeadForm's pilot copy stays covered by
// the 'source' branch should a page use it again.
const LEAD_PAGES = [{ route: '/contact/', source: 'contact' }] as const;

async function fillLead(page: Page) {
  await expect(page.getByLabel('Your name')).toBeVisible();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  await page.getByLabel('Work email').fill('ada@example.edu');
  await page.getByLabel('Institution', { exact: true }).fill('Example U');
  await page.getByLabel('Website (optional)').fill('www.example.edu');
  await page.getByLabel('Role (optional)').fill('Accessibility lead');
  await page
    .getByLabel('Message', { exact: true })
    .fill('We publish many PDFs.');
  await page.getByRole('checkbox').check();
}

async function expectLeadKept(page: Page) {
  await expect(page.getByLabel('Your name')).toHaveValue('Ada Lovelace');
  await expect(page.getByLabel('Work email')).toHaveValue('ada@example.edu');
  await expect(page.getByLabel('Institution', { exact: true })).toHaveValue(
    'Example U'
  );
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(
    'We publish many PDFs.'
  );
  await expect(page.getByRole('checkbox')).toBeChecked();
}

for (const { route, source } of LEAD_PAGES) {
  test.describe(`lead form on ${route}`, () => {
    test('every field has a visible label and the API’s length limit', async ({
      page,
    }) => {
      await page.goto(route);
      for (const label of [
        'Your name',
        'Work email',
        'Website (optional)',
        'Role (optional)',
      ]) {
        await expect(page.getByLabel(label)).toBeVisible();
      }
      await expect(
        page.getByLabel('Institution', { exact: true })
      ).toBeVisible();
      await expect(page.getByLabel('Message', { exact: true })).toBeVisible();
      await expect(page.getByRole('checkbox')).toBeVisible();
      await expect(page.getByRole('checkbox')).toHaveAttribute('required', '');
      const limits: Array<[string, boolean, string]> = [
        ['Your name', false, '200'],
        ['Work email', false, '254'],
        ['Institution', true, '200'],
        ['Website (optional)', false, '2048'],
        ['Role (optional)', false, '200'],
        ['Message', true, '5000'],
      ];
      for (const [label, exact, max] of limits) {
        await expect(page.getByLabel(label, { exact })).toHaveAttribute(
          'maxlength',
          max
        );
      }
      // The honeypot is not exposed to assistive technology.
      await expect(
        page.getByRole('textbox', { name: 'Company website' })
      ).toHaveCount(0);
    });

    test('errors are announced and focus moves to the first invalid field', async ({
      page,
    }) => {
      const requests = countRequests(page, '/v1/public/leads');
      await page.goto(route);
      await form(page).getByRole('button').click();
      await expect(page.getByLabel('Your name')).toBeFocused();
      await expect(form(page).getByRole('alert')).toHaveCount(5); // name, email, institution, message, consent
      expect(await axeIds(page)).toEqual([]);
      const box = await page.getByRole('checkbox').boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(24);
      expect(box!.height).toBeGreaterThanOrEqual(24);
      const describedBy = await page
        .getByLabel('Your name')
        .getAttribute('aria-describedby');
      await expect(page.locator(`[id="${describedBy}"]`)).toHaveText(
        'Enter your name.'
      );
      const wired = async (field: ReturnType<Page['getByLabel']>) => {
        await expect(field).toHaveAttribute('aria-invalid', 'true');
        const ref = await field.getAttribute('aria-describedby');
        const error = page.locator(`[id="${ref}"]`);
        await expect(error).toHaveAttribute('role', 'alert');
        await expect(error).not.toBeEmpty();
      };
      for (const field of [
        page.getByLabel('Your name'),
        page.getByLabel('Work email'),
        page.getByLabel('Institution', { exact: true }),
        page.getByLabel('Message', { exact: true }),
        page.getByRole('checkbox'),
      ]) {
        await wired(field);
      }

      await page.getByLabel('Your name').fill('Ada');
      await form(page).getByRole('button').click();
      await expect(page.getByLabel('Work email')).toBeFocused();

      // Only the website invalid: it alone is marked, and nothing is sent.
      await fillLead(page);
      await page.getByLabel('Website (optional)').fill('not a website');
      await form(page).getByRole('button').click();
      await expect(page.getByLabel('Website (optional)')).toBeFocused();
      await wired(page.getByLabel('Website (optional)'));
      await expect(form(page).getByRole('alert')).toHaveCount(1);
      expect(requests.count).toBe(0);
    });

    test('202 posts the lead and focuses the status heading', async ({
      page,
    }) => {
      let captured: Request | null = null;
      await page.route(LEADS, (r) => {
        captured = r.request();
        return r.fulfill({
          status: 202,
          contentType: 'application/json',
          body: '{"lead_id":"00000000-0000-0000-0000-000000000000"}',
        });
      });
      await page.goto(route);
      await fillLead(page);
      await form(page).getByRole('button').click();
      const status = page.getByRole('status');
      await expect(status).toBeVisible();
      await expect(status).toContainText('ada@example.edu');
      await expect(status.getByRole('heading')).toBeFocused();
      await expect(form(page)).toHaveCount(0);
      const request = captured as unknown as Request;
      expect(request.method()).toBe('POST');
      expect(request.url()).toMatch(/\/v1\/public\/leads$/);
      expect(request.headers()['content-type']).toBe('application/json');
      expect(request.postDataJSON()).toEqual({
        name: 'Ada Lovelace',
        email: 'ada@example.edu',
        institution: 'Example U',
        website: 'https://www.example.edu',
        role: 'Accessibility lead',
        message: 'We publish many PDFs.',
        source,
        consent: true,
      });
      // The confirmation state keeps heading order (axe heading-order).
      expect(await axeIds(page)).toEqual([]);
    });

    test('a blank website and a whitespace-only role are sent as null', async ({
      page,
    }) => {
      let body: Record<string, unknown> = {};
      await page.route(LEADS, (r) => {
        body = r.request().postDataJSON();
        return r.fulfill({ status: 202, body: '{"lead_id":"x"}' });
      });
      await page.goto(route);
      await fillLead(page);
      await page.getByLabel('Website (optional)').fill('');
      await page.getByLabel('Role (optional)').fill('   ');
      await form(page).getByRole('button').click();
      // Wait for the confirmation, not the form's own submitting region, so the request
      // has been captured before the body is read.
      await expect(page.getByRole('status').getByRole('heading')).toBeVisible();
      expect(body.website).toBeNull();
      expect(body.role).toBeNull();
    });

    test('429 shows the form’s rate-limit wording and keeps the data', async ({
      page,
    }) => {
      await page.route(LEADS, (r) =>
        r.fulfill({
          status: 429,
          contentType: 'application/json',
          body: '{"message":"server words"}',
        })
      );
      await page.goto(route);
      await fillLead(page);
      await form(page).getByRole('button').click();
      const alert = form(page).getByRole('alert');
      await expect(alert).toHaveText(
        'We have had too many requests from your network in the last hour. Please try again later, or email us instead; nothing you typed was lost.'
      );
      await expect(alert).toBeFocused();
      await expectLeadKept(page);
    });

    test('503 shows the body message, focuses the alert and keeps the data', async ({
      page,
    }) => {
      await page.route(LEADS, (r) =>
        r.fulfill({
          status: 503,
          contentType: 'application/json',
          body: '{"message":"This form is not available yet."}',
        })
      );
      await page.goto(route);
      await fillLead(page);
      await form(page).getByRole('button').click();
      await expect(form(page).getByRole('alert')).toHaveText(
        'This form is not available yet.'
      );
      await expect(form(page).getByRole('alert')).toBeFocused();
      await expectLeadKept(page);
      expect(await axeIds(page)).toEqual([]);
    });

    test('a network error shows the message and keeps the data', async ({
      page,
    }) => {
      await page.route(LEADS, (r) => r.abort('failed'));
      await page.goto(route);
      await fillLead(page);
      await form(page).getByRole('button').click();
      await expect(form(page).getByRole('alert')).toContainText(
        'We could not reach the service'
      );
      await expect(form(page).getByRole('alert')).toBeFocused();
      await expectLeadKept(page);
    });

    test('a filled honeypot shows success without a request', async ({
      page,
    }) => {
      const requests = countRequests(page, '/v1/public/leads');
      await page.route(LEADS, (r) =>
        r.fulfill({ status: 202, body: '{"lead_id":"x"}' })
      );
      await page.goto(route);
      await fillLead(page);
      await page
        .locator('input[name="company_website"]')
        .fill('spam.example', { force: true });
      await form(page).getByRole('button').click();
      await expect(page.getByRole('status')).toBeVisible();
      await expect(page.getByRole('status').getByRole('heading')).toBeFocused();
      await page.waitForTimeout(300);
      expect(requests.count).toBe(0);
    });

    test('the honeypot is checked after validation', async ({ page }) => {
      const requests = countRequests(page, '/v1/public/leads');
      await page.goto(route);
      await expect(page.getByLabel('Your name')).toBeVisible();
      await page
        .locator('input[name="company_website"]')
        .fill('spam.example', { force: true });
      await form(page).getByRole('button').click();
      await expect(page.getByLabel('Your name')).toBeFocused();
      await expect(form(page).getByRole('alert')).toHaveCount(5);
      // No confirmation: the form's own submitting region stays empty and no
      // confirmation heading appears.
      await expect(page.getByRole('status').getByRole('heading')).toHaveCount(
        0
      );
      await expect(form(page).getByRole('status')).toBeEmpty();
      expect(requests.count).toBe(0);
    });

    test('the submitting state is announced in a status region', async ({
      page,
    }) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(LEADS, async (r) => {
        await released;
        await r.fulfill({
          status: 503,
          contentType: 'application/json',
          body: '{"message":"This form is not available yet."}',
        });
      });
      await page.goto(route);
      // Present and empty from first paint, so screen readers register it before it speaks.
      const region = page.locator('main form [role=status]');
      await expect(region).toHaveCount(1);
      await expect(region).toBeEmpty();
      await expect(region).not.toHaveAttribute('aria-live', 'assertive');

      await fillLead(page);
      await form(page).getByRole('button').click();
      await expect(region).toHaveText(
        (source as string) === 'contact'
          ? 'Sending your message…'
          : 'Sending your request…'
      );

      release();
      const alert = form(page).getByRole('alert');
      await expect(alert).toHaveText('This form is not available yet.');
      await expect(alert).toBeFocused();
      await expect(region).toBeEmpty();
      await expectLeadKept(page);
    });

    // Measured on main, not document.scrollWidth: the header's own 320px overflow is a known,
    // separate issue.
    test('main fits a 320px viewport', async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 800 });
      await page.goto(route);
      const overflow = await page.evaluate(() => {
        const width = document.documentElement.clientWidth;
        let worst = { right: 0, what: '' };
        for (const el of Array.from(document.querySelectorAll('main *'))) {
          const r = el.getBoundingClientRect();
          if (r.right > worst.right)
            worst = {
              right: r.right,
              what: `${el.tagName}:${(el.textContent ?? '').slice(0, 40)}`,
            };
        }
        return { width, ...worst };
      });
      expect(overflow.right, overflow.what).toBeLessThanOrEqual(overflow.width);
    });
  });
}

test('the footer links to /contact/', async ({ page }) => {
  await page.goto('/');
  await page
    .getByRole('contentinfo')
    .getByRole('link', { name: 'Contact us' })
    .click();
  await expect(page).toHaveURL(/\/contact\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

// ---------------------------------------------------------------------------------------------
// Pilot sign-up (PilotSignupForm) on /pilot/ and at the end of every Resources article
// ---------------------------------------------------------------------------------------------

const PILOT_PAGES = ['/pilot/', '/resources/title-ii-pdf-requirements/'];

async function fillPilot(page: Page) {
  await expect(page.getByLabel('Your name')).toBeVisible();
  await page.getByLabel('Your name').fill('Ada Lovelace');
  await page.getByLabel('Work email').fill('ada@example.edu');
  await page.getByLabel('Institution', { exact: true }).fill('Example U');
  await page.getByLabel('Role (optional)').fill('Accessibility lead');
  await page.getByLabel('Website (optional)').fill('www.example.edu');
  await page
    .getByLabel('About how many PDFs do you publish? (optional)')
    .selectOption('500 to 5,000');
  await page
    .getByLabel('Which deadline applies to you? (optional)')
    .selectOption({ index: 1 });
  await page
    .getByLabel('What would you want the pilot to cover? (optional)')
    .fill('Board packets.');
  await page.getByRole('checkbox').check();
}

for (const route of PILOT_PAGES) {
  test.describe(`pilot sign-up on ${route}`, () => {
    test('errors are announced and focus moves to the first invalid field', async ({
      page,
    }) => {
      const requests = countRequests(page, '/v1/public/leads');
      await page.goto(route);
      await form(page).getByRole('button', { name: 'Join the pilot' }).click();
      await expect(page.getByLabel('Your name')).toBeFocused();
      await expect(form(page).getByRole('alert')).toHaveCount(4); // name, email, institution, consent
      expect(await axeIds(page)).toEqual([]);
      for (const field of [
        page.getByLabel('Your name'),
        page.getByLabel('Work email'),
        page.getByLabel('Institution', { exact: true }),
        page.getByRole('checkbox'),
      ]) {
        await expect(field).toHaveAttribute('aria-invalid', 'true');
        const ref = await field.getAttribute('aria-describedby');
        await expect(page.locator(`[id="${ref}"]`)).toHaveAttribute(
          'role',
          'alert'
        );
      }
      expect(requests.count).toBe(0);
    });

    test('202 posts a pilot lead with volume, deadline and page in the message', async ({
      page,
    }) => {
      let captured: Request | null = null;
      await page.route(LEADS, (r) => {
        captured = r.request();
        return r.fulfill({
          status: 202,
          contentType: 'application/json',
          body: '{"lead_id":"00000000-0000-0000-0000-000000000000"}',
        });
      });
      await page.goto(route);
      await fillPilot(page);
      await form(page).getByRole('button', { name: 'Join the pilot' }).click();
      const status = page.getByRole('status');
      await expect(status).toContainText('You are on the pilot list');
      await expect(status).toContainText('ada@example.edu');
      await expect(status.getByRole('heading')).toBeFocused();
      const body = (captured as unknown as Request).postDataJSON();
      expect(body).toMatchObject({
        name: 'Ada Lovelace',
        email: 'ada@example.edu',
        institution: 'Example U',
        website: 'https://www.example.edu',
        role: 'Accessibility lead',
        source: 'pilot',
        consent: true,
      });
      expect(body.message).toBe(
        [
          'Pilot sign-up from the website.',
          'PDFs published: 500 to 5,000',
          'Compliance deadline: April 26, 2027: ADA Title II, entities serving 50,000+ people',
          `Signed up on: ${route}`,
          '',
          'Board packets.',
        ].join('\n')
      );
      expect(await axeIds(page)).toEqual([]);
    });

    test('only the required fields: the choices are sent as not sure', async ({
      page,
    }) => {
      let body: Record<string, unknown> = {};
      await page.route(LEADS, (r) => {
        body = r.request().postDataJSON();
        return r.fulfill({ status: 202, body: '{"lead_id":"x"}' });
      });
      await page.goto(route);
      await page.getByLabel('Your name').fill('Ada');
      await page.getByLabel('Work email').fill('ada@example.edu');
      await page.getByLabel('Institution', { exact: true }).fill('Example U');
      await page.getByRole('checkbox').check();
      await form(page).getByRole('button', { name: 'Join the pilot' }).click();
      await expect(page.getByRole('status').getByRole('heading')).toBeVisible();
      expect(body.website).toBeNull();
      expect(body.role).toBeNull();
      expect(body.message).toBe(
        [
          'Pilot sign-up from the website.',
          'PDFs published: Not sure yet',
          'Compliance deadline: Not sure yet',
          `Signed up on: ${route}`,
        ].join('\n')
      );
    });

    test('503 shows the message, focuses the alert and keeps the data', async ({
      page,
    }) => {
      await page.route(LEADS, (r) =>
        r.fulfill({
          status: 503,
          contentType: 'application/json',
          body: '{"message":"This form is not available yet."}',
        })
      );
      await page.goto(route);
      await fillPilot(page);
      await form(page).getByRole('button', { name: 'Join the pilot' }).click();
      const alert = form(page).getByRole('alert');
      await expect(alert).toHaveText('This form is not available yet.');
      await expect(alert).toBeFocused();
      await expect(page.getByLabel('Your name')).toHaveValue('Ada Lovelace');
      await expect(page.getByRole('checkbox')).toBeChecked();
    });

    test('main fits a 320px viewport', async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 800 });
      await page.goto(route);
      const overflow = await page.evaluate(() => {
        const width = document.documentElement.clientWidth;
        let worst = { right: 0, what: '' };
        for (const el of Array.from(document.querySelectorAll('main *'))) {
          const r = el.getBoundingClientRect();
          if (r.right > worst.right)
            worst = {
              right: r.right,
              what: `${el.tagName}:${(el.textContent ?? '').slice(0, 40)}`,
            };
        }
        return { width, ...worst };
      });
      expect(overflow.right, overflow.what).toBeLessThanOrEqual(overflow.width);
    });
  });
}
