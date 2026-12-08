// Guards the FERPA addendum and HECVAT Full claims (docs/LEGAL-REVIEW.md L3, L4): neither
// document exists yet, so the procurement table and the page copy must say they are planned.
// Node strips the TypeScript types itself (`node --experimental-strip-types`), so this imports
// the shipped PROCUREMENT list; the pages are read as text, whitespace collapsed.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { PROCUREMENT } from '../../src/content/site.ts';

function row(item) {
  const found = PROCUREMENT.find((r) => r.item === item);
  assert.ok(found, `PROCUREMENT has a "${item}" row`);
  return found;
}

function page(path) {
  return readFileSync(
    new URL(`../../src/app/${path}`, import.meta.url),
    'utf8'
  ).replace(/\s+/g, ' ');
}

const PAGES = {
  higherEd: 'solutions/higher-ed/page.tsx',
  legal: 'solutions/legal/page.tsx',
  trust: 'trust/page.tsx',
  security: 'security/page.tsx',
  privacy: 'privacy/page.tsx',
  terms: 'terms/page.tsx',
  subprocessors: 'subprocessors/page.tsx',
};

// Present-tense claims that a document exists today. Regexes, not phrase strings.
const CLAIMS_TODAY = [
  /HECVAT[^.]*(available on request|in progress)/i,
  /addendums? (is|are) available/i,
  /data processing terms are available/i,
  /is provided with the data processing addendum/i,
  /addendum[^.]*\bavailable\b/i,
];

describe('procurement rows', () => {
  test('HECVAT Full is planned', () => {
    const r = row('HECVAT Full');
    assert.equal(r.state, 'planned');
    assert.ok(
      ['Planned', 'Planned before launch'].includes(r.status),
      `unexpected HECVAT Full status "${r.status}"`
    );
  });

  test('the FERPA data processing addendum is planned before the first pilot', () => {
    const r = row('FERPA data processing addendum');
    assert.equal(r.state, 'planned');
    assert.equal(r.status, 'Planned before the first pilot');
  });
});

describe('page copy', () => {
  test('/solutions/higher-ed states both documents as planned', () => {
    assert.ok(
      page(PAGES.higherEd).includes(
        'HECVAT Full and a FERPA data processing addendum are planned'
      )
    );
  });

  test('/solutions/legal states data processing terms as future', () => {
    assert.ok(
      page(PAGES.legal).includes(
        'Data processing terms will be provided before a pilot.'
      )
    );
  });

  test('/trust states the addendum as future', () => {
    assert.ok(
      page(PAGES.trust).includes(
        'will be provided with the data processing addendum before a pilot'
      )
    );
  });

  test('/security lists only the whitepaper and policies on request', () => {
    assert.ok(
      page(PAGES.security).includes(
        'The full whitepaper and policies are available on request.'
      )
    );
  });

  for (const [name, path] of Object.entries(PAGES)) {
    test(`${name} claims neither document exists today`, () => {
      const text = page(path);
      for (const claim of CLAIMS_TODAY) {
        assert.doesNotMatch(text, claim);
      }
    });
  }
});
