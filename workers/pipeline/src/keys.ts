// The canonical tenant-prefixed key layout (ADR-0008), mirroring
// services/pipeline/src/mpa_pipeline/storage/keys.py. Every R2 key this Worker reads or writes
// is built here; test/keys.test.ts checks both builders agree on shared vectors.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function uuid(value: string, field: string): string {
  const lower = value.toLowerCase();
  if (!UUID.test(lower)) throw new Error(`${field} must be a UUID`);
  return lower;
}

function hash(value: string, field: string): string {
  if (!SHA256.test(value))
    throw new Error(`${field} must be 64 lowercase hex characters`);
  return value;
}

function component(value: string, field: string): string {
  if (!COMPONENT.test(value) || value.includes('..')) {
    throw new Error(`${field} is not a safe key component`);
  }
  return value;
}

function pageNumber(value: number): string {
  if (!Number.isInteger(value) || value < 1 || value > 99_999) {
    throw new Error('page_number must be between 1 and 99999');
  }
  return String(value).padStart(5, '0');
}

export const isUuid = (value: string): boolean =>
  UUID.test(value.toLowerCase());
export const isSha256 = (value: string): boolean => SHA256.test(value);

export const incomingKey = (tenantId: string, uploadId: string): string =>
  `${uuid(tenantId, 'tenant_id')}/incoming/${component(uploadId, 'upload_id')}.pdf`;

export const originalKey = (tenantId: string, sha256: string): string =>
  `${uuid(tenantId, 'tenant_id')}/originals/${hash(sha256, 'sha256')}.pdf`;

export const artifactPrefix = (
  tenantId: string,
  sha256: string,
  recipe: string
): string =>
  `${uuid(tenantId, 'tenant_id')}/artifacts/${hash(sha256, 'sha256')}/${hash(recipe, 'recipe')}/`;

export const evidencePrefix = (
  tenantId: string,
  sha256: string,
  recipe: string,
  jobId: string
): string =>
  `${uuid(tenantId, 'tenant_id')}/evidence/${hash(sha256, 'sha256')}/${hash(recipe, 'recipe')}/${uuid(jobId, 'job_id')}/`;

export const pageKey = (
  tenantId: string,
  jobId: string,
  page: number
): string =>
  `${uuid(tenantId, 'tenant_id')}/pages/${uuid(jobId, 'job_id')}/${pageNumber(page)}.pdf`;

/** A page after the tag step, beside the split pages in the short-lived `pages` bucket. */
export const taggedPageKey = (
  tenantId: string,
  jobId: string,
  page: number
): string =>
  `${uuid(tenantId, 'tenant_id')}/pages/${uuid(jobId, 'job_id')}/tagged/${pageNumber(page)}.pdf`;

/** A scanned page after the OCR step (text layer added), before tagging. */
export const ocrPageKey = (
  tenantId: string,
  jobId: string,
  page: number
): string =>
  `${uuid(tenantId, 'tenant_id')}/pages/${uuid(jobId, 'job_id')}/ocr/${pageNumber(page)}.pdf`;

/** A tagged page after the describe step (alt text on its figures). */
export const describedPageKey = (
  tenantId: string,
  jobId: string,
  page: number
): string =>
  `${uuid(tenantId, 'tenant_id')}/pages/${uuid(jobId, 'job_id')}/described/${pageNumber(page)}.pdf`;

/** Prefix of one job's working files in the `pages` bucket. */
export const jobPagesPrefix = (tenantId: string, jobId: string): string =>
  `${uuid(tenantId, 'tenant_id')}/pages/${uuid(jobId, 'job_id')}/`;

/**
 * A comparison engine's files for one job (COMPARE_ENGINES), in the short-lived `pages` bucket:
 * `<page>.pdf` per tagged page, `output.pdf` merged and `verapdf.json`. They never reach the
 * artifacts bucket or the cache; the job's output is always the main engine's.
 */
export const comparePrefix = (
  tenantId: string,
  jobId: string,
  engine: string
): string =>
  `${jobPagesPrefix(tenantId, jobId)}compare/${component(engine, 'engine')}/`;

export const compareTaggedPageKey = (
  tenantId: string,
  jobId: string,
  engine: string,
  page: number
): string => `${comparePrefix(tenantId, jobId, engine)}${pageNumber(page)}.pdf`;
