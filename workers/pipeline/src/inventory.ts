// Sites, the inventory and the triage plan over HTTP (Inventory Specs 1 and 4). These are the
// routes the dashboard's Inventory, Triage and Plan screens read; the API service
// (services/api) serves the same tables for its own callers, and both go through row-level
// security, so neither can see another tenant's rows.
//
//   GET  /v1/sites                              the tenant's sites          inventory:read
//   POST /v1/sites                              add one {base_url, name?}   inventory:write
//   GET  /v1/sites/:id                          one site with its last crawl inventory:read
//   PATCH /v1/sites/:id                         {name?, schedule?: daily|weekly|monthly|null,
//                                               status?: active|paused,     inventory:write
//                                               owned_hosts?, excluded_hosts?,
//                                               output_preference?: rules|convert_html|
//                                               remediate_pdf}
//        output_preference: the per-site override of the HTML-first default (ADR-0005), read
//        by triage after every exclusion rule and ahead of R-HTML-01 (R-SITE-PDF-01,
//        R-SITE-HTML-01); `rules` lets the rules decide. A change re-triages the site
//        through the crawler's /triage-batch after the update commits, as an import does,
//        and answers {site, triage}; staff decisions are kept.
//        owned_hosts: hosts whose PDFs are the institution's own (fetched and counted);
//        excluded_hosts: hosts never counted as its own, even a SharePoint or CDN host the
//        crawler would otherwise treat as owned (mpa_crawler HOSTING_SERVICES). GET
//        /v1/sites/:id lists other hosts the site links PDFs on as owned_host_suggestions.
//   GET  /v1/sites/:id/inventory                items, priority first       inventory:read
//        ?decision=<d>|none&remediation=published|remediated|in_progress|none
//        &q=<text>&cursor=<c>&limit=<1..500>
//        Every item carries `remediation` (ADR-0005 U2): {status, document_id, job_id,
//        publication_url, verified_at} or null, derived at read time from the tenant's
//        document with the item's document_id, else its sha256, and that document's newest
//        verified publication (remediationOf).
//   GET  /v1/sites/:id/triage                   totals and cost by decision  inventory:read
//   GET  /v1/sites/:id/plan.csv                 the plan as CSV             inventory:read
//   GET  /v1/sites/:id/plan.pdf                 the plan as PDF/UA-1, from  inventory:read
//                                               the pipeline Container
//   POST /v1/sites/:id/imports?kind=..          a scanner or analytics file inventory:write
//        (imports.ts), then triage again
//   GET  /v1/inventory/items/:id                one item, with remediation  inventory:read
//   GET  /v1/inventory/items/:id/decisions      its decision history        inventory:read
//   POST /v1/inventory/items/:id/decisions      a staff override            triage:write
//        {decision, note?, priority?}
import { trimTrailingSlashes } from './strings.ts';
import { HttpError, json } from './api.ts';
import { type Principal, authenticate, requirePermission } from './auth.ts';
import { type Tx, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { isUuid } from './keys.ts';
import { estimate } from './pricing.ts';
import { isSchedule, nextCrawlAt } from './schedules.ts';
import { callCrawler } from './crawl.ts';
import { callPipeline } from './pipeline.ts';
import {
  type ImportResult,
  MAX_IMPORT_BYTES,
  applyImport,
  isImportKind,
  readImport,
} from './imports.ts';

export const DECISIONS = [
  'delete',
  'archive',
  'convert_html',
  'remediate_pdf',
  'review',
  'exempt_third_party',
  'exempt_archived',
  'keep_as_is',
] as const;
export type Decision = (typeof DECISIONS)[number];

export const MAX_PAGE = 500;
const CSV_PAGE = 2_000;

const SITE_COLUMNS = `id, kind, name, base_url, schedule, next_crawl_at, owner, status,
  output_preference, last_crawl_id, last_crawled_at, created_at, updated_at,
  coalesce(crawl_config->'owned_hosts', '[]'::jsonb) AS owned_hosts,
  coalesce(crawl_config->'excluded_hosts', '[]'::jsonb) AS excluded_hosts`;

/** A site's output preference (sites.output_preference, migration 0027). */
export const OUTPUT_PREFERENCES = [
  'rules',
  'convert_html',
  'remediate_pdf',
] as const;
export type OutputPreference = (typeof OUTPUT_PREFERENCES)[number];

const isOutputPreference = (value: unknown): value is OutputPreference =>
  typeof value === 'string' &&
  (OUTPUT_PREFERENCES as readonly string[]).includes(value);

/** Hosts a site may list as its own or not: plain host names, at most 50 each. */
export const MAX_HOSTS = 50;
const HOST =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A host from what a person typed: "https://Box.com/x" is box.com. */
const hostOf = (value: string): string => {
  const text = value.trim().toLowerCase();
  try {
    return new URL(text.includes('://') ? text : `https://${text}`).hostname;
  } catch {
    return text;
  }
};

export function parseHosts(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_HOSTS)
    throw new HttpError(
      400,
      'INVALID_HOSTS',
      `${field} is a list of at most ${MAX_HOSTS} host names`
    );
  const hosts = value.map((v) => (typeof v === 'string' ? hostOf(v) : ''));
  const bad = hosts.find((h) => !HOST.test(h));
  if (bad !== undefined)
    throw new HttpError(
      400,
      'INVALID_HOSTS',
      `${field}: ${JSON.stringify(bad)} is not a host name`
    );
  return [...new Set(hosts)];
}
const ITEM_COLUMNS = `id, site_id, url, sha256, title, language, page_count, byte_size,
  has_text_layer, is_tagged, is_form, is_encrypted, claims_pdfua, document_class,
  last_modified, first_seen_at, last_seen_at, removed_at, owner, views_90d,
  inbound_page_count, source_flags, external_issue_count, decision, priority, document_id`;
/**
 * The item's document and that document's newest verified publication, beside each
 * inventory_items row (ADR-0005 U2). The document is the tenant's own with the item's
 * document_id, else with its sha256 (unique per tenant); the publication is the same
 * tenant's. The tenant predicates repeat what row-level security already enforces, so the
 * rule is visible here. Only uniquely named columns come out, so the item columns, the
 * keyset and ORDER BY stay unqualified and keep their meaning.
 */
const REMEDIATION_JOIN = `LEFT JOIN LATERAL (
    SELECT d.id AS doc_id, d.status AS doc_status, d.current_job_id AS doc_job_id,
           p.job_id AS pub_job_id, p.target_url AS pub_url,
           p.verified_at AS pub_verified_at
      FROM documents d
      LEFT JOIN LATERAL (
        SELECT p.job_id, p.target_url, p.verified_at
          FROM publications p
         WHERE p.tenant_id = d.tenant_id AND p.document_id = d.id
           AND p.verified_at IS NOT NULL
         ORDER BY p.verified_at DESC, p.id DESC LIMIT 1
      ) p ON true
     WHERE d.tenant_id = inventory_items.tenant_id
       AND (d.id = inventory_items.document_id
            OR (inventory_items.document_id IS NULL AND d.sha256 = inventory_items.sha256))
     LIMIT 1
  ) r ON true`;
const REMEDIATION_COLUMNS = `r.doc_id, r.doc_status, r.doc_job_id, r.pub_job_id,
  r.pub_url, r.pub_verified_at`;

/** The document statuses behind each remediation status short of `published`. */
const REMEDIATION_STATES = {
  remediated: ['remediated', 'verified'],
  in_progress: ['queued', 'processing'],
} as const;

/** The values of ?remediation= on the items list. */
export const REMEDIATION_FILTERS = [
  'published',
  'remediated',
  'in_progress',
  'none',
] as const;
export type RemediationStatus = Exclude<
  (typeof REMEDIATION_FILTERS)[number],
  'none'
>;

/** The joined columns REMEDIATION_JOIN adds to an item row (a type, so it is a Record). */
export type RemediationColumns = {
  doc_id: string | null;
  doc_status: string | null;
  doc_job_id: string | null;
  pub_job_id: string | null;
  pub_url: string | null;
  pub_verified_at: Date | string | null;
};

const REMEDIATION_KEYS: readonly (keyof RemediationColumns)[] = [
  'doc_id',
  'doc_status',
  'doc_job_id',
  'pub_job_id',
  'pub_url',
  'pub_verified_at',
];

export interface Remediation {
  status: RemediationStatus;
  document_id: string;
  job_id: string | null;
  publication_url: string | null;
  verified_at: Date | string | null;
}

const statusOf = (row: RemediationColumns): RemediationStatus | null => {
  if (row.pub_verified_at !== null) return 'published';
  for (const status of ['remediated', 'in_progress'] as const)
    if (
      (REMEDIATION_STATES[status] as readonly string[]).includes(
        row.doc_status ?? ''
      )
    )
      return status;
  return null;
};

/**
 * An item's remediation: `published` once a publication of its document is verified, else
 * `remediated` or `in_progress` from the document's status, else null (no document, or one
 * that is partial, failed, exempt or only inventoried). A verified publication's job is the
 * one shown; otherwise the document's current job.
 */
export function remediationOf(row: RemediationColumns): Remediation | null {
  // A status needs a document: the publication is looked up inside the document's lateral.
  const status = statusOf(row);
  if (status === null) return null;
  const published = status === 'published';
  return {
    status,
    document_id: row.doc_id as string,
    job_id: published ? row.pub_job_id : row.doc_job_id,
    publication_url: published ? row.pub_url : null,
    verified_at: published ? row.pub_verified_at : null,
  };
}

/** An item row as the API answers it: the joined columns become `remediation`. */
export function withRemediation<T extends RemediationColumns>(
  row: T
): Omit<T, keyof RemediationColumns> & { remediation: Remediation | null } {
  const item: Record<string, unknown> = { ...row };
  for (const key of REMEDIATION_KEYS) delete item[key];
  item.remediation = remediationOf(row);
  return item as Omit<T, keyof RemediationColumns> & {
    remediation: Remediation | null;
  };
}

/** One item with its remediation, for GET /v1/inventory/items/:id. */
export const itemQuery = (itemId: string) => ({
  text: `SELECT ${ITEM_COLUMNS}, ${REMEDIATION_COLUMNS}
      FROM inventory_items ${REMEDIATION_JOIN}
     WHERE inventory_items.id = $1`,
  values: [itemId],
});

const DECISION_COLUMNS = `id, inventory_item_id, decision, proposal, rule_id, rules_version,
  rationale, citation, features, estimated_cost_cents, estimated_manual_cost_cents, priority,
  decided_by, decided_by_user, decided_by_api_key, note, decided_at`;

export type InventoryRoute =
  | { kind: 'sites'; method: 'GET' | 'POST' }
  | { kind: 'site'; siteId: string }
  | { kind: 'update_site'; siteId: string }
  | { kind: 'items'; siteId: string }
  | { kind: 'triage'; siteId: string }
  | { kind: 'plan'; siteId: string }
  | { kind: 'plan_pdf'; siteId: string }
  | { kind: 'import'; siteId: string }
  | { kind: 'item'; itemId: string }
  | { kind: 'decisions'; itemId: string; method: 'GET' | 'POST' };

/** Which inventory route a method and path name, or null when none does. */
export function matchInventoryRoute(
  method: string,
  pathname: string
): InventoryRoute | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'v1') return null;
  if (parts[1] === 'sites') {
    if (parts.length === 2) {
      return method === 'GET' || method === 'POST'
        ? { kind: 'sites', method }
        : null;
    }
    const siteId = parts[2]!;
    if (method === 'POST' && parts.length === 4 && parts[3] === 'imports')
      return { kind: 'import', siteId };
    if (method === 'PATCH' && parts.length === 3)
      return { kind: 'update_site', siteId };
    if (method !== 'GET') return null;
    if (parts.length === 3) return { kind: 'site', siteId };
    if (parts.length !== 4) return null;
    if (parts[3] === 'inventory') return { kind: 'items', siteId };
    if (parts[3] === 'triage') return { kind: 'triage', siteId };
    if (parts[3] === 'plan.csv') return { kind: 'plan', siteId };
    if (parts[3] === 'plan.pdf') return { kind: 'plan_pdf', siteId };
    return null;
  }
  if (parts[1] === 'inventory' && parts[2] === 'items' && parts[3]) {
    const itemId = parts[3];
    if (parts.length === 4 && method === 'GET') return { kind: 'item', itemId };
    if (parts.length === 5 && parts[4] === 'decisions') {
      if (method === 'GET' || method === 'POST')
        return { kind: 'decisions', itemId, method };
    }
  }
  return null;
}

/** True for the paths this module serves (the crawl routes are matched before it). */
export const isInventoryPath = (pathname: string): boolean =>
  /^\/v1\/(sites(\/[^/]+(\/(inventory|triage|plan\.csv|plan\.pdf|imports))?)?|inventory\/items\/[^/]+(\/decisions)?)\/?$/.test(
    pathname
  );

const notFound = (what: string) =>
  new HttpError(404, 'NOT_FOUND', `no such ${what}`);

/** The same normal form as services/shared/repositories/inventory.py normalise_base_url. */
export function normaliseBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpError(400, 'INVALID_URL', 'base_url must be an http(s) URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname)
    throw new HttpError(400, 'INVALID_URL', 'base_url must be an http(s) URL');
  if (url.username || url.password)
    throw new HttpError(
      400,
      'INVALID_URL',
      'base_url must not carry a password'
    );
  const port = url.port ? `:${url.port}` : '';
  return `${url.protocol}//${url.hostname.toLowerCase()}${port}${trimTrailingSlashes(url.pathname)}`;
}

// ---------------------------------------------------------------------------
// keyset cursor, the same encoding as the API service: base64url of [priority, pages, id]
// ---------------------------------------------------------------------------

export function encodeCursor(row: {
  priority: number | null;
  page_count: number | null;
  id: string;
}): string {
  const key = JSON.stringify([
    row.priority ?? 6,
    row.page_count ?? -1,
    String(row.id),
  ]);
  return btoa(key).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeCursor(cursor: string): [number, number, string] {
  try {
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(
      atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
    );
    const [p, pc, id] = parsed as [unknown, unknown, unknown];
    if (
      !Number.isInteger(p) ||
      !Number.isInteger(pc) ||
      typeof id !== 'string' ||
      !isUuid(id)
    )
      throw new Error('bad cursor');
    return [p as number, pc as number, id];
  } catch {
    throw new HttpError(400, 'INVALID_CURSOR', 'invalid cursor');
  }
}

export interface ItemQuery {
  siteId: string;
  decision?: string | null;
  remediation?: string | null;
  q?: string | null;
  cursor?: string | null;
  limit: number;
}

/** The SQL and values for one page of a site's items (priority 1 first, largest first). */
export function itemsQuery(query: ItemQuery): {
  text: string;
  values: unknown[];
} {
  const where = ['site_id = $1', 'removed_at IS NULL'];
  const values: unknown[] = [query.siteId];
  const add = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };
  if (query.decision === 'none') where.push('decision IS NULL');
  else if (query.decision) {
    if (!(DECISIONS as readonly string[]).includes(query.decision))
      throw new HttpError(400, 'INVALID_DECISION', 'unknown decision');
    where.push(`decision = ${add(query.decision)}`);
  }
  if (query.q) {
    const like = add(`%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(url ILIKE ${like} OR title ILIKE ${like})`);
  }
  if (query.remediation) {
    const filter = query.remediation;
    if (filter === 'published') where.push('r.pub_verified_at IS NOT NULL');
    else if (filter === 'remediated' || filter === 'in_progress')
      where.push(
        `r.pub_verified_at IS NULL AND r.doc_status = ANY(${add([...REMEDIATION_STATES[filter]])})`
      );
    else if (filter === 'none')
      where.push(
        `r.pub_verified_at IS NULL AND (r.doc_status IS NULL OR NOT (r.doc_status = ANY(${add(
          [...REMEDIATION_STATES.remediated, ...REMEDIATION_STATES.in_progress]
        )})))`
      );
    else
      throw new HttpError(
        400,
        'INVALID_REMEDIATION',
        `remediation is one of ${REMEDIATION_FILTERS.join(', ')}`
      );
  }
  const p = 'coalesce(priority, 6)';
  const pc = 'coalesce(page_count, -1)';
  if (query.cursor) {
    const [cp, cpc, cid] = decodeCursor(query.cursor);
    const a = add(cp);
    const b = add(cpc);
    const c = add(cid);
    where.push(
      `(${p} > ${a} OR (${p} = ${a} AND (${pc} < ${b} OR (${pc} = ${b} AND id > ${c}))))`
    );
  }
  const limit = add(query.limit + 1);
  return {
    text: `SELECT ${ITEM_COLUMNS}, ${REMEDIATION_COLUMNS}
      FROM inventory_items ${REMEDIATION_JOIN}
     WHERE ${where.join(' AND ')}
      ORDER BY ${p}, ${pc} DESC, id LIMIT ${limit}`,
    values,
  };
}

export interface TriageGroup extends Record<string, unknown> {
  decision: string | null;
  proposal: string | null;
  items: number;
  pages: number;
  unknown_pages: number;
}

export interface TriageSummary {
  items: number;
  pages: number;
  estimated_cost_cents: number;
  estimated_manual_cost_cents: number;
  by_decision: Record<
    string,
    {
      items: number;
      pages: number;
      unknown_pages: number;
      estimated_cost_cents: number;
      estimated_manual_cost_cents: number;
    }
  >;
}

/** Totals by decision, priced on the tenant's plan; undecided items count under "none". */
export function summarise(groups: TriageGroup[], plan: string): TriageSummary {
  const summary: TriageSummary = {
    items: 0,
    pages: 0,
    estimated_cost_cents: 0,
    estimated_manual_cost_cents: 0,
    by_decision: {},
  };
  for (const g of groups) {
    const key = g.decision ?? 'none';
    const [ours, manual] = estimate(g.decision, plan, g.pages, g.proposal);
    const row = (summary.by_decision[key] ??= {
      items: 0,
      pages: 0,
      unknown_pages: 0,
      estimated_cost_cents: 0,
      estimated_manual_cost_cents: 0,
    });
    row.items += g.items;
    row.pages += g.pages;
    row.unknown_pages += g.unknown_pages;
    row.estimated_cost_cents += ours;
    row.estimated_manual_cost_cents += manual;
    summary.items += g.items;
    summary.pages += g.pages;
    summary.estimated_cost_cents += ours;
    summary.estimated_manual_cost_cents += manual;
  }
  return summary;
}

const CSV_HEADER = [
  'url',
  'title',
  'pages',
  'decision',
  'proposal',
  'priority',
  'rule',
  'rationale',
  'decided_by',
  'estimated_cost_usd',
  'owner',
  'views_90d',
  'last_seen_at',
];

/** One CSV field; a leading = + - @ is quoted with a ' so spreadsheets do not run it. */
export function csvField(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export interface PlanRow extends Record<string, unknown> {
  id: string;
  url: string;
  title: string | null;
  page_count: number | null;
  decision: string | null;
  proposal: string | null;
  priority: number | null;
  rule_id: string | null;
  rationale: string | null;
  decided_by: string | null;
  owner: string | null;
  views_90d: number | null;
  last_seen_at: Date | string | null;
}

export function planCsvLine(row: PlanRow, plan: string): string {
  const [cents] = estimate(row.decision, plan, row.page_count, row.proposal);
  return [
    row.url,
    row.title,
    row.page_count,
    row.decision,
    row.proposal,
    row.priority,
    row.rule_id,
    row.rationale,
    row.decided_by,
    (cents / 100).toFixed(2),
    row.owner,
    row.views_90d,
    row.last_seen_at,
  ]
    .map(csvField)
    .join(',');
}

// ---------------------------------------------------------------------------
// handlers
// ---------------------------------------------------------------------------

async function tenantPlan(tx: Tx): Promise<string> {
  const rows = await tx.query<{ plan: string }>(
    'SELECT plan FROM tenants WHERE id = app_current_tenant_id()'
  );
  return rows[0]?.plan ?? 'team';
}

async function requireSite(tx: Tx, siteId: string) {
  const rows = await tx.query(
    `SELECT ${SITE_COLUMNS} FROM sites WHERE id = $1`,
    [siteId]
  );
  if (!rows[0]) throw notFound('site');
  return rows[0];
}

const LATEST_DECISION = `LEFT JOIN LATERAL (
    SELECT proposal, rule_id, rationale, decided_by FROM triage_decisions d
     WHERE d.inventory_item_id = i.id ORDER BY d.decided_at DESC, d.id DESC LIMIT 1
  ) d ON true`;

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    if (body && typeof body === 'object' && !Array.isArray(body))
      return body as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'INVALID_BODY', 'send a JSON object');
}

async function createSite(
  env: Env,
  principal: Principal,
  request: Request
): Promise<Response> {
  const body = await readBody(request);
  if (typeof body.base_url !== 'string')
    throw new HttpError(400, 'INVALID_URL', 'base_url is required');
  const base = normaliseBaseUrl(body.base_url);
  const name =
    typeof body.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 200)
      : null;
  const rows = await withTenant(env, principal.tenantId, (tx) =>
    tx.query(
      `INSERT INTO sites (tenant_id, kind, name, base_url, created_by)
       VALUES (app_current_tenant_id(), 'web', $1, $2, $3)
       ON CONFLICT (tenant_id, base_url) DO NOTHING RETURNING ${SITE_COLUMNS}`,
      [name, base, principal.userId]
    )
  );
  if (!rows[0]) {
    throw new HttpError(
      409,
      'SITE_EXISTS',
      `a site with base_url ${base} already exists`
    );
  }
  return json({ site: rows[0] }, 201);
}

async function updateSite(
  env: Env,
  principal: Principal,
  siteId: string,
  request: Request
): Promise<Response> {
  const body = await readBody(request);
  const sets: string[] = [];
  const values: unknown[] = [siteId];
  const set = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  if ('name' in body) {
    if (body.name !== null && typeof body.name !== 'string')
      throw new HttpError(400, 'INVALID_NAME', 'name is a string or null');
    set(
      'name',
      typeof body.name === 'string'
        ? body.name.trim().slice(0, 200) || null
        : null
    );
  }
  if ('schedule' in body) {
    const schedule = body.schedule;
    if (schedule !== null && !isSchedule(schedule))
      throw new HttpError(
        400,
        'INVALID_SCHEDULE',
        'schedule is daily, weekly, monthly or null'
      );
    set('schedule', schedule);
    // The first scheduled crawl is one period from now: the site was usually just crawled.
    set(
      'next_crawl_at',
      schedule ? nextCrawlAt(schedule, new Date()).toISOString() : null
    );
  }
  if ('status' in body) {
    if (body.status !== 'active' && body.status !== 'paused')
      throw new HttpError(400, 'INVALID_STATUS', 'status is active or paused');
    set('status', body.status);
  }
  const config: Record<string, string[]> = {};
  for (const field of ['owned_hosts', 'excluded_hosts'] as const) {
    if (field in body) config[field] = parseHosts(body[field], field);
  }
  if (Object.keys(config).length) {
    values.push(JSON.stringify(config));
    sets.push(
      `crawl_config = coalesce(crawl_config, '{}'::jsonb) || $${values.length}::jsonb`
    );
  }
  let preference: OutputPreference | null = null;
  if ('output_preference' in body) {
    if (!isOutputPreference(body.output_preference))
      throw new HttpError(
        400,
        'INVALID_OUTPUT_PREFERENCE',
        'output_preference is rules, convert_html or remediate_pdf'
      );
    preference = body.output_preference;
    set('output_preference', preference);
  }
  if (!sets.length)
    throw new HttpError(
      400,
      'NOTHING_TO_CHANGE',
      'send name, schedule, status, owned_hosts, excluded_hosts or output_preference'
    );
  const { site, changed } = await withTenant(
    env,
    principal.tenantId,
    async (tx) => {
      // Read the stored preference under a row lock, so only a real change re-triages.
      let previous: string | null = null;
      if (preference !== null) {
        const current = await tx.query<{ output_preference: string }>(
          'SELECT output_preference FROM sites WHERE id = $1 FOR UPDATE',
          [siteId]
        );
        if (!current[0]) throw notFound('site');
        previous = current[0].output_preference;
      }
      const rows = await tx.query(
        `UPDATE sites SET ${sets.join(', ')} WHERE id = $1 RETURNING ${SITE_COLUMNS}`,
        values
      );
      if (!rows[0]) throw notFound('site');
      return {
        site: rows[0],
        changed: preference !== null && preference !== previous,
      };
    }
  );
  // The new preference changes decisions: re-run the rules once the update has committed.
  const triage = changed
    ? await retriageSite(env, principal.tenantId, siteId, 'a preference change')
    : null;
  return json({ site, triage });
}

async function override(
  env: Env,
  principal: Principal,
  itemId: string,
  request: Request
): Promise<Response> {
  const body = await readBody(request);
  const decision = body.decision;
  if (
    typeof decision !== 'string' ||
    !(DECISIONS as readonly string[]).includes(decision)
  )
    throw new HttpError(400, 'INVALID_DECISION', 'unknown decision');
  const note =
    typeof body.note === 'string' && body.note.trim()
      ? body.note.trim().slice(0, 2000)
      : null;
  const priority = body.priority;
  if (
    priority !== undefined &&
    priority !== null &&
    !(
      Number.isInteger(priority) &&
      (priority as number) >= 1 &&
      (priority as number) <= 5
    )
  )
    throw new HttpError(400, 'INVALID_PRIORITY', 'priority is 1 to 5');
  if (!principal.userId && !principal.apiKeyId)
    throw new HttpError(403, 'FORBIDDEN', 'an override needs a named caller');

  const row = await withTenant(env, principal.tenantId, async (tx) => {
    const items = await tx.query<{ page_count: number | null }>(
      'SELECT page_count FROM inventory_items WHERE id = $1 FOR UPDATE',
      [itemId]
    );
    if (!items[0]) throw notFound('item');
    const previous = (
      await tx.query<{
        decision: string;
        proposal: string | null;
        priority: number;
        rules_version: string | null;
      }>(
        `SELECT decision, proposal, priority, rules_version FROM triage_decisions
          WHERE inventory_item_id = $1 ORDER BY decided_at DESC, id DESC LIMIT 1`,
        [itemId]
      )
    )[0];
    const plan = await tenantPlan(tx);
    // A staff "review" keeps the path the rules proposed, so it is still priced.
    const proposal =
      decision === 'review'
        ? (previous?.proposal ??
          (previous && previous.decision !== 'review'
            ? previous.decision
            : null))
        : null;
    const [cost, manual] = estimate(
      decision,
      plan,
      items[0].page_count,
      proposal
    );
    const inserted = await tx.query(
      `INSERT INTO triage_decisions (tenant_id, inventory_item_id, decision, proposal, rule_id,
         rules_version, rationale, features, estimated_cost_cents, estimated_manual_cost_cents,
         priority, decided_by, decided_by_user, decided_by_api_key, note)
       VALUES (app_current_tenant_id(), $1, $2, $3, 'STAFF', $4, $5, $6, $7, $8, $9, 'staff',
         $10, $11, $12)
       RETURNING ${DECISION_COLUMNS}`,
      [
        itemId,
        decision,
        proposal === 'review' ? null : proposal,
        previous?.rules_version ?? null,
        note ?? 'Changed by staff.',
        JSON.stringify({ previous_decision: previous?.decision ?? null }),
        cost,
        manual,
        (priority as number | null | undefined) ?? previous?.priority ?? 3,
        principal.userId,
        principal.userId ? null : (principal.apiKeyId ?? null),
        note,
      ]
    );
    const decided = inserted[0]!;
    await tx.query(
      'UPDATE inventory_items SET decision = $2, priority = $3 WHERE id = $1',
      [itemId, decided.decision, decided.priority]
    );
    return decided;
  });
  return json({ decision: row }, 201);
}

function triageGroups(tx: Tx, siteId: string): Promise<TriageGroup[]> {
  return tx.query<TriageGroup>(
    `SELECT i.decision, d.proposal, count(*)::int AS items,
            coalesce(sum(i.page_count), 0)::int AS pages,
            count(*) FILTER (WHERE i.page_count IS NULL)::int AS unknown_pages
       FROM inventory_items i ${LATEST_DECISION}
      WHERE i.site_id = $1 AND i.removed_at IS NULL
      GROUP BY i.decision, d.proposal`,
    [siteId]
  );
}

/** Documents listed in plan.pdf (services/pipeline exports/plan_pdf.py MAX_ROWS). */
export const PLAN_PDF_ROWS = 1000;

/** The JSON the pipeline Container's POST /plan-pdf renders. */
export function planPdfBody(
  site: Record<string, unknown>,
  plan: string,
  complianceDate: string | null,
  summary: TriageSummary,
  rows: PlanRow[],
  now: Date = new Date()
): Record<string, unknown> {
  const { by_decision, ...totals } = summary;
  return {
    site: { base_url: site['base_url'], name: site['name'] ?? null },
    plan,
    generated_at: now.toISOString(),
    compliance_date: complianceDate,
    totals,
    by_decision,
    rows: rows.map((r) => ({
      url: r.url,
      title: r.title,
      pages: r.page_count,
      decision: r.decision,
      priority: r.priority,
      estimated_cost_cents: estimate(
        r.decision,
        plan,
        r.page_count,
        r.proposal
      )[0],
      owner: r.owner,
    })),
  };
}

/**
 * The plan as PDF/UA-1: totals and the first PLAN_PDF_ROWS documents in the inventory's
 * order (priority, then largest first), rendered by the pipeline Container (WeasyPrint;
 * the pipeline-containers CI job checks the output with veraPDF).
 */
async function planPdf(
  env: Env,
  tenantId: string,
  siteId: string
): Promise<Response> {
  const body = await withTenant(env, tenantId, async (tx) => {
    const site = await requireSite(tx, siteId);
    const tenant = await tx.query<{
      plan: string;
      compliance_date: string | null;
    }>(
      `SELECT plan, compliance_date::text AS compliance_date
         FROM tenants WHERE id = app_current_tenant_id()`
    );
    const plan = tenant[0]?.plan ?? 'team';
    const summary = summarise(await triageGroups(tx, siteId), plan);
    const rows = await tx.query<PlanRow>(
      `SELECT i.id, i.url, i.title, i.page_count, i.decision, d.proposal, i.priority,
              d.rule_id, d.rationale, d.decided_by, i.owner, i.views_90d, i.last_seen_at
         FROM inventory_items i ${LATEST_DECISION}
        WHERE i.site_id = $1 AND i.removed_at IS NULL
        ORDER BY coalesce(i.priority, 6), coalesce(i.page_count, -1) DESC, i.id
        LIMIT ${PLAN_PDF_ROWS}`,
      [siteId]
    );
    return planPdfBody(
      site as Record<string, unknown>,
      plan,
      tenant[0]?.compliance_date ?? null,
      summary,
      rows
    );
  });
  const rendered = await callPipeline(env, '/plan-pdf', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!rendered.ok) {
    console.error('plan.pdf failed', rendered.status, await rendered.text());
    throw new HttpError(502, 'RENDER_FAILED', 'could not render the plan PDF');
  }
  return new Response(rendered.body, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="plan-${siteId}.pdf"`,
      'cache-control': 'private, no-store',
    },
  });
}

function planCsv(env: Env, tenantId: string, siteId: string): Response {
  const encoder = new TextEncoder();
  let after = '00000000-0000-0000-0000-000000000000';
  let plan = 'team';
  let started = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const rows = await withTenant(env, tenantId, async (tx) => {
          if (!started) plan = await tenantPlan(tx);
          return tx.query<PlanRow>(
            `SELECT i.id, i.url, i.title, i.page_count, i.decision, d.proposal, i.priority,
                    d.rule_id, d.rationale, d.decided_by, i.owner, i.views_90d, i.last_seen_at
               FROM inventory_items i ${LATEST_DECISION}
              WHERE i.site_id = $1 AND i.removed_at IS NULL AND i.id > $2
              ORDER BY i.id LIMIT ${CSV_PAGE}`,
            [siteId, after]
          );
        });
        if (!started) {
          controller.enqueue(encoder.encode(CSV_HEADER.join(',') + '\r\n'));
          started = true;
        }
        if (rows.length) {
          controller.enqueue(
            encoder.encode(
              rows.map((r) => planCsvLine(r, plan) + '\r\n').join('')
            )
          );
          after = rows[rows.length - 1]!.id;
        }
        if (rows.length < CSV_PAGE) controller.close();
      } catch (error) {
        console.error('plan.csv failed', error);
        controller.error(error);
      }
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="plan-${siteId}.csv"`,
    },
  });
}

/** Pages of triage run in the request after an import; a larger site finishes next crawl. */
export const IMPORT_TRIAGE_PAGES = 25;

interface TriagePage {
  items: number;
  decided: number;
  next_after: string | null;
}

/**
 * Re-run the rules over a site through the crawler's /triage-batch, at most
 * IMPORT_TRIAGE_PAGES pages in the request; a larger site finishes at its next crawl.
 * Null when no crawler is configured. A failure is logged, never thrown: the caller's
 * change is already stored. Staff decisions are kept (mpa_triage.store.triage_site).
 */
async function retriageSite(
  env: Env,
  tenantId: string,
  siteId: string,
  reason: string
): Promise<ImportResult['triage']> {
  if (!(env.CRAWLER || env.CRAWLER_URL)) return null;
  const triage = { items: 0, decided: 0, complete: false };
  let after: string | null = null;
  try {
    for (let page = 0; page < IMPORT_TRIAGE_PAGES; page++) {
      const response = await callCrawler(env, '/triage-batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tenant_id: tenantId,
          site_id: siteId,
          limit: 1000,
          ...(after ? { after } : {}),
        }),
      });
      if (!response.ok) throw new Error(`triage ${response.status}`);
      const answer = (await response.json()) as TriagePage;
      triage.items += answer.items;
      triage.decided += answer.decided;
      after = answer.next_after;
      if (!after) {
        triage.complete = true;
        break;
      }
    }
  } catch (error) {
    console.error(`triage after ${reason} failed`, error);
  }
  return triage;
}

async function importFile(
  env: Env,
  principal: Principal,
  siteId: string,
  request: Request,
  url: URL
): Promise<Response> {
  const kind = url.searchParams.get('kind');
  if (!isImportKind(kind)) {
    throw new HttpError(
      400,
      'INVALID_KIND',
      'kind must be ga4, server_log, csv, siteimprove, dubbot or popetech'
    );
  }
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_IMPORT_BYTES)
    throw new HttpError(413, 'TOO_LARGE', 'an import is at most 20 MB');
  const text = await request.text();
  if (text.length > MAX_IMPORT_BYTES)
    throw new HttpError(413, 'TOO_LARGE', 'an import is at most 20 MB');

  const result = await withTenant(env, principal.tenantId, async (tx) => {
    const site = (await requireSite(tx, siteId)) as { base_url: string };
    const read = readImport(kind, text, site.base_url, {
      url: url.searchParams.get('url_column'),
      value: url.searchParams.get('value_column'),
    });
    const applied = await applyImport(tx, siteId, kind, read, principal.userId);
    return { kind, rows: read.rows, skipped: read.skipped, ...applied };
  });

  // Re-run the rules so views and issue counts change decisions; rows whose result is the
  // same are skipped, so only the affected documents get a new decision.
  const triage =
    result.matched + result.added > 0
      ? await retriageSite(env, principal.tenantId, siteId, 'import')
      : null;
  return json({ import: { ...result, triage } }, 201);
}

export async function handleInventory(
  request: Request,
  env: Env
): Promise<Response> {
  const url = new URL(request.url);
  const route = matchInventoryRoute(request.method, url.pathname);
  if (!route)
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'no such method here');
  if ('siteId' in route && !isUuid(route.siteId)) throw notFound('site');
  if ('itemId' in route && !isUuid(route.itemId)) throw notFound('item');

  const principal = await authenticate(request, env);
  const write =
    route.kind === 'import' ||
    route.kind === 'update_site' ||
    (route.kind === 'sites' && route.method === 'POST') ||
    (route.kind === 'decisions' && route.method === 'POST');
  requirePermission(
    principal,
    route.kind === 'decisions' && write
      ? 'triage:write'
      : write
        ? 'inventory:write'
        : 'inventory:read'
  );
  const { tenantId } = principal;

  switch (route.kind) {
    case 'sites': {
      if (route.method === 'POST') return createSite(env, principal, request);
      const sites = await withTenant(env, tenantId, (tx) =>
        tx.query(`SELECT ${SITE_COLUMNS} FROM sites ORDER BY created_at, id`)
      );
      return json({ sites });
    }
    case 'site': {
      const body = await withTenant(env, tenantId, async (tx) => {
        const site = await requireSite(tx, route.siteId);
        const crawls = await tx.query(
          `SELECT id, status, started_at, finished_at, pages_fetched, pdfs_found, pdfs_new,
                  pdfs_changed, pdfs_removed, errors, created_at
             FROM crawls WHERE site_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [route.siteId]
        );
        // Hosts the site links PDFs on that are not counted as its own: candidates
        // for owned_hosts (a SharePoint the crawler did not recognise, a partner).
        const suggestions = await tx.query(
          `SELECT lower(substring(url from '^https?://([^/:?#]+)')) AS host,
                  count(*)::int AS documents
             FROM inventory_items
            WHERE site_id = $1 AND removed_at IS NULL
              AND 'external' = ANY (source_flags)
              AND NOT ('owned_host' = ANY (source_flags))
            GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 20`,
          [route.siteId]
        );
        return {
          site,
          last_crawl: crawls[0] ?? null,
          owned_host_suggestions: suggestions,
        };
      });
      return json(body);
    }
    case 'items': {
      const params = url.searchParams;
      const limitRaw = Number(params.get('limit') ?? 50);
      const limit = Number.isInteger(limitRaw)
        ? Math.min(Math.max(limitRaw, 1), MAX_PAGE)
        : 50;
      const query = itemsQuery({
        siteId: route.siteId,
        decision: params.get('decision'),
        remediation: params.get('remediation'),
        q: params.get('q')?.trim().slice(0, 200) || null,
        cursor: params.get('cursor'),
        limit,
      });
      const rows = await withTenant(env, tenantId, async (tx) => {
        await requireSite(tx, route.siteId);
        return tx.query<
          RemediationColumns & {
            id: string;
            priority: number | null;
            page_count: number | null;
          }
        >(query.text, query.values);
      });
      const more = rows.length > limit;
      const items = rows.slice(0, limit).map(withRemediation);
      return json({
        items,
        next_cursor:
          more && items.length ? encodeCursor(items[items.length - 1]!) : null,
      });
    }
    case 'triage': {
      const body = await withTenant(env, tenantId, async (tx) => {
        await requireSite(tx, route.siteId);
        const plan = await tenantPlan(tx);
        return {
          plan,
          ...summarise(await triageGroups(tx, route.siteId), plan),
        };
      });
      return json(body);
    }
    case 'plan_pdf':
      return planPdf(env, tenantId, route.siteId);
    case 'update_site':
      return updateSite(env, principal, route.siteId, request);
    case 'import':
      return importFile(env, principal, route.siteId, request, url);
    case 'plan': {
      await withTenant(env, tenantId, (tx) => requireSite(tx, route.siteId));
      return planCsv(env, tenantId, route.siteId);
    }
    case 'item': {
      const query = itemQuery(route.itemId);
      const rows = await withTenant(env, tenantId, (tx) =>
        tx.query<RemediationColumns>(query.text, query.values)
      );
      if (!rows[0]) throw notFound('item');
      return json({ item: withRemediation(rows[0]) });
    }
    case 'decisions': {
      if (route.method === 'POST')
        return override(env, principal, route.itemId, request);
      const decisions = await withTenant(env, tenantId, async (tx) => {
        const items = await tx.query(
          'SELECT id FROM inventory_items WHERE id = $1',
          [route.itemId]
        );
        if (!items[0]) throw notFound('item');
        return tx.query(
          `SELECT ${DECISION_COLUMNS} FROM triage_decisions WHERE inventory_item_id = $1
            ORDER BY decided_at DESC, id DESC`,
          [route.itemId]
        );
      });
      return json({ decisions });
    }
  }
}
