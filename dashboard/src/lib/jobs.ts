/**
 * Remediation jobs, read from and sent to the pipeline Worker's jobs API
 * (workers/pipeline, `/v1/jobs`) through this app's /api/pipeline proxy.
 *
 * Every upload starts the `remediate` Workflow. Nothing here invents a score:
 * what the screens show is the job's own status, its pages and the validator's
 * findings.
 */
import { ApiError, call } from '@/lib/inventory';

export { ApiError };

export type JobStatus =
  | 'waiting'
  | 'queued'
  | 'splitting'
  | 'processing_pages'
  | 'merging'
  | 'validating'
  | 'qa'
  | 'evidence'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled';

export const TERMINAL: JobStatus[] = [
  'completed',
  'partial',
  'failed',
  'cancelled',
];

export const isDone = (status: JobStatus): boolean => TERMINAL.includes(status);

export const STATUS_LABELS: Record<JobStatus, string> = {
  waiting: 'Waiting for a slot',
  queued: 'Queued',
  splitting: 'Splitting pages',
  processing_pages: 'Fixing pages',
  merging: 'Putting pages back together',
  validating: 'Checking the result',
  qa: 'Quality checks',
  evidence: 'Writing the evidence pack',
  completed: 'Done',
  partial: 'Done, some pages failed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export type StatusTone = 'success' | 'warning' | 'error' | 'secondary';

export const statusTone = (status: JobStatus): StatusTone =>
  status === 'completed'
    ? 'success'
    : status === 'failed'
      ? 'error'
      : status === 'cancelled'
        ? 'secondary'
        : 'warning';

export const PROFILES = {
  pdf_ua1_standard: 'Accessible PDF (PDF/UA-1)',
  pdf_ua2_math: 'Accessible PDF with math (PDF/UA-2)',
  html_first: 'Accessible web page (HTML)',
  forms: 'Fillable form',
} as const;
export type ProfileId = keyof typeof PROFILES;

export const profileLabel = (profile: string): string =>
  PROFILES[profile as ProfileId] ?? profile;

export interface Validation {
  status?: 'run' | 'not_run' | 'error';
  reason?: string;
  compliant?: boolean;
  failed_rules?: number;
  failed_checks?: number;
  failures?: {
    clause?: string;
    test_number?: number;
    description?: string;
    failed_checks?: number;
  }[];
  report_key?: string;
}

export interface Job {
  id: string;
  document_id: string;
  title: string | null;
  status: JobStatus;
  profile: string;
  cache_hit: boolean;
  source_sha256: string;
  engine: { name: string; version: string | null } | null;
  page_count: number | null;
  failed_pages: number[];
  validation: Validation | null;
  error: { code: string; message: string | null } | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  links: {
    self: string;
    pages: string;
    inspect: string;
    output?: string;
    validation?: string;
  };
  pages?: {
    pending: number;
    running: number;
    succeeded: number;
    failed: number;
    skipped: number;
  };
  evidence?: {
    manifest_sha256?: string;
    evidence_prefix?: string;
    [key: string]: unknown;
  } | null;
  waiting?: { position: number; run_now_url?: string };
}

/** A file of a job, downloaded through the proxy with the session cookie. */
export const jobFileUrl = (
  jobId: string,
  file: 'output' | 'original' | 'validation'
): string => `/api/pipeline/v1/jobs/${jobId}/${file}`;

export const jobsApi = {
  list: () => call<{ jobs: Job[] }>('/v1/jobs').then((b) => b.jobs),
  get: (id: string) => call<Job>(`/v1/jobs/${id}`),
  /** Uploads one PDF and starts its job (or returns a cached result). */
  upload: async (
    file: File,
    options: { profile?: ProfileId; title?: string } = {}
  ): Promise<Job> => {
    const form = new FormData();
    form.set('file', file, file.name);
    if (options.profile) form.set('profile', options.profile);
    if (options.title) form.set('title', options.title);
    const response = await fetch('/api/pipeline/v1/jobs', {
      method: 'POST',
      credentials: 'include',
      body: form,
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) : {};
    if (!response.ok) {
      throw new ApiError(
        response.status,
        body.error_code ?? 'ERROR',
        body.message ?? `upload failed (${response.status})`
      );
    }
    return body as Job;
  },
  /** A Stripe Checkout link that runs a waiting job now. */
  runNow: (id: string) =>
    call<{ checkout_url: string }>(`/v1/jobs/${id}/run-now`, {
      method: 'POST',
    }).then((b) => b.checkout_url),
};

/** "3 of 12 pages failed" style summary from the job's page counts. */
export function pageSummary(job: Job): string {
  if (job.page_count == null) return 'Pages not counted yet';
  const failed = job.failed_pages.length;
  const pages = `${job.page_count} page${job.page_count === 1 ? '' : 's'}`;
  return failed ? `${pages}, ${failed} failed` : pages;
}

/** The validator's verdict in words, or null when the job has none yet. */
export function validationSummary(job: Job): string | null {
  const v = job.validation;
  if (!v) return null;
  if (v.status === 'not_run') return 'Not checked';
  if (v.status === 'error') return 'The check could not run';
  if (v.compliant === true) return 'Passed PDF/UA checks';
  if (v.compliant === false)
    return v.failed_rules != null
      ? `${v.failed_rules} PDF/UA rule${v.failed_rules === 1 ? '' : 's'} still failing`
      : 'Some PDF/UA checks still failing';
  return null;
}
