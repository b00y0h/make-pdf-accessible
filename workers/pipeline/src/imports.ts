// Scanner and analytics imports (Inventory Spec 5): attach what other tools know about a
// site's documents to its inventory, then re-run triage so views and issue counts count.
//
//   POST /v1/sites/:id/imports?kind=<kind>[&url_column=..&value_column=..]   inventory:write
//        body: the export file as text (CSV, or an access log for server_log), at most 20 MB
//
// Kinds and what they set:
//   ga4          views_90d          a GA4 "Pages and screens" export (page path + views)
//   server_log   views_90d          an access log in Common or Combined Log Format: successful
//                                   GET/HEAD requests per PDF; the file is the window
//   csv          views_90d          any CSV with a URL column and a count column
//   siteimprove, dubbot, popetech
//                external_issue_count  a scanner's per-document export; PDFs it found that the
//                                   crawl did not are added to the inventory (source "import")
//
// Columns are found by name (url_column and value_column override that), rows that repeat a
// URL are combined (views add up, issue counts take the highest), and paths are resolved
// against the site's address. Every import is recorded in analytics_imports.
import { HttpError } from './api.ts';
import type { Tx } from './db.ts';

export const IMPORT_KINDS = [
  'ga4',
  'server_log',
  'csv',
  'siteimprove',
  'dubbot',
  'popetech',
] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 250_000;

export const isImportKind = (value: string | null): value is ImportKind =>
  !!value && (IMPORT_KINDS as readonly string[]).includes(value);

export const isScanner = (kind: ImportKind): boolean =>
  kind === 'siteimprove' || kind === 'dubbot' || kind === 'popetech';

/** RFC 4180 CSV (also ; or tab separated, detected from the header line). */
export function parseCsv(text: string): string[][] {
  const body = text.replace(/^\uFEFF/, '');
  const firstLine = body.slice(0, body.search(/\r?\n|$/));
  const counts = [',', ';', '\t'].map(
    (d) => [d, firstLine.split(d).length] as const
  );
  const delimiter = counts.sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quoted) {
      if (c === '"') {
        if (body[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === '') quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && body[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length > MAX_IMPORT_ROWS + 50) break;
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

const URL_HEADERS = [
  'url',
  'document url',
  'file url',
  'pdf url',
  'page url',
  'full page url',
  'address',
  'link',
  'document',
  'page path and screen class',
  'page path',
  'page',
  'landing page',
  'path',
];
const VIEW_HEADERS = [
  'views',
  'pageviews',
  'page views',
  'screen page views',
  'views_90d',
  'hits',
  'downloads',
  'file downloads',
  'event count',
  'sessions',
];
const ISSUE_HEADERS = [
  'issues',
  'issue count',
  'total issues',
  'number of issues',
  '# of issues',
  'accessibility issues',
  'errors',
  'error count',
  'failures',
];

const clean = (header: string) =>
  header
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, ' ');

function findColumn(
  header: string[],
  wanted: string[],
  override: string | null
): number {
  const names = header.map(clean);
  if (override) {
    const at = names.indexOf(clean(override));
    if (at < 0)
      throw new HttpError(
        422,
        'COLUMN_NOT_FOUND',
        `the file has no column named ${JSON.stringify(override)}`
      );
    return at;
  }
  for (const want of wanted) {
    const at = names.indexOf(want);
    if (at >= 0) return at;
  }
  return -1;
}

/** A count cell: "1,234", "1 234" and "12.0" read as numbers; anything else is skipped. */
export function parseCount(cell: string | undefined): number | null {
  if (cell === undefined) return null;
  const text = cell.trim().replace(/[,\s]/g, '');
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const value = Math.round(Number(text));
  return Number.isSafeInteger(value) && value <= 2_000_000_000 ? value : null;
}

/**
 * An absolute URL for a cell: a full http(s) URL, or a path ("/docs/a.pdf") on the site's
 * origin. Anything else ("(not set)", "Grand total") is null. Fragments are dropped.
 */
export function resolveUrl(cell: string, base: string): string | null {
  const raw = cell.trim();
  let url: URL;
  try {
    if (/^https?:\/\//i.test(raw)) url = new URL(raw);
    else if (raw.startsWith('/') && !raw.startsWith('//'))
      url = new URL(raw, new URL(base).origin);
    else return null;
  } catch {
    return null;
  }
  url.hash = '';
  return url.toString();
}

export const looksLikePdf = (url: string): boolean => {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return false;
  }
};

export interface ImportRows {
  /** URL to its count: views for analytics, issues for scanners. */
  values: Map<string, number>;
  rows: number;
  skipped: number;
  field: 'views_90d' | 'external_issue_count';
}

const COMBINED_LOG =
  /^\S+ \S+ \S+ \[[^\]]+\] "(?:GET|HEAD) (\S+)(?: [^"]*)?" (\d{3}) /;

export function readImport(
  kind: ImportKind,
  text: string,
  base: string,
  columns: { url?: string | null; value?: string | null } = {}
): ImportRows {
  const field = isScanner(kind) ? 'external_issue_count' : 'views_90d';
  const values = new Map<string, number>();
  let rows = 0;
  let skipped = 0;
  const add = (url: string | null, count: number | null) => {
    if (!url || count === null) {
      skipped++;
      return;
    }
    const before = values.get(url);
    values.set(
      url,
      before === undefined
        ? count
        : field === 'views_90d'
          ? before + count
          : Math.max(before, count)
    );
  };

  if (kind === 'server_log') {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (++rows > MAX_IMPORT_ROWS * 40) break;
      const match = COMBINED_LOG.exec(line);
      const status = Number(match?.[2]);
      if (!match || !(status === 200 || status === 206 || status === 304)) {
        skipped++;
        continue;
      }
      const url = resolveUrl(match[1]!.split('?')[0]!, base);
      if (!url || !looksLikePdf(url)) {
        skipped++;
        continue;
      }
      values.set(url, (values.get(url) ?? 0) + 1);
    }
    return { values, rows, skipped, field };
  }

  // GA4 exports start with "#" comment lines and a blank line before the header.
  const table = parseCsv(
    text
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('#'))
      .join('\n')
  );
  const header = table[0];
  if (!header) throw new HttpError(422, 'EMPTY_IMPORT', 'the file has no rows');
  const urlAt = findColumn(header, URL_HEADERS, columns.url ?? null);
  const valueAt = findColumn(
    header,
    field === 'views_90d' ? VIEW_HEADERS : ISSUE_HEADERS,
    columns.value ?? null
  );
  if (urlAt < 0 || valueAt < 0) {
    throw new HttpError(
      422,
      'COLUMN_NOT_FOUND',
      `could not find the ${urlAt < 0 ? 'URL' : field === 'views_90d' ? 'views' : 'issue count'} column; name it with ${urlAt < 0 ? 'url_column' : 'value_column'}`
    );
  }
  for (const row of table.slice(1)) {
    if (++rows > MAX_IMPORT_ROWS)
      throw new HttpError(
        413,
        'TOO_MANY_ROWS',
        `an import holds at most ${MAX_IMPORT_ROWS.toLocaleString('en-US')} rows`
      );
    // GA4 ends with a totals row ("Grand total" or an empty path).
    add(resolveUrl(row[urlAt] ?? '', base), parseCount(row[valueAt]));
  }
  return { values, rows, skipped, field };
}

export interface ImportResult {
  import_id: string;
  kind: ImportKind;
  rows: number;
  skipped: number;
  urls: number;
  matched: number;
  added: number;
  triage: { items: number; decided: number; complete: boolean } | null;
}

const CHUNK = 5_000;

/** Write the counts onto the tenant's inventory; scanners also add the PDFs they found. */
export async function applyImport(
  tx: Tx,
  siteId: string,
  kind: ImportKind,
  read: ImportRows,
  importedBy: string | null
): Promise<Omit<ImportResult, 'triage' | 'rows' | 'skipped' | 'kind'>> {
  const entries = [...read.values.entries()];
  let matched = 0;
  let added = 0;
  for (let i = 0; i < entries.length; i += CHUNK) {
    const part = entries.slice(i, i + CHUNK);
    const urls = part.map(([u]) => u);
    const counts = part.map(([, n]) => n);
    // Every row of the tenant with the URL (one URL can be linked from several sites).
    const updated = await tx.query<{ url: string }>(
      `UPDATE inventory_items i SET ${read.field} = v.n,
              source_flags = CASE WHEN 'import' = ANY(i.source_flags) THEN i.source_flags
                                  ELSE i.source_flags || '{import}'::text[] END
         FROM unnest($1::text[], $2::int[]) AS v(url, n)
        WHERE i.url = v.url
       RETURNING i.url`,
      [urls, counts]
    );
    matched += updated.length;
    if (isScanner(kind)) {
      const known = new Set(updated.map((r) => r.url));
      const fresh = part.filter(([u]) => !known.has(u) && looksLikePdf(u));
      if (fresh.length) {
        const inserted = await tx.query(
          `INSERT INTO inventory_items (tenant_id, site_id, url, external_issue_count,
                                        source_flags)
           SELECT app_current_tenant_id(), $1, v.url, v.n, '{import}'
             FROM unnest($2::text[], $3::int[]) AS v(url, n)
           ON CONFLICT (tenant_id, url) DO NOTHING RETURNING id`,
          [siteId, fresh.map(([u]) => u), fresh.map(([, n]) => n)]
        );
        added += inserted.length;
      }
    }
  }
  const recorded = await tx.query<{ id: string }>(
    `INSERT INTO analytics_imports (tenant_id, site_id, kind, rows, matched, imported_by)
     VALUES (app_current_tenant_id(), $1, $2, $3, $4, $5) RETURNING id`,
    [
      siteId,
      kind === 'csv' ? 'csv' : kind,
      read.rows,
      matched + added,
      importedBy,
    ]
  );
  return { import_id: recorded[0]!.id, urls: entries.length, matched, added };
}
