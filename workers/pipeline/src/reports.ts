// The conformance report for a whole organization (Remediation Pipeline PRD Feature 5: "a
// tenant-wide conformance report (CSV and PDF) in the dashboard"). One row per document, from
// its current job: what the validator found, what is still waiting for review, and the
// evidence pack that proves it. Nothing here is a score: every figure is the validator's or
// the review queue's own.
//
//   GET /v1/reports/conformance        {totals, documents[]} (latest 500)       jobs:read
//   GET /v1/reports/conformance.csv    every document, as CSV                   jobs:read
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import { withTenant } from './db.ts';
import type { Env } from './env.ts';
import { csvField } from './inventory.ts';

export const isReportPath = (pathname: string): boolean =>
  /^\/v1\/reports(\/|$)/.test(pathname);

export interface ConformanceRow extends Record<string, unknown> {
  document_id: string;
  title: string | null;
  document_status: string;
  job_id: string | null;
  job_status: string | null;
  profile: string | null;
  page_count: number | null;
  failed_pages: number[] | null;
  validation: {
    status?: string;
    compliant?: boolean;
    failed_rules?: number;
    failed_checks?: number;
  } | null;
  open_review: number;
  manifest_sha256: string | null;
  completed_at: string | null;
}

/** What the validator said, in words a reader of the report understands. */
export function validatorResult(row: ConformanceRow): string {
  const v = row.validation;
  if (!v || v.status === 'not_run' || v.status === 'skipped') return 'Not run';
  if (v.status === 'error') return 'Validator error';
  if (v.compliant === true) return 'Passed';
  if (v.compliant === false)
    return `Failed ${v.failed_rules ?? '?'} rule${v.failed_rules === 1 ? '' : 's'}`;
  return 'Unknown';
}

export function totals(rows: readonly ConformanceRow[]) {
  const count = (test: (r: ConformanceRow) => boolean) =>
    rows.filter(test).length;
  return {
    documents: rows.length,
    pages: rows.reduce((n, r) => n + (r.page_count ?? 0), 0),
    passed: count((r) => r.validation?.compliant === true),
    failed_validation: count((r) => r.validation?.compliant === false),
    not_validated: count(
      (r) =>
        !r.validation ||
        (r.validation.compliant !== true && r.validation.compliant !== false)
    ),
    verified: count((r) => r.document_status === 'verified'),
    open_review: rows.reduce((n, r) => n + r.open_review, 0),
    partial: count((r) => r.job_status === 'partial'),
    failed: count((r) => r.job_status === 'failed'),
    with_evidence: count((r) => !!r.manifest_sha256),
  };
}

export const CSV_COLUMNS = [
  'document_id',
  'title',
  'document_status',
  'profile',
  'page_count',
  'pages_not_fixed',
  'validator',
  'failed_rules',
  'open_review_items',
  'evidence_manifest_sha256',
  'completed_at',
  'job_id',
] as const;

export function csvLine(row: ConformanceRow): string {
  const values: Record<(typeof CSV_COLUMNS)[number], unknown> = {
    document_id: row.document_id,
    title: row.title,
    document_status: row.document_status,
    profile: row.profile,
    page_count: row.page_count,
    pages_not_fixed: (row.failed_pages ?? []).join(' '),
    validator: validatorResult(row),
    failed_rules: row.validation?.failed_rules ?? '',
    open_review_items: row.open_review,
    evidence_manifest_sha256: row.manifest_sha256,
    completed_at: row.completed_at,
    job_id: row.job_id,
  };
  return CSV_COLUMNS.map((c) => csvField(values[c])).join(',');
}

const QUERY = `
  SELECT d.id AS document_id, d.title, d.status AS document_status,
         j.id AS job_id, j.status AS job_status, j.profile, j.page_count, j.failed_pages,
         j.validation, j.completed_at,
         (SELECT count(*)::int FROM review_items r
           WHERE r.job_id = j.id AND r.status = 'open') AS open_review,
         e.manifest_sha256
    FROM documents d
    LEFT JOIN jobs j ON j.id = d.current_job_id
    LEFT JOIN LATERAL (
      SELECT manifest_sha256 FROM evidence_packs
       WHERE job_id = j.id ORDER BY revision DESC LIMIT 1
    ) e ON true
   WHERE j.id IS NOT NULL
   ORDER BY coalesce(j.completed_at, j.created_at) DESC, d.id
   LIMIT $1`;

export async function handleReports(
  request: Request,
  env: Env
): Promise<Response> {
  const principal = await authenticate(request, env);
  requirePermission(principal, 'jobs:read');
  if (request.method !== 'GET')
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');
  const { pathname } = new URL(request.url);

  if (pathname === '/v1/reports/conformance') {
    const rows = await withTenant(env, principal.tenantId, (tx) =>
      tx.query<ConformanceRow>(QUERY, [100_000])
    );
    return json({
      generated_at: new Date().toISOString(),
      totals: totals(rows),
      documents: rows.slice(0, 500).map((r) => ({
        ...r,
        validator: validatorResult(r),
      })),
      truncated: rows.length > 500,
    });
  }
  if (pathname === '/v1/reports/conformance.csv') {
    const rows = await withTenant(env, principal.tenantId, (tx) =>
      tx.query<ConformanceRow>(QUERY, [100_000])
    );
    const body = [CSV_COLUMNS.join(','), ...rows.map(csvLine)].join('\r\n');
    const day = new Date().toISOString().slice(0, 10);
    return new Response(`${body}\r\n`, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="conformance-${day}.csv"`,
      },
    });
  }
  throw new HttpError(404, 'NOT_FOUND', 'no such report');
}
