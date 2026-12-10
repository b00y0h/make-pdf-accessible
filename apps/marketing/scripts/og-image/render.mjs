#!/usr/bin/env node
// Renders the social share card (og:image and twitter:image, 1200x630) from og.html.
// Usage: node scripts/og-image/render.mjs
// Downloads the Besley and Public Sans variable fonts from google/fonts into a temporary
// folder beside og.html, screenshots the page with Playwright, and writes
// public/social/share-card.png (SHARE_IMAGE in src/content/site.ts).
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';

// CHROMIUM_PATH points at an installed Chromium when Playwright's own download is missing.
const executablePath = process.env.CHROMIUM_PATH || undefined;

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '../../public/social');
const fontDir = join(here, 'fonts');
const FONTS = {
  'Besley.ttf': 'besley/Besley%5Bwght%5D.ttf',
  'PublicSans.ttf': 'publicsans/PublicSans%5Bwght%5D.ttf',
};

mkdirSync(fontDir, { recursive: true });
try {
  for (const [name, path] of Object.entries(FONTS)) {
    const res = await fetch(
      `https://raw.githubusercontent.com/google/fonts/main/ofl/${path}`
    );
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    writeFileSync(join(fontDir, name), Buffer.from(await res.arrayBuffer()));
  }
  const browser = await chromium.launch({ executablePath });
  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
  });
  await page.goto(pathToFileURL(join(here, 'og.html')).href);
  await page.evaluate(() => document.fonts.ready);
  const out = join(publicDir, 'share-card.png');
  await page.screenshot({ path: out });
  await browser.close();
  console.log(`Wrote ${out}`);
} finally {
  rmSync(fontDir, { recursive: true, force: true });
}
