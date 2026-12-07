// A tiny site for the deploy smoke test to crawl (infra-ci, scripts/smoke-pipeline.mjs), served
// by this Worker outside production. The marketing site would do, but outside production its
// robots.txt disallows every crawler, and ours obeys robots.txt.
//
//   GET /robots.txt               allows /smoke-site/ only
//   GET /smoke-site/              a page linking two PDFs and a second page
//   GET /smoke-site/more.html     links one of them again
//   GET /smoke-site/<name>.pdf    a one-page PDF
import type { Env } from './env.ts';

export const SMOKE_PREFIX = '/smoke-site/';

export const smokeSiteEnabled = (env: Env): boolean =>
  env.ENVIRONMENT !== 'prod' && env.ENVIRONMENT !== 'production';

export const isSmokeSitePath = (pathname: string): boolean =>
  pathname === '/robots.txt' ||
  pathname === '/smoke-site' ||
  pathname.startsWith(SMOKE_PREFIX);

/** A valid one-page PDF whose text names it, so each file hashes differently. */
export function smokePdf(label: string): string {
  const text = label.replace(/[()\\]/g, '');
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info << /Title (${text}) >> >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}

const html = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

const PAGES: Record<string, string> = {
  '': html(
    'Smoke test site',
    '<p><a href="handbook.pdf">Handbook</a></p><p><a href="calendar.pdf">Calendar</a></p><p><a href="more.html">More</a></p>'
  ),
  'more.html': html(
    'More documents',
    '<p><a href="handbook.pdf">Handbook again</a></p>'
  ),
};
const PDFS = new Set(['handbook.pdf', 'calendar.pdf']);

export function serveSmokeSite(request: Request, env: Env): Response | null {
  if (!smokeSiteEnabled(env)) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const { pathname } = new URL(request.url);
  if (pathname === '/robots.txt') {
    return new Response('User-agent: *\nAllow: /smoke-site/\nDisallow: /\n', {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  if (pathname === '/smoke-site')
    return Response.redirect(
      new URL(SMOKE_PREFIX, request.url).toString(),
      301
    );
  const name = pathname.slice(SMOKE_PREFIX.length);
  if (name in PAGES)
    return new Response(PAGES[name], {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  if (PDFS.has(name))
    return new Response(smokePdf(`Smoke ${name}`), {
      headers: { 'content-type': 'application/pdf' },
    });
  return new Response('not found', { status: 404 });
}
