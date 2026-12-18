#!/usr/bin/env node
// Builds src/content/accuracy.json, the figures /accuracy shows, from the tagging engine eval
// committed in services/pipeline/eval/results/latest.json. Run it after each eval run that is
// committed: `node scripts/accuracy.mjs`. tests/unit/accuracy.test.mjs fails when the two
// drift apart, so the page never shows figures the committed results don't back.
//
// Only the production engine (in-house) is summarised, and only documents that were not used
// to tune it: their scores flatter it (eval/README.md, "Honest reading of the scores").
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RESULTS = resolve(
  HERE,
  '../../../services/pipeline/eval/results/latest.json'
);
export const OUTPUT = resolve(HERE, '../src/content/accuracy.json');
export const ENGINE = 'inhouse';

// Document classes, in the order the page lists them. The first rule that matches the
// corpus category wins, so a scanned page with a table counts as scanned.
export const CLASSES = [
  { id: 'scanned', label: 'Scanned pages', test: /scan/i },
  { id: 'forms', label: 'Forms', test: /acroform/i },
  { id: 'slides', label: 'Slides', test: /slides/i },
  { id: 'tables', label: 'Tables and charts', test: /table|chart/i },
  { id: 'text', label: 'Text documents', test: /.*/ },
];

export const classOf = (category) =>
  CLASSES.find((c) => c.test.test(category)).id;

const empty = () => ({
  documents: 0,
  pages: 0,
  verapdfPassed: 0,
  checksMet: 0,
  checksTotal: 0,
});

function add(row, doc, run) {
  row.documents += 1;
  row.pages += doc.pages;
  row.verapdfPassed += run.verapdf?.compliant ? 1 : 0;
  row.checksMet += run.checks_passed;
  row.checksTotal += run.checks_total;
}

export function summarize(latest) {
  const counted = latest.documents.filter(
    (doc) => doc.set !== 'tuned' && doc.runs?.[ENGINE]
  );
  const byClass = new Map(CLASSES.map((c) => [c.id, empty()]));
  const all = empty();
  const heldOut = empty();
  for (const doc of counted) {
    const run = doc.runs[ENGINE];
    add(byClass.get(classOf(doc.category)), doc, run);
    add(all, doc, run);
    if (doc.set === 'held_out') add(heldOut, doc, run);
  }
  const version = counted[0]?.runs[ENGINE].engine_version ?? null;
  return {
    generated: latest.generated,
    validator: latest.validator,
    engine: ENGINE,
    engineVersion: version,
    altText: latest.alt,
    tunedLeftOut: latest.documents.filter((d) => d.set === 'tuned').length,
    classes: CLASSES.map((c) => ({
      id: c.id,
      label: c.label,
      ...byClass.get(c.id),
    })).filter((row) => row.documents > 0),
    heldOut,
    all,
  };
}

export const render = (summary) => `${JSON.stringify(summary, null, 2)}\n`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const latest = JSON.parse(readFileSync(RESULTS, 'utf8'));
  writeFileSync(OUTPUT, render(summarize(latest)));
  console.log(`wrote ${OUTPUT}`);
}
