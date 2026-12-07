import { describe, expect, it } from 'vitest';
import {
  isImportKind,
  parseCount,
  parseCsv,
  readImport,
  resolveUrl,
} from '../src/imports.ts';
import { isInventoryPath, matchInventoryRoute } from '../src/inventory.ts';

const BASE = 'https://www.example.edu/docs';
const SITE = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';

describe('CSV', () => {
  it('reads quotes, doubled quotes, CRLF and a BOM', () => {
    expect(parseCsv('\uFEFFa,b\r\n"x, y","say ""hi"""\r\n\r\n3,4')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['3', '4'],
    ]);
  });

  it('detects semicolon and tab separators', () => {
    expect(parseCsv('url;issues\n/a.pdf;3')).toEqual([
      ['url', 'issues'],
      ['/a.pdf', '3'],
    ]);
    expect(parseCsv('url\tissues\n/a.pdf\t3')[1]).toEqual(['/a.pdf', '3']);
  });
});

describe('cells', () => {
  it('reads counts written in several ways', () => {
    expect(parseCount('1,234')).toBe(1234);
    expect(parseCount(' 12.0 ')).toBe(12);
    expect(parseCount('n/a')).toBeNull();
    expect(parseCount('-3')).toBeNull();
  });

  it('resolves paths on the site origin and skips the rest', () => {
    expect(resolveUrl('/files/a.pdf#page=2', BASE)).toBe(
      'https://www.example.edu/files/a.pdf'
    );
    expect(resolveUrl('https://cdn.example.edu/b.pdf', BASE)).toBe(
      'https://cdn.example.edu/b.pdf'
    );
    expect(resolveUrl('(not set)', BASE)).toBeNull();
    expect(resolveUrl('Grand total', BASE)).toBeNull();
    expect(resolveUrl('//evil.example/x.pdf', BASE)).toBeNull();
    expect(resolveUrl('javascript:alert(1)', BASE)).toBeNull();
  });
});

describe('readImport', () => {
  it('reads a GA4 pages export, adding up repeated paths', () => {
    const ga4 = [
      '# ----------------------------------------',
      '# Pages and screens: Page path and screen class',
      '# Start date: 20260901',
      '',
      'Page path and screen class,Views,Active users',
      '/files/catalog.pdf,"1,200",800',
      '/files/catalog.pdf,30,10',
      '/about,90,40',
      ',1320,850',
    ].join('\n');
    const read = readImport('ga4', ga4, BASE);
    expect(read.field).toBe('views_90d');
    expect(read.values.get('https://www.example.edu/files/catalog.pdf')).toBe(
      1230
    );
    expect(read.values.get('https://www.example.edu/about')).toBe(90);
    expect(read.rows).toBe(4);
    expect(read.skipped).toBe(1);
  });

  it('reads a scanner export, keeping the highest issue count', () => {
    const csv =
      'URL,Title,Issues\nhttps://www.example.edu/a.pdf,A,4\nhttps://www.example.edu/a.pdf,A,9\n';
    const read = readImport('siteimprove', csv, BASE);
    expect(read.field).toBe('external_issue_count');
    expect([...read.values]).toEqual([['https://www.example.edu/a.pdf', 9]]);
  });

  it('takes column names from the caller', () => {
    const csv = 'Document,Downloads,Problems\n/a.pdf,5,2\n';
    expect(
      readImport('dubbot', csv, BASE, {
        url: 'Document',
        value: 'Problems',
      }).values.get('https://www.example.edu/a.pdf')
    ).toBe(2);
    expect(() => readImport('dubbot', csv, BASE, { value: 'Nope' })).toThrow(
      /Nope/
    );
    expect(() => readImport('csv', 'a,b\n1,2', BASE)).toThrow(/URL column/);
  });

  it('counts successful PDF requests in an access log', () => {
    const log = [
      '1.2.3.4 - - [01/Dec/2026:10:00:00 +0000] "GET /files/a.pdf HTTP/1.1" 200 5120 "-" "Mozilla"',
      '1.2.3.4 - - [01/Dec/2026:10:00:01 +0000] "GET /files/a.pdf?download=1 HTTP/1.1" 206 512 "-" "Mozilla"',
      '1.2.3.4 - - [01/Dec/2026:10:00:02 +0000] "GET /files/b.pdf HTTP/1.1" 404 0 "-" "Mozilla"',
      '1.2.3.4 - - [01/Dec/2026:10:00:03 +0000] "GET /index.html HTTP/1.1" 200 99 "-" "Mozilla"',
      'garbage',
    ].join('\n');
    const read = readImport('server_log', log, BASE);
    expect([...read.values]).toEqual([
      ['https://www.example.edu/files/a.pdf', 2],
    ]);
    expect(read.skipped).toBe(3);
  });
});

describe('import route', () => {
  it('is a POST on a site', () => {
    expect(isImportKind('ga4')).toBe(true);
    expect(isImportKind('excel')).toBe(false);
    expect(matchInventoryRoute('POST', `/v1/sites/${SITE}/imports`)).toEqual({
      kind: 'import',
      siteId: SITE,
    });
    expect(matchInventoryRoute('GET', `/v1/sites/${SITE}/imports`)).toBeNull();
    expect(isInventoryPath(`/v1/sites/${SITE}/imports`)).toBe(true);
  });
});
