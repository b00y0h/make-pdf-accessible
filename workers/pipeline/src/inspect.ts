// Gathers a JobInspection (inspection.ts) for `GET /v1/jobs/:id/inspect`: rows from Postgres,
// the validator result from R2 and a fresh check of the evidence pack by the pipeline
// service, which holds the evidence store and the signer's public key.
import { sealed, type SealedBucket } from './objectkeys.ts';
import { withTenant } from './db.ts';
import type { Env } from './env.ts';
import {
  type EvidenceCheck,
  type EvidenceInspection,
  type JobInspection,
  type PageTaskRow,
  type TimelineEvent,
  engineSummaries,
  maxPagesInFlight,
  pageInspections,
  reviewInspection,
  stepTimings,
  validationInspection,
} from './inspection.ts';
import { artifactPrefix } from './keys.ts';
import { callPipeline } from './pipeline.ts';
import { sha256Hex } from './recipe.ts';
import {
  type JobRow,
  TERMINAL,
  getDocument,
  getEvidencePack,
  listJobEvents,
  listPageTasks,
  listReviewItems,
} from './store.ts';

const iso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value);

function toEvent(row: Record<string, unknown>): TimelineEvent {
  return {
    id: String(row['id']),
    type: String(row['type']),
    step: (row['step'] as string | null) ?? null,
    page_number: (row['page_number'] as number | null) ?? null,
    attempt: (row['attempt'] as number | null) ?? null,
    engine: (row['engine'] as string | null) ?? null,
    duration_ms: (row['duration_ms'] as number | null) ?? null,
    error_code: (row['error_code'] as string | null) ?? null,
    detail: (row['detail'] as Record<string, unknown> | null) ?? {},
    at: iso(row['at']),
  };
}

interface PackCheck {
  ok: boolean;
  signature_valid: boolean;
  signature_alg: string;
  signing_key: string;
  checked: string[];
  mismatched: string[];
  missing: string[];
  artifacts: { path: string; sha256: string; bytes: number }[];
  manifest: Record<string, unknown>;
}

async function checkEvidence(
  env: Env,
  job: JobRow,
  prefix: string
): Promise<EvidenceCheck> {
  const empty: EvidenceCheck = {
    checked: false,
    ok: null,
    signature_valid: null,
    signature_alg: null,
    signing_key: null,
    files_checked: [],
    files_mismatched: [],
    files_missing: [],
    artifacts: [],
    manifest: null,
    error: null,
  };
  let pack: PackCheck;
  try {
    const response = await callPipeline(env, '/evidence/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ evidence_prefix: prefix }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error_code?: string;
        message?: string;
      };
      return {
        ...empty,
        error: `${body.error_code ?? response.status}: ${body.message ?? ''}`,
      };
    }
    pack = (await response.json()) as PackCheck;
  } catch (error) {
    return { ...empty, error: `pipeline service unreachable: ${error}` };
  }
  // artifacts/<path> entries name objects under the job's artifact prefix in R2.
  const base = artifactPrefix(job.tenant_id, job.source_sha256, job.recipe);
  const artifacts = await Promise.all(
    pack.artifacts.map(async (entry) => {
      const object = await sealed(env, env.ARTIFACTS).get(
        base + entry.path.replace(/^artifacts\//, '')
      );
      if (!object) return { ...entry, matches: false };
      const bytes = new Uint8Array(await object.arrayBuffer());
      return {
        ...entry,
        matches:
          bytes.byteLength === entry.bytes &&
          (await sha256Hex(bytes)) === entry.sha256,
      };
    })
  );
  return {
    checked: true,
    ok: pack.ok && artifacts.every((a) => a.matches),
    signature_valid: pack.signature_valid,
    signature_alg: pack.signature_alg,
    signing_key: pack.signing_key,
    files_checked: pack.checked,
    files_mismatched: pack.mismatched,
    files_missing: pack.missing,
    artifacts,
    manifest: pack.manifest,
    error: null,
  };
}

async function readJson(
  bucket: SealedBucket,
  key: string | undefined
): Promise<Record<string, unknown> | null> {
  if (!key) return null;
  const object = await bucket.get(key);
  if (!object) return null;
  const value = (await object.json()) as Record<string, unknown>;
  // The raw veraPDF report can be megabytes; the inspection keeps the summary.
  delete value['report'];
  return value;
}

export async function inspectJob(
  env: Env,
  tenantId: string,
  job: JobRow,
  present: Record<string, unknown>,
  base: string
): Promise<JobInspection> {
  const [document, rows, eventRows, pack, reviewRows] = await withTenant(
    env,
    tenantId,
    async (tx) =>
      [
        await getDocument(tx, job.document_id),
        await listPageTasks(tx, job.id),
        await listJobEvents(tx, job.id),
        await getEvidencePack(tx, job.id),
        await listReviewItems(tx, job.id),
      ] as const
  );
  const events = eventRows.map(toEvent);
  const done = TERMINAL.includes(job.status);
  const jobUrl = `${base}/v1/jobs/${job.id}`;
  const pages = pageInspections(
    rows as unknown as PageTaskRow[],
    events,
    (page, tagged) => ({
      source: `${jobUrl}/pages/${page}/source`,
      tagged: tagged ? `${jobUrl}/pages/${page}/tagged` : null,
    })
  ).map((p) => ({
    ...p,
    links: {
      ...p.links,
      ocr: p.ocr?.status === 'done' ? `${jobUrl}/pages/${p.page}/ocr` : null,
      described:
        p.alt_text?.status === 'done'
          ? `${jobUrl}/pages/${p.page}/described`
          : null,
    },
  }));
  const summary = job.validation as Record<string, unknown> | null;
  const report = await readJson(
    sealed(env, env.ARTIFACTS),
    summary?.['report_key'] as string | undefined
  );

  let evidence: EvidenceInspection = {
    status: 'not_run',
    evidence_prefix: null,
    manifest_sha256: null,
    retain_until: null,
    check: null,
  };
  if (pack) {
    const prefix = String(pack['evidence_prefix']);
    evidence = {
      status: 'run',
      evidence_prefix: prefix,
      manifest_sha256: String(pack['manifest_sha256']),
      retain_until: iso(pack['retain_until']),
      check: await checkEvidence(env, job, prefix),
    };
  }

  const links: Record<string, string> = {
    self: `${jobUrl}/inspect`,
    job: jobUrl,
    original: `${jobUrl}/original`,
  };
  if (done && job.output_key) links['output'] = `${jobUrl}/output`;
  if (summary?.['report_key']) links['validation'] = `${jobUrl}/validation`;
  const validation = validationInspection(summary, report);
  const remediation = job.remediation as {
    engine?: { name?: string; version?: string };
    fonts?: unknown;
  } | null;
  const engines = engineSummaries(
    pages,
    events,
    {
      engine: remediation?.engine?.name ?? env.ENGINE_NAME,
      version: remediation?.engine?.version ?? null,
      validation,
      fonts: remediation?.fonts,
    },
    (engine, validated) =>
      engine === (remediation?.engine?.name ?? env.ENGINE_NAME)
        ? {
            output: links['output'] ?? null,
            validation: links['validation'] ?? null,
          }
        : {
            output: `${jobUrl}/compare/${encodeURIComponent(engine)}/output`,
            validation: validated
              ? `${jobUrl}/compare/${encodeURIComponent(engine)}/validation`
              : null,
          }
  );

  return {
    schema_version: 'job-inspection.v1',
    job: present,
    document: document ?? null,
    steps: stepTimings(events, done),
    pages,
    page_summary: {
      total: pages.length,
      succeeded: pages.filter((p) => p.status === 'succeeded').length,
      failed: pages.filter((p) => p.status === 'failed').length,
      retried: pages.filter((p) => p.retried).length,
      max_in_flight: maxPagesInFlight(events),
    },
    events,
    validation,
    evidence,
    review: reviewInspection(reviewRows),
    engines,
    links,
  };
}
