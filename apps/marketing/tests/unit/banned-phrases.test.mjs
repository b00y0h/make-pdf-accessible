// Unit tests for scripts/check-banned-phrases.mjs: the exported matcher and the CLI's exit codes.
// CLI fixtures live in a temp directory made by the test, never in the repo, so `check:copy`
// never scans them.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { findBannedPhrases } from '../../scripts/check-banned-phrases.mjs';

const SCRIPT = fileURLToPath(
  new URL('../../scripts/check-banned-phrases.mjs', import.meta.url)
);
const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const { phrases: PHRASES } = JSON.parse(
  readFileSync(
    new URL('../../src/content/banned-phrases.json', import.meta.url),
    'utf8'
  )
);

// Upper-cases every other letter, so the text never matches the phrase's own casing.
const mixedCase = (value) =>
  [...value]
    .map((char, i) => (i % 2 ? char.toUpperCase() : char.toLowerCase()))
    .join('');

describe('findBannedPhrases()', () => {
  test('the phrase list is not empty', () => {
    assert.ok(PHRASES.length > 0);
  });

  for (const phrase of PHRASES) {
    test(`finds "${phrase}" in any case, on the right line`, () => {
      const text = `Intro line.\nSecond line.\nWe say ${mixedCase(phrase)} here.\n`;
      assert.deepEqual(findBannedPhrases(text, PHRASES), [
        { phrase: phrase.toLowerCase(), line: 3 },
      ]);
      assert.deepEqual(findBannedPhrases(text.toUpperCase(), PHRASES), [
        { phrase: phrase.toLowerCase(), line: 3 },
      ]);
    });
  }

  test('matches a phrase given in upper case against lower-case text', () => {
    assert.deepEqual(
      findBannedPhrases('this is fully compliant', ['FULLY Compliant']),
      [{ phrase: 'fully compliant', line: 1 }]
    );
  });

  test('reports every occurrence, each with its own line', () => {
    const text = [
      'fully compliant at the start',
      'nothing here',
      'twice: fully compliant and FULLY COMPLIANT',
      '',
      'end: Fully Compliant',
    ].join('\n');
    assert.deepEqual(findBannedPhrases(text, ['fully compliant']), [
      { phrase: 'fully compliant', line: 1 },
      { phrase: 'fully compliant', line: 3 },
      { phrase: 'fully compliant', line: 3 },
      { phrase: 'fully compliant', line: 5 },
    ]);
  });

  test('reports matches for several phrases, phrase by phrase', () => {
    const text = 'instantly accessible\nand a compliance overlay';
    assert.deepEqual(
      findBannedPhrases(text, ['compliance overlay', 'instantly accessible']),
      [
        { phrase: 'compliance overlay', line: 2 },
        { phrase: 'instantly accessible', line: 1 },
      ]
    );
  });

  test('returns nothing for clean text', () => {
    assert.deepEqual(
      findBannedPhrases(
        'Every document gets a validation report and a human review.',
        PHRASES
      ),
      []
    );
  });
});

describe('check-banned-phrases CLI', () => {
  const dirs = [];
  function fixture(files) {
    const dir = mkdtempSync(join(tmpdir(), 'banned-phrases-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) {
      const path = join(dir, name);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, text);
    }
    return dir;
  }
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  const run = (...args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      cwd: APP_ROOT,
    });

  test('exits 1 and names the file and line when a directory holds a phrase', () => {
    const dir = fixture({
      'clean.md': 'Nothing to see.\n',
      'pages/home.tsx':
        'export const a = 1;\n// Our PDFs are Fully Compliant.\n',
    });
    const result = run(dir);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Banned phrases found/);
    // Anchored: the path is relative to the scanned directory, not the app root.
    assert.match(result.stderr, /^ {2}pages\/home\.tsx:2: "fully compliant"$/m);
    assert.doesNotMatch(result.stderr, /clean\.md/);
  });

  test('exits 0 on a directory without any phrase', () => {
    const dir = fixture({
      'a.md': 'Evidence over claims.\n',
      'b/c.html': '<p>Validated and reviewed.</p>\n',
    });
    const result = run(dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Checked 2 files: no banned phrases\./);
  });

  test('scans only the given directory, not the app source', () => {
    const dir = fixture({ 'only.md': 'clean\n' });
    const result = run(dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Checked 1 files: no banned phrases\./);
  });

  test('skips node_modules and files it does not scan', () => {
    const dir = fixture({
      'node_modules/pkg/readme.md': 'fully compliant\n',
      'notes.txt': 'fully compliant\n',
      'ok.ts': 'export {};\n',
    });
    const result = run(dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Checked 1 files: no banned phrases\./);
  });

  test('with no argument scans the app source as before and passes', () => {
    const result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^Checked \d+ files: no banned phrases\.$/m);
    const checked = Number(result.stdout.match(/Checked (\d+) files/)[1]);
    assert.ok(checked > 20, `expected the app source, got ${checked} files`);
  });
});
