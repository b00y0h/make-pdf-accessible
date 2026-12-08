// Design-sync build step for the marketing site (apps/marketing). Run from the repo root:
//   node .design-sync/build.mjs
// 1. Links apps/marketing into its own node_modules as `mpa-marketing`, so the converter finds
//    the package (it has no dist/ entry; the converter bundles src/components directly).
// 2. Compiles .design-sync/tailwind.css (the site's globals.css plus fonts and a safelist) with
//    the site's own Tailwind, and adds a [data-theme="dark"] copy of the site's dark palette,
//    taken from globals.css so it never drifts. Output: apps/marketing/.next/design-sync/styles.css
import { mkdirSync, readFileSync, symlinkSync, lstatSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const app = join(root, 'apps/marketing');
const link = join(app, 'node_modules/mpa-marketing');
try { lstatSync(link); } catch { symlinkSync('..', link); }

const req = createRequire(join(app, 'package.json'));
const postcss = req('postcss');
const tailwind = req('@tailwindcss/postcss');

const input = join(root, '.design-sync/tailwind.css');
const out = join(app, '.next/design-sync/styles.css');
const result = await postcss([tailwind({ base: app })]).process(readFileSync(input, 'utf8'), { from: input, to: out });

const globals = readFileSync(join(app, 'src/app/globals.css'), 'utf8');
const dark = /@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(globals);
if (!dark) throw new Error('dark palette not found in globals.css');
const css = `${result.css}\n\n/* The site's dark palette (globals.css, prefers-color-scheme: dark), selectable by theme. */\n[data-theme="dark"] {${dark[1]}}\n`;

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, css);
console.log(`wrote ${out} (${(css.length / 1024).toFixed(0)} KB)`);
