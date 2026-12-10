/**
 * The review queue (workers/pipeline/src/review.ts), the conformance report
 * (reports.ts) and the audit log (audit.ts), through the /api/pipeline proxy.
 */
import { call } from '@/lib/inventory';

export const REVIEW_KINDS: Record<string, string> = {
  alt_text: 'Alt text',
  ocr_page: 'Scanned page text',
  reading_order: 'Reading order',
  heading_level: 'Heading level',
  table_header: 'Table headers',
  list_structure: 'List structure',
  language: 'Language',
  link_text: 'Link text',
};

export type ReviewStatus = 'open' | 'approved' | 'edited' | 'rejected';

export interface ReviewItem {
  id: string;
  job_id: string;
  document_id: string;
  document_title: string | null;
  element_ref: string;
  page: number | null;
  kind: string;
  proposed: {
    alt?: string | null;
    decorative?: boolean | null;
    long_description?: string | null;
    model?: string | null;
    note?: string | null;
    words?: number;
    engine?: string;
    lang?: string;
    [key: string]: unknown;
  };
  confidence: number | null;
  status: ReviewStatus;
  resolution: {
    action: string;
    alt?: string;
    decorative?: boolean;
    note?: string;
    /** Set by the review run: whether the edit reached the delivered PDF. */
    applied?: boolean;
  } | null;
  resolved_at: string | null;
  resolved_by_email: string | null;
  created_at: string;
}

export interface ReviewSummary {
  open: number;
  by_kind: Record<string, number>;
  jobs: { job_id: string; document_title: string | null; open: number }[];
}

export type ReviewAnswer =
  | { action: 'approve' | 'reject'; note?: string }
  | { action: 'edit'; alt: string; decorative: boolean; note?: string };

export interface ConformanceDocument {
  document_id: string;
  title: string | null;
  document_status: string;
  job_id: string;
  job_status: string;
  profile: string;
  page_count: number | null;
  failed_pages: number[] | null;
  validator: string;
  open_review: number;
  manifest_sha256: string | null;
  completed_at: string | null;
}

export interface ConformanceReport {
  generated_at: string;
  totals: {
    documents: number;
    pages: number;
    passed: number;
    failed_validation: number;
    not_validated: number;
    verified: number;
    open_review: number;
    partial: number;
    failed: number;
    with_evidence: number;
  };
  documents: ConformanceDocument[];
  truncated: boolean;
}

export interface AuditEntry {
  id: string;
  occurred_at: string;
  actor: string;
  action: string;
  target_table: string;
  target_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

const qs = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) search.set(k, v);
  const text = search.toString();
  return text ? `?${text}` : '';
};

export const reviewApi = {
  items: (params: {
    status?: 'open' | 'resolved' | 'all';
    kind?: string;
    job_id?: string;
    cursor?: string;
  }) =>
    call<{ items: ReviewItem[]; next_cursor: string | null }>(
      `/v1/review${qs(params)}`
    ),
  summary: () => call<ReviewSummary>('/v1/review/summary'),
  answer: (id: string, answer: ReviewAnswer) =>
    call<{ item: ReviewItem; job_open: number; document_verified: boolean }>(
      `/v1/review/${id}`,
      { method: 'POST', body: JSON.stringify(answer) }
    ),
  conformance: () => call<ConformanceReport>('/v1/reports/conformance'),
  conformanceCsvUrl: '/api/pipeline/v1/reports/conformance.csv',
  audit: (params: { before?: string; action?: string }) =>
    call<{ entries: AuditEntry[]; next_before: string | null }>(
      `/v1/audit${qs(params)}`
    ),
};

/** A page of a job, as the describe step left it (or as tagged, if not described). */
export const pageUrl = (jobId: string, page: number, variant = 'described') =>
  `/api/pipeline/v1/jobs/${jobId}/pages/${page}/${variant}`;

export const evidenceUrl = (jobId: string) =>
  `/api/pipeline/v1/jobs/${jobId}/evidence`;
