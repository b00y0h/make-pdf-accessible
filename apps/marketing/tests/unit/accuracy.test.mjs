import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  OUTPUT,
  RESULTS,
  classOf,
  render,
  summarize,
} from '../../scripts/accuracy.mjs';

test('the published figures match the committed eval results', () => {
  const latest = JSON.parse(readFileSync(RESULTS, 'utf8'));
  assert.equal(
    readFileSync(OUTPUT, 'utf8'),
    render(summarize(latest)),
    'run `node scripts/accuracy.mjs` after committing new eval results'
  );
});

test('documents used to tune the engine are left out', () => {
  const run = (passed) => ({
    engine_version: '1',
    checks_passed: passed,
    checks_total: 2,
    verapdf: { compliant: true },
  });
  const summary = summarize({
    generated: '2026-12-07',
    validator: 'veraPDF',
    alt: 'stub',
    documents: [
      {
        category: 'born-digital',
        pages: 1,
        set: 'tuned',
        runs: { inhouse: run(2) },
      },
      {
        category: 'scanned page',
        pages: 2,
        set: 'held_out',
        runs: { inhouse: run(1) },
      },
      {
        category: 'data table',
        pages: 3,
        set: 'seen',
        runs: { inhouse: run(0) },
      },
    ],
  });
  assert.equal(summary.tunedLeftOut, 1);
  assert.deepEqual(
    summary.classes.map((c) => [c.id, c.documents, c.checksMet]),
    [
      ['scanned', 1, 1],
      ['tables', 1, 0],
    ]
  );
  assert.equal(summary.all.pages, 5);
  assert.equal(summary.heldOut.documents, 1);
});

test('a scanned page with a table counts as scanned', () => {
  assert.equal(classOf('scanned printout: infobox table'), 'scanned');
  assert.equal(classOf('born-digital AcroForm'), 'forms');
  assert.equal(classOf('plain paragraph'), 'text');
});
