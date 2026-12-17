// Job, page and cache rows (services/db migrations own the schema). Column names follow the
// remediation PRD: jobs.failed_pages, jobs.cache_key = tenant#sha256#recipe, page_tasks keyed
// (job_id, page_number), artifact_index unique on (tenant_id, sha256, recipe).
import type { Tx } from './db.ts';
import type { Profile } from './recipe.ts';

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

export const TERMINAL: readonly JobStatus[] = [
  'completed',
  'partial',
  'failed',
  'cancelled',
];

export type PageStatus =
  'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';

export interface JobRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  document_id: string;
  /** documents.title, joined in by getJob and listJobs. */
  title?: string | null;
  status: JobStatus;
  profile: Profile;
  engine: string | null;
  engine_version: string | null;
  validator_version: string | null;
  source_sha256: string;
  recipe: string;
  cache_key: string;
  cache_hit: boolean;
  page_count: number | null;
  failed_pages: number[] | null;
  workflow_instance_id: string | null;
  output_key: string | null;
  error_code: string | null;
  error_message: string | null;
  validation: Record<string, unknown> | null;
  remediation: Record<string, unknown> | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  updated_at: Date;
}

export const cacheKey = (
  tenantId: string,
  sha256: string,
  recipe: string
): string => `${tenantId}#${sha256}#${recipe}`;

/** tenants.plan: free, team, campus or system (services/db 0001_core). */
export async function tenantPlan(
  tx: Tx,
  tenantId: string
): Promise<string | undefined> {
  const rows = await tx.query<{ plan: string }>(
    `SELECT plan FROM tenants WHERE id = $1`,
    [tenantId]
  );
  return rows[0]?.plan;
}

export async function upsertDocument(
  tx: Tx,
  doc: {
    tenantId: string;
    sha256: string;
    byteSize: number;
    title: string | null;
  }
): Promise<string> {
  const rows = await tx.query<{ id: string }>(
    `INSERT INTO documents (tenant_id, sha256, byte_size, title, source_kind)
     VALUES ($1, $2, $3, $4, 'upload')
     ON CONFLICT (tenant_id, sha256)
       DO UPDATE SET title = COALESCE(EXCLUDED.title, documents.title), updated_at = now()
     RETURNING id`,
    [doc.tenantId, doc.sha256, doc.byteSize, doc.title]
  );
  return rows[0]!.id;
}

/** The completed artifact for these bytes and recipe, if the cache has one. */
export async function findCachedArtifact(
  tx: Tx,
  tenantId: string,
  sha256: string,
  recipe: string
): Promise<{ artifact_prefix: string; job_id: string } | undefined> {
  const rows = await tx.query<{ artifact_prefix: string; job_id: string }>(
    `SELECT artifact_prefix, job_id FROM artifact_index
     WHERE tenant_id = $1 AND sha256 = $2 AND recipe = $3 AND status = 'complete'`,
    [tenantId, sha256, recipe]
  );
  return rows[0];
}

export interface NewJob {
  id: string;
  tenantId: string;
  documentId: string;
  profile: Profile;
  engine: string;
  engineVersion: string;
  validatorVersion: string;
  sha256: string;
  recipe: string;
  requestedVia: string;
  /** The signed-in person who uploaded it; null for an API key. */
  requestedBy: string | null;
}

export async function insertJob(
  tx: Tx,
  job: NewJob,
  cacheHit?: { outputKey: string; pageCount: number | null }
): Promise<JobRow> {
  const rows = await tx.query<JobRow>(
    `INSERT INTO jobs (id, tenant_id, document_id, status, profile, engine, engine_version,
                       validator_version, source_sha256, recipe, cache_key, cache_hit,
                       page_count, output_key, requested_via, requested_by, started_at,
                       completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
             CASE WHEN $12 THEN now() END, CASE WHEN $12 THEN now() END)
     RETURNING *`,
    [
      job.id,
      job.tenantId,
      job.documentId,
      cacheHit ? 'completed' : 'queued',
      job.profile,
      job.engine,
      job.engineVersion,
      job.validatorVersion,
      job.sha256,
      job.recipe,
      cacheKey(job.tenantId, job.sha256, job.recipe),
      Boolean(cacheHit),
      cacheHit?.pageCount ?? null,
      cacheHit?.outputKey ?? null,
      job.requestedVia,
      job.requestedBy,
    ]
  );
  await tx.query(
    `UPDATE documents SET current_job_id = $2, status = $3, updated_at = now() WHERE id = $1`,
    [job.documentId, job.id, cacheHit ? 'remediated' : 'processing']
  );
  return rows[0]!;
}

export async function getJob(
  tx: Tx,
  jobId: string
): Promise<JobRow | undefined> {
  const rows = await tx.query<JobRow>(
    `SELECT j.*, d.title FROM jobs j
       LEFT JOIN documents d ON d.id = j.document_id
      WHERE j.id = $1`,
    [jobId]
  );
  return rows[0];
}

export async function listJobs(tx: Tx, limit = 50): Promise<JobRow[]> {
  return tx.query<JobRow>(
    `SELECT j.*, d.title FROM jobs j
       LEFT JOIN documents d ON d.id = j.document_id
      ORDER BY j.created_at DESC LIMIT $1`,
    [limit]
  );
}

export async function updateJob(
  tx: Tx,
  jobId: string,
  fields: Partial<
    Pick<
      JobRow,
      | 'status'
      | 'page_count'
      | 'failed_pages'
      | 'workflow_instance_id'
      | 'output_key'
      | 'error_code'
      | 'error_message'
    >
  > & { started?: boolean; completed?: boolean }
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [jobId];
  for (const [column, value] of Object.entries(fields)) {
    if (column === 'started' || column === 'completed') continue;
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  }
  if (fields.started) sets.push('started_at = COALESCE(started_at, now())');
  if (fields.completed) sets.push('completed_at = now()');
  sets.push('updated_at = now()');
  await tx.query(`UPDATE jobs SET ${sets.join(', ')} WHERE id = $1`, values);
}

export async function insertPageTasks(
  tx: Tx,
  tenantId: string,
  jobId: string,
  pages: number
): Promise<void> {
  await tx.query(
    `INSERT INTO page_tasks (job_id, tenant_id, page_number, stage, status)
     SELECT $1, $2, n, 'tag', 'pending' FROM generate_series(1, $3::int) AS n
     ON CONFLICT (job_id, page_number) DO NOTHING`,
    [jobId, tenantId, pages]
  );
}

export async function updatePageTask(
  tx: Tx,
  jobId: string,
  page: number,
  fields: {
    status: PageStatus;
    stage?: string;
    attempts?: number;
    engineMs?: number;
    errorCode?: string | null;
    errorMessage?: string | null;
  }
): Promise<void> {
  await tx.query(
    `UPDATE page_tasks SET
       status = $3,
       stage = COALESCE($4, stage),
       attempts = COALESCE($5, attempts),
       engine_ms = COALESCE($6, engine_ms),
       error_code = $7,
       error_message = $8,
       started_at = CASE WHEN $3 = 'running' THEN COALESCE(started_at, now()) ELSE started_at END,
       completed_at = CASE WHEN $3 IN ('succeeded', 'failed', 'skipped') THEN now() ELSE completed_at END,
       updated_at = now()
     WHERE job_id = $1 AND page_number = $2`,
    [
      jobId,
      page,
      fields.status,
      fields.stage ?? null,
      fields.attempts ?? null,
      fields.engineMs ?? null,
      fields.errorCode ?? null,
      fields.errorMessage ?? null,
    ]
  );
}

export async function pageSummary(
  tx: Tx,
  jobId: string
): Promise<Record<PageStatus, number>> {
  const rows = await tx.query<{ status: PageStatus; n: string }>(
    `SELECT status, count(*) AS n FROM page_tasks WHERE job_id = $1 GROUP BY status`,
    [jobId]
  );
  const summary: Record<PageStatus, number> = {
    pending: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
  };
  for (const row of rows) summary[row.status] = Number(row.n);
  return summary;
}

export async function listPageTasks(
  tx: Tx,
  jobId: string
): Promise<Record<string, unknown>[]> {
  return tx.query(
    `SELECT page_number, stage, status, attempts, engine_ms, ocr_confidence, error_code,
            error_message, started_at, completed_at
     FROM page_tasks WHERE job_id = $1 ORDER BY page_number`,
    [jobId]
  );
}

/** Record a finished artifact; a second job with the same bytes and recipe reuses it. */
export async function recordArtifact(
  tx: Tx,
  row: {
    tenantId: string;
    sha256: string;
    recipe: string;
    prefix: string;
    jobId: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO artifact_index (tenant_id, sha256, recipe, artifact_prefix, job_id, status)
     VALUES ($1, $2, $3, $4, $5, 'complete')
     ON CONFLICT (tenant_id, sha256, recipe)
       DO UPDATE SET artifact_prefix = EXCLUDED.artifact_prefix, job_id = EXCLUDED.job_id,
                     status = 'complete', updated_at = now()`,
    [row.tenantId, row.sha256, row.recipe, row.prefix, row.jobId]
  );
}

/** documents.status has no `completed`: a finished job leaves its document `remediated`. */
export const documentStatusFor = (
  job: 'completed' | 'partial' | 'failed'
): string =>
  ({ completed: 'remediated', partial: 'partial', failed: 'failed' })[job];

export async function updateDocumentAfterJob(
  tx: Tx,
  documentId: string,
  fields: {
    pageCount?: number;
    textLayer?: readonly boolean[];
    job: 'completed' | 'partial' | 'failed';
  }
): Promise<void> {
  const flags = fields.textLayer ?? [];
  const documentClass =
    flags.length === 0
      ? null
      : flags.every(Boolean)
        ? 'born_digital'
        : flags.some(Boolean)
          ? 'mixed'
          : 'scanned';
  await tx.query(
    `UPDATE documents SET page_count = COALESCE($2, page_count),
       has_text_layer = COALESCE($3, has_text_layer),
       document_class = COALESCE($4, document_class),
       status = $5, updated_at = now()
     WHERE id = $1`,
    [
      documentId,
      fields.pageCount ?? null,
      flags.length ? flags.some(Boolean) : null,
      documentClass,
      documentStatusFor(fields.job),
    ]
  );
}

export interface EvidencePackRow {
  evidence_prefix: string;
  manifest_sha256: string;
  signing_key: string;
  signature_alg: string;
  retain_until: string;
}

export async function insertEvidencePack(
  tx: Tx,
  row: EvidencePackRow & {
    tenantId: string;
    documentId: string;
    jobId: string;
    /** A review revision (2 and up) and the manifest it supersedes. */
    revision?: number;
    supersedes?: string | null;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO evidence_packs (tenant_id, document_id, job_id, evidence_prefix, manifest_sha256,
                                 signing_key, signature_alg, retain_until, revision,
                                 supersedes_sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (tenant_id, job_id, revision) DO NOTHING`,
    [
      row.tenantId,
      row.documentId,
      row.jobId,
      row.evidence_prefix,
      row.manifest_sha256,
      row.signing_key,
      row.signature_alg,
      row.retain_until,
      row.revision ?? 1,
      row.supersedes ?? null,
    ]
  );
}

export async function getEvidencePack(
  tx: Tx,
  jobId: string
): Promise<Record<string, unknown> | undefined> {
  const rows = await tx.query(
    `SELECT evidence_prefix, manifest_sha256, signing_key, signature_alg, retain_until, created_at,
            revision, supersedes_sha256
     FROM evidence_packs WHERE job_id = $1 ORDER BY revision DESC LIMIT 1`,
    [jobId]
  );
  return rows[0];
}

/** The job's timeline (job_events, mirrored from the job-events Queue), oldest first. */
export async function listJobEvents(
  tx: Tx,
  jobId: string
): Promise<Record<string, unknown>[]> {
  return tx.query(
    `SELECT id, type, step, page_number, attempt, engine, duration_ms, error_code, detail, at
     FROM job_events WHERE job_id = $1 ORDER BY at, created_at`,
    [jobId]
  );
}

export async function getDocument(
  tx: Tx,
  documentId: string
): Promise<Record<string, unknown> | undefined> {
  const rows = await tx.query(
    `SELECT id, sha256, title, filename, byte_size, page_count, has_text_layer, document_class,
            status, created_at
     FROM documents WHERE id = $1`,
    [documentId]
  );
  return rows[0];
}

/** OCR outcome of a page: its mean word confidence, or null when OCR found no words. */
export async function setPageOcr(
  tx: Tx,
  jobId: string,
  page: number,
  confidence: number | null
): Promise<void> {
  await tx.query(
    `UPDATE page_tasks SET ocr_confidence = $3, updated_at = now()
     WHERE job_id = $1 AND page_number = $2`,
    [jobId, page, confidence]
  );
}

export async function setPageAltTextCount(
  tx: Tx,
  jobId: string,
  page: number,
  count: number
): Promise<void> {
  await tx.query(
    `UPDATE page_tasks SET alt_text_count = $3, updated_at = now()
     WHERE job_id = $1 AND page_number = $2`,
    [jobId, page, count]
  );
}

export type ReviewKind =
  'alt_text' | 'ocr_page' | 'heading_level' | 'table_header' | 'reading_order';

export interface NewReviewItem {
  elementRef: string;
  proposed: Record<string, unknown>;
  confidence: number | null;
}

/**
 * Replace a page's open review items of one kind (a retried step writes them again).
 * Items a person already resolved are left alone.
 */
export async function replaceReviewItems(
  tx: Tx,
  ids: { tenantId: string; documentId: string; jobId: string },
  kind: ReviewKind,
  page: number,
  items: readonly NewReviewItem[]
): Promise<void> {
  await tx.query(
    `DELETE FROM review_items
     WHERE job_id = $1 AND kind = $2 AND status = 'open'
       AND (element_ref = $3 OR element_ref LIKE $3 || '/%')`,
    [ids.jobId, kind, `page:${page}`]
  );
  for (const item of items) {
    await tx.query(
      `INSERT INTO review_items (tenant_id, document_id, job_id, element_ref, kind, proposed, confidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        ids.tenantId,
        ids.documentId,
        ids.jobId,
        item.elementRef,
        kind,
        JSON.stringify(item.proposed),
        item.confidence,
      ]
    );
  }
}

/**
 * Replace a job's open semantic QA items (headings, tables, reading order): the QA step
 * runs once over the merged file, so a retry writes the whole set again.
 */
export async function replaceQaReviewItems(
  tx: Tx,
  ids: { tenantId: string; documentId: string; jobId: string },
  items: readonly (NewReviewItem & { kind: ReviewKind })[]
): Promise<void> {
  await tx.query(
    `DELETE FROM review_items
     WHERE job_id = $1 AND status = 'open'
       AND kind IN ('heading_level', 'table_header', 'reading_order')`,
    [ids.jobId]
  );
  for (const item of items) {
    await tx.query(
      `INSERT INTO review_items (tenant_id, document_id, job_id, element_ref, kind, proposed, confidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        ids.tenantId,
        ids.documentId,
        ids.jobId,
        item.elementRef,
        item.kind,
        JSON.stringify(item.proposed),
        item.confidence,
      ]
    );
  }
}

export async function listReviewItems(
  tx: Tx,
  jobId: string
): Promise<Record<string, unknown>[]> {
  return tx.query(
    `SELECT id, element_ref, kind, proposed, confidence, status, created_at
     FROM review_items WHERE job_id = $1
     ORDER BY kind, confidence NULLS FIRST, element_ref`,
    [jobId]
  );
}
