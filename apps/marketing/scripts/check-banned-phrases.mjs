#!/usr/bin/env node
// Fails the build when marketing copy contains a phrase from src/content/banned-phrases.json.
// With no argument it scans source files and, when present, the exported site in out/.
// With a directory argument it scans only that directory (the phrase list is the same).
// `findBannedPhrases` is exported for tests/unit/banned-phrases.test.mjs.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SOURCE_EXT = new Set(['.ts', '.tsx', '.md', '.mdx', '.html']);
const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  'test-results',
  'playwright-report',
]);

// Every case-insensitive occurrence of each phrase in `text`, as { phrase, line } with the
// phrase lower-cased and a 1-based line number, phrase by phrase in the order given.
export function findBannedPhrases(text, phrases) {
  const lower = text.toLowerCase();
  const findings = [];
  for (const phrase of phrases.map((p) => p.toLowerCase())) {
    let index = lower.indexOf(phrase);
    while (index !== -1) {
      const line = text.slice(0, index).split('\n').length;
      findings.push({ phrase, line });
      index = lower.indexOf(phrase, index + phrase.length);
    }
  }
  return findings;
}

function walk(dir, out) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) walk(full, out);
    else if (SOURCE_EXT.has(extname(entry))) out.push(full);
  }
  return out;
}

function main(argv) {
  const root = new URL('..', import.meta.url).pathname;
  const config = JSON.parse(
    readFileSync(join(root, 'src/content/banned-phrases.json'), 'utf8')
  );

  let base = root;
  let targets;
  if (argv[0]) {
    base = resolve(argv[0]);
    targets = [base];
  } else {
    targets = [join(root, 'src')];
    if (existsSync(join(root, 'out'))) targets.push(join(root, 'out'));
  }
  const files = targets.flatMap((dir) => walk(dir, []));

  const findings = [];
  for (const file of files) {
    if (file.endsWith('banned-phrases.json')) continue;
    const text = readFileSync(file, 'utf8');
    for (const { phrase, line } of findBannedPhrases(text, config.phrases)) {
      findings.push(`${relative(base, file)}:${line}: "${phrase}"`);
    }
  }

  if (findings.length > 0) {
    console.error(
      'Banned phrases found (see src/content/banned-phrases.json):'
    );
    for (const finding of findings) console.error(`  ${finding}`);
    process.exit(1);
  }
  console.log(`Checked ${files.length} files: no banned phrases.`);
}

// Run the CLI only when executed directly, not when a test imports this module.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main(process.argv.slice(2));
}
