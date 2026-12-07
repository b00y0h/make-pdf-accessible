// Checks lighthouserc.json against the PRD's Lighthouse targets (ADR-0009 U5): mobile (no
// preset), every route in src/content/routes.ts, every category at 0.95, and a 150 KiB
// (153600-byte) gzipped script budget on the home page only. Run with
// `pnpm --filter mpa-marketing test`.
// The owner re-scoped the budget on 2026-12-06: the PRD's figure is below the framework
// runtime alone. 153600 = Next/React runtime 133751 + app client code 16526 +
// 3323 headroom, all measured on `/` with Turbopack. A Next.js or React upgrade (or a bundler
// switch) changes the runtime part: re-measure and re-derive the number then.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const config = JSON.parse(
  readFileSync(join(root, 'lighthouserc.json'), 'utf8')
).ci;

// routes.ts is TypeScript, so read the ROUTES array as text rather than importing it.
const routesSource = readFileSync(join(root, 'src/content/routes.ts'), 'utf8');
const routesArray = routesSource.match(/ROUTES\s*=\s*\[([\s\S]*?)\]/);
const ROUTES = [...routesArray[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);

// LHCI serves staticDistDir on a random localhost port.
const urlFor = (route) => `http://localhost:45123${route}`;
const matching = (url) =>
  (config.assert.assertMatrix ?? []).filter((entry) =>
    new RegExp(entry.matchingUrlPattern).test(url)
  );
const assertionsFor = (url) =>
  Object.assign({}, ...matching(url).map((entry) => entry.assertions));

const SCRIPT_BUDGET = 'resource-summary:script:size';

test('routes.ts parses to a non-empty list', () => {
  assert.ok(ROUTES.length > 0);
  assert.equal(ROUTES[0], '/');
});

test('uses the mobile default: no preset or form factor override', () => {
  assert.equal(config.collect.settings?.preset, undefined);
  assert.equal(config.collect.settings?.formFactor, undefined);
});

test('collects every route in routes.ts, in order', () => {
  assert.deepEqual(config.collect.url, ROUTES);
});

test('uses assertMatrix only (LHCI rejects it beside assertions or a preset)', () => {
  assert.ok(Array.isArray(config.assert.assertMatrix));
  assert.equal(config.assert.assertions, undefined);
  assert.equal(config.assert.preset, undefined);
});

for (const route of ROUTES) {
  test(`${route}: accessibility, best practices and SEO are errors at 0.95`, () => {
    const assertions = assertionsFor(urlFor(route));
    for (const category of ['accessibility', 'best-practices', 'seo']) {
      assert.deepEqual(
        assertions[`categories:${category}`],
        ['error', { minScore: 0.95 }],
        category
      );
    }
  });

  test(`${route}: performance asserts at 0.95 (error, or warn per AC-3)`, () => {
    const performance = assertionsFor(urlFor(route))['categories:performance'];
    assert.ok(
      Array.isArray(performance),
      'no categories:performance assertion'
    );
    const [level, options] = performance;
    assert.ok(['error', 'warn'].includes(level), level);
    assert.deepEqual(options, { minScore: 0.95 });
  });
}

test('home page has a 150 KiB script budget as an error', () => {
  assert.deepEqual(assertionsFor(urlFor('/'))[SCRIPT_BUDGET], [
    'error',
    { maxNumericValue: 153600 },
  ]);
});

test('the file has exactly one script-size assertion', () => {
  const entries = (config.assert.assertMatrix ?? []).filter(
    (entry) => SCRIPT_BUDGET in entry.assertions
  );
  assert.equal(entries.length, 1);
});

test('the script budget applies to the home page only', () => {
  for (const route of ROUTES.filter((r) => r !== '/')) {
    assert.equal(assertionsFor(urlFor(route))[SCRIPT_BUDGET], undefined, route);
  }
  assert.equal(
    assertionsFor('https://example.com/pricing/')[SCRIPT_BUDGET],
    undefined
  );
  assert.notEqual(
    assertionsFor('http://127.0.0.1:9000/')[SCRIPT_BUDGET],
    undefined
  );
});
