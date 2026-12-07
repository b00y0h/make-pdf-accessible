// The html_first validator (ADR-0005, Pipeline Spec 8): axe-core run in jsdom, and the Nu
// HTML Checker (vnu.jar), over one HTML file. Prints one JSON object:
//
//   { axe: { version, violations: [{id, impact, help, help_url, tags, nodes}], passes,
//            incomplete: [{id, help, nodes}] },
//     nu:  { version, messages: [{type, subType, message, line, extract}] } }
//
// mpa_pipeline.validation.html runs it (node check.mjs FILE) and turns the output into a
// ValidationResult. jsdom has no layout, so axe's colour-contrast rule cannot judge the
// page here; the generated template's colours are fixed and checked once, by hand, for its
// ACR. Run with `JAVA` set to a java binary when it is not on PATH.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const run = promisify(execFile);

/** axe tags for WCAG 2.2 level AA and everything below it. */
export const WCAG_TAGS = [
  'wcag2a',
  'wcag2aa',
  'wcag21a',
  'wcag21aa',
  'wcag22a',
  'wcag22aa',
];

export async function runAxe(html) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const axeSource = await readFile(require.resolve('axe-core/axe.min.js'), 'utf8');
  dom.window.eval(axeSource);
  const axe = dom.window.axe;
  const result = await axe.run(dom.window.document, {
    runOnly: { type: 'tag', values: WCAG_TAGS },
    rules: { 'color-contrast': { enabled: false } },
    resultTypes: ['violations', 'incomplete'],
  });
  dom.window.close();
  return {
    version: axe.version,
    violations: result.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      help_url: v.helpUrl,
      tags: v.tags,
      nodes: v.nodes.length,
    })),
    passes: result.passes.length,
    incomplete: result.incomplete.map((v) => ({
      id: v.id,
      help: v.help,
      nodes: v.nodes.length,
    })),
  };
}

export async function runNu(file) {
  const jar = require('vnu-jar');
  const java = process.env.JAVA || 'java';
  const { stdout: version } = await run(java, ['-jar', jar, '--version']);
  // --exit-zero-always: errors in the document are results, not a failed run.
  const { stdout, stderr } = await run(
    java,
    ['-jar', jar, '--format', 'json', '--exit-zero-always', '--stdout', file],
    { maxBuffer: 64 * 1024 * 1024 }
  );
  const report = JSON.parse(stdout || stderr);
  return {
    version: version.trim(),
    messages: (report.messages ?? []).map((m) => ({
      type: m.type,
      subType: m.subType,
      message: m.message,
      line: m.lastLine,
      extract: m.extract,
    })),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node check.mjs FILE.html');
    process.exit(2);
  }
  const html = await readFile(file, 'utf8');
  const [axe, nu] = await Promise.all([runAxe(html), runNu(file)]);
  process.stdout.write(JSON.stringify({ axe, nu }));
}
