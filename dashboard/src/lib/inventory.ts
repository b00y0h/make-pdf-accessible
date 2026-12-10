/**
 * The Inventory, Triage and Plan screens' data, read from the pipeline Worker
 * through this app's /api/pipeline proxy (src/lib/pipeline-proxy.ts).
 */

export const DECISIONS = [
  'remediate_pdf',
  'convert_html',
  'review',
  'archive',
  'delete',
  'exempt_third_party',
  'exempt_archived',
  'keep_as_is',
] as const;
export type Decision = (typeof DECISIONS)[number];

export const DECISION_LABELS: Record<Decision | 'none', string> = {
  remediate_pdf: 'Remediate PDF',
  convert_html: 'Convert to HTML',
  review: 'Needs review',
  archive: 'Archive',
  delete: 'Delete',
  exempt_third_party: 'Exempt (third party)',
  exempt_archived: 'Exempt (archived)',
  keep_as_is: 'Keep as is',
  none: 'Not triaged yet',
};

export const decisionLabel = (decision: string | null | undefined): string =>
  DECISION_LABELS[(decision ?? 'none') as Decision | 'none'] ??
  decision ??
  DECISION_LABELS.none;

export interface Site {
  id: string;
  name: string | null;
  base_url: string;
  status: string;
  schedule: Schedule | null;
  next_crawl_at: string | null;
  last_crawled_at: string | null;
  /** The per-site override of the HTML-first default (ADR-0005). */
  output_preference: OutputPreference;
}

/**
 * What triage does with a site's documents: `rules` lets the triage rules decide; the
 * other two apply to every document with a text layer, after the exclusion rules.
 */
export const OUTPUT_PREFERENCES = {
  rules: 'Use the triage rules',
  convert_html: 'Prefer accessible web pages',
  remediate_pdf: 'Keep as PDF',
} as const;
export type OutputPreference = keyof typeof OUTPUT_PREFERENCES;

/** Scheduled re-crawls: the pipeline crawls the site again on this cadence. */
export const SCHEDULES = {
  daily: 'Every day',
  weekly: 'Every week',
  monthly: 'Every month',
} as const;
export type Schedule = keyof typeof SCHEDULES;

export interface Crawl {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
  pages_fetched: number;
  pdfs_found: number;
  pdfs_new: number;
  pdfs_changed: number;
  pdfs_removed: number;
  errors: number;
  started_at: string | null;
  finished_at: string | null;
}

/**
 * Where a document stands after triage (ADR-0005 U2), derived by the pipeline Worker from
 * the tenant's document and its verified publications: `published` once a publish-back is
 * verified, `remediated` when the document is done, `in_progress` while a job runs.
 */
export const REMEDIATION_LABELS = {
  published: 'Published',
  remediated: 'Remediated',
  in_progress: 'In progress',
} as const;
export type RemediationStatus = keyof typeof REMEDIATION_LABELS;
/** The filter value for items with no remediation status. */
export const NO_REMEDIATION_LABEL = 'Not remediated yet';

export interface Remediation {
  status: RemediationStatus;
  document_id: string;
  job_id: string | null;
  /** The published page; set only when the status is `published`. */
  publication_url: string | null;
  verified_at: string | null;
}

export const remediationLabel = (
  remediation: Remediation | null | undefined
): string =>
  remediation
    ? (REMEDIATION_LABELS[remediation.status] ?? remediation.status)
    : NO_REMEDIATION_LABEL;

export interface InventoryItem {
  id: string;
  url: string;
  title: string | null;
  page_count: number | null;
  byte_size: number | null;
  has_text_layer: boolean | null;
  is_tagged: boolean | null;
  is_form: boolean | null;
  document_class: string;
  decision: Decision | null;
  priority: number | null;
  owner: string | null;
  views_90d: number | null;
  inbound_page_count: number;
  last_seen_at: string;
  remediation: Remediation | null;
}

export interface DecisionRow {
  id: string;
  decision: Decision;
  proposal: Decision | null;
  rule_id: string;
  rationale: string;
  citation: string | null;
  decided_by: 'rules' | 'staff';
  note: string | null;
  priority: number;
  estimated_cost_cents: number;
  decided_at: string;
}

export interface DecisionTotals {
  items: number;
  pages: number;
  unknown_pages: number;
  estimated_cost_cents: number;
  estimated_manual_cost_cents: number;
}

export interface TriageSummary extends Omit<DecisionTotals, 'unknown_pages'> {
  plan: string;
  by_decision: Record<string, DecisionTotals>;
}

export const IMPORT_KINDS = {
  ga4: 'Google Analytics 4 pages export (views)',
  server_log: 'Web server access log (PDF downloads)',
  csv: 'Other CSV with URL and views columns',
  siteimprove: 'Siteimprove export (issues)',
  dubbot: 'DubBot export (issues)',
  popetech: 'Pope Tech export (issues)',
} as const;
export type ImportKind = keyof typeof IMPORT_KINDS;

export interface ImportResult {
  kind: ImportKind;
  rows: number;
  skipped: number;
  urls: number;
  matched: number;
  added: number;
  triage: { items: number; decided: number; complete: boolean } | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

const BASE = '/api/pipeline';

/** A JSON request to the pipeline Worker through the proxy; throws ApiError. */
export async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new ApiError(
      response.status,
      body.error_code ?? 'ERROR',
      body.message ?? `request failed (${response.status})`
    );
  }
  return body as T;
}

export const inventoryApi = {
  sites: () => call<{ sites: Site[] }>('/v1/sites').then((b) => b.sites),
  site: (id: string) =>
    call<{ site: Site; last_crawl: Crawl | null }>(`/v1/sites/${id}`),
  addSite: (baseUrl: string, name?: string) =>
    call<{ site: Site }>('/v1/sites', {
      method: 'POST',
      body: JSON.stringify({ base_url: baseUrl, name }),
    }).then((b) => b.site),
  updateSite: (
    siteId: string,
    changes: {
      name?: string | null;
      schedule?: Schedule | null;
      output_preference?: OutputPreference;
    }
  ) =>
    call<{ site: Site }>(`/v1/sites/${siteId}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    }).then((b) => b.site),
  startCrawl: (siteId: string) =>
    call<{ crawl: Crawl }>(`/v1/sites/${siteId}/crawls`, { method: 'POST' }),
  crawl: (id: string) =>
    call<{ crawl: Crawl }>(`/v1/crawls/${id}`).then((b) => b.crawl),
  items: (
    siteId: string,
    query: {
      decision?: string;
      /** published, remediated, in_progress or none */
      remediation?: string;
      q?: string;
      cursor?: string;
      limit?: number;
    }
  ) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params.set(key, String(value));
    }
    const qs = params.toString();
    return call<{ items: InventoryItem[]; next_cursor: string | null }>(
      `/v1/sites/${siteId}/inventory${qs ? `?${qs}` : ''}`
    );
  },
  triage: (siteId: string) => call<TriageSummary>(`/v1/sites/${siteId}/triage`),
  decisions: (itemId: string) =>
    call<{ decisions: DecisionRow[] }>(
      `/v1/inventory/items/${itemId}/decisions`
    ).then((b) => b.decisions),
  override: (
    itemId: string,
    body: { decision: Decision; note?: string; priority?: number }
  ) =>
    call<{ decision: DecisionRow }>(`/v1/inventory/items/${itemId}/decisions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }).then((b) => b.decision),
  importFile: (siteId: string, kind: ImportKind, text: string) =>
    call<{ import: ImportResult }>(
      `/v1/sites/${siteId}/imports?kind=${encodeURIComponent(kind)}`,
      { method: 'POST', body: text, headers: { 'content-type': 'text/csv' } }
    ).then((b) => b.import),
  planCsvUrl: (siteId: string) => `${BASE}/v1/sites/${siteId}/plan.csv`,
  planPdfUrl: (siteId: string) => `${BASE}/v1/sites/${siteId}/plan.pdf`,
};

export const formatUsd = (cents: number): string =>
  (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: cents >= 100_000 ? 0 : 2,
  });

/** Decisions whose work we charge for, in the order the plan lists them. */
export const PAID: readonly string[] = [
  'remediate_pdf',
  'convert_html',
  'review',
];

export interface WhatIf {
  /** Leave items still under review out of the estimate. */
  excludeReview: boolean;
  /** Count items triage would delete or archive as remediation instead. */
  keepRetired: boolean;
}

/**
 * Totals with the what-if choices applied. Retired items (delete, archive) kept
 * are priced at the plan's average paid price per page.
 */
export function applyWhatIf(summary: TriageSummary, whatIf: WhatIf) {
  const by = summary.by_decision;
  const paidPages = PAID.reduce((n, d) => n + (by[d]?.pages ?? 0), 0);
  const paidCost = PAID.reduce(
    (n, d) => n + (by[d]?.estimated_cost_cents ?? 0),
    0
  );
  const perPage = paidPages ? paidCost / paidPages : 0;
  let pages = paidPages;
  let cost = paidCost;
  if (whatIf.excludeReview && by.review) {
    pages -= by.review.pages;
    cost -= by.review.estimated_cost_cents;
  }
  if (whatIf.keepRetired) {
    const retired = (by.delete?.pages ?? 0) + (by.archive?.pages ?? 0);
    pages += retired;
    cost += Math.round(retired * perPage);
  }
  const manual = pages * 500;
  return { pages, cost, manual, saved: Math.max(manual - cost, 0) };
}
