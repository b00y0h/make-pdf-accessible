import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { ROUTES } from '../src/content/routes';
import { SITE } from '../src/content/site';

// Every exported route must pass axe-core (WCAG 2.x A/AA rules plus best practices) with zero
// violations. Adding a route to src/content/routes.ts adds it here and to the sitemap.
for (const route of ROUTES) {
  test(`axe: ${route}`, async ({ page }) => {
    const response = await page.goto(route);
    expect(response?.status(), `GET ${route}`).toBe(200);

    const results = await new AxeBuilder({ page })
      .withTags([
        'wcag2a',
        'wcag2aa',
        'wcag21a',
        'wcag21aa',
        'wcag22aa',
        'best-practice',
      ])
      .analyze();

    const summary = results.violations.map(
      (v) => `${v.id}: ${v.help} (${v.nodes.length} nodes)`
    );
    expect(summary, `violations on ${route}`).toEqual([]);
  });
}

test('404 page is served for unknown routes', async ({ page }) => {
  // `serve` returns the exported 404.html; CloudFront does the same in production.
  const response = await page.goto('/this-page-does-not-exist/');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Page not found'
  );
});

test('skip link moves focus to main content', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(
    page.getByRole('link', { name: 'Skip to main content' })
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
});

// The export must match the environment it was built for: production is indexable, every other
// environment (dev, staging, a typo) is noindex. The expectation is derived here from the same
// variable the build reads, with the same rule (unset or empty means prod), not from SITE, so a
// wrong rule in the app can't make the test agree with it. Build and test with the same
// NEXT_PUBLIC_SITE_ENV; CI carries it from `Resolve environment` to both steps.
const builtEnv = process.env.NEXT_PUBLIC_SITE_ENV || 'prod';
const expectIndexable = builtEnv === 'prod';

function robotsMeta(html: string): string[] {
  return [...html.matchAll(/<meta name="robots" content="([^"]*)"/g)].map(
    (m) => m[1]
  );
}

test(`robots: pages and robots.txt match the ${builtEnv} build`, async ({
  request,
}) => {
  for (const route of ROUTES) {
    const response = await request.get(route);
    expect(response.status(), `GET ${route}`).toBe(200);
    const robots = robotsMeta(await response.text());
    if (expectIndexable) {
      expect(robots, `robots meta on ${route}`).toContain('index, follow');
      expect(
        robots.filter((c) => c.includes('noindex')),
        `noindex on ${route}`
      ).toEqual([]);
    } else {
      expect(robots, `robots meta on ${route}`).toContain('noindex, nofollow');
      expect(robots, `robots meta on ${route}`).not.toContain('index, follow');
    }
  }

  if (!expectIndexable) {
    // Next adds its own noindex to not-found renders, so only the layout's tag is checked.
    const notFound = await request.get('/404.html');
    expect(
      robotsMeta(await notFound.text()),
      'robots meta on /404.html'
    ).toContain('noindex, nofollow');
  }

  const robotsTxt = await request.get('/robots.txt');
  expect(robotsTxt.status(), 'GET /robots.txt').toBe(200);
  const lines = (await robotsTxt.text()).split('\n').map((l) => l.trim());
  const directives = (name: string) =>
    lines.filter((l) => l.startsWith(`${name}:`));
  if (expectIndexable) {
    expect(directives('Allow'), 'robots.txt Allow').toEqual(['Allow: /']);
    expect(directives('Disallow'), 'robots.txt Disallow').toEqual([]);
    expect(directives('Sitemap'), 'robots.txt Sitemap').toEqual([
      `Sitemap: ${SITE.url}/sitemap.xml`,
    ]);
  } else {
    expect(directives('Disallow'), 'robots.txt Disallow').toEqual([
      'Disallow: /',
    ]);
    expect(directives('Allow'), 'robots.txt Allow').toEqual([]);
    expect(directives('Sitemap'), 'robots.txt Sitemap').toEqual([]);
  }
});
