import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.ts';
import { serveSmokeSite, smokePdf } from '../src/smokesite.ts';

const env = (ENVIRONMENT: string) => ({ ENVIRONMENT }) as unknown as Env;
const get = (path: string, e = env('dev')) =>
  serveSmokeSite(new Request(`https://w.example${path}`), e);

describe('smoke site', () => {
  it('allows crawlers into /smoke-site/ only', async () => {
    const robots = await get('/robots.txt')!.text();
    // No trailing slash: sites are stored without one, so the crawl starts at /smoke-site.
    expect(robots).toContain('Allow: /smoke-site\n');
    expect(robots).toContain('Disallow: /');
  });

  it('links two PDFs and serves them', async () => {
    const page = await get('/smoke-site/')!.text();
    expect(page).toContain('href="handbook.pdf"');
    const pdf = get('/smoke-site/handbook.pdf')!;
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    const text = await pdf.text();
    expect(text.startsWith('%PDF-')).toBe(true);
    expect(text).toContain('%%EOF');
    expect(get('/smoke-site/nope.pdf')!.status).toBe(404);
  });

  it('writes byte offsets the xref table can trust', () => {
    const pdf = smokePdf('Smoke');
    const xref = Number(/startxref\n(\d+)/.exec(pdf)![1]);
    expect(pdf.slice(xref, xref + 4)).toBe('xref');
    const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) =>
      Number(m[1])
    );
    offsets.forEach((offset, i) =>
      expect(pdf.slice(offset).startsWith(`${i + 1} 0 obj`)).toBe(true)
    );
  });

  it('is off in production', () => {
    expect(get('/robots.txt', env('prod'))).toBeNull();
  });
});
