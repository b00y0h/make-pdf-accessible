// The jobs API (Pipeline Spec 5): ingest runs here, before any Workflow exists. It hashes the
// bytes, rejects encrypted PDFs, looks up the content-hash cache (ADR-0001) and only then
// starts a `remediate` instance. A cache hit completes the job without one.
//
//   POST /v1/jobs                    upload a PDF (raw application/pdf body, or multipart `file`)
//   GET  /v1/jobs                    recent jobs
//   GET  /v1/jobs/:id                one job, with page counts, validation and evidence
//   GET  /v1/jobs/:id/pages          page_tasks rows
//   GET  /v1/jobs/:id/output         the remediated PDF (html_first: the HTML page)
//   GET  /v1/jobs/:id/validation     the validator report, when one was produced
//   GET  /v1/jobs/:id/inspect        everything about the job in one JSON (inspection.ts):
//                                    step timings, pages with attempts, veraPDF rule
//                                    failures and a fresh check of the evidence pack
//   GET  /v1/jobs/:id/original       the uploaded PDF
//   GET  /v1/jobs/:id/evidence       the signed evidence pack as a zip, with the public key
//   GET  /v1/jobs/:id/pages/:n/source  one page as split
//   GET  /v1/jobs/:id/pages/:n/tagged  one page after the tag step
//   GET  /v1/jobs/:id/pages/:n/ocr     a scanned page after OCR (text layer added)
//   GET  /v1/jobs/:id/pages/:n/described  one page after the describe step (alt text)
//   GET  /v1/jobs/:id/pages/:n/tagged?engine=E  the page as comparison engine E tagged it
//   GET  /v1/jobs/:id/compare/:engine/output      comparison engine's merged PDF
//   GET  /v1/jobs/:id/compare/:engine/validation  its veraPDF report
//
// Every route needs an API key or a signed-in session (auth.ts): reads need jobs:read and an
// upload needs jobs:write. The tenant always comes from the key or the person's membership.
import { sealed, type SealedBucket } from './objectkeys.ts';
import { FREE_PAGES_USED, overAllowance, pagesUsed } from './allowance.ts';
import { runNowCheckout, runNowCheckoutUrl } from './billing.ts';
import {
  holdIfBusy,
  keepParams,
  runNowPath,
  startWaiting,
  startWorkflow,
  waitingDetail,
  waitingPosition,
} from './jobqueue.ts';
import { planLimits, TIERS } from './limits.ts';
import { notifyWaiting } from './notify.ts';
import { callPipeline } from './pipeline.ts';
import { Buffer } from 'node:buffer';
import { type Principal, authenticate, requirePermission } from './auth.ts';
import { withTenant } from './db.ts';
import { type Env, type Tier, isLocal } from './env.ts';
import { assertNotBeingDeleted } from './deletions.ts';
import { jobEvent } from './events.ts';
import { inspectJob } from './inspect.ts';
import {
  describedPageKey,
  isUuid,
  ocrPageKey,
  originalKey,
  pageKey,
  taggedPageKey,
  comparePrefix,
  compareTaggedPageKey,
} from './keys.ts';
import {
  PROFILES,
  type Profile,
  computeRecipe,
  recipeInputsFor,
  sha256Hex,
} from './recipe.ts';
import type { RemediateParams } from './remediate.ts';
import {
  type JobRow,
  TERMINAL,
  findCachedArtifact,
  getEvidencePack,
  getJob,
  insertJob,
  listJobs,
  listPageTasks,
  pageSummary,
  tenantPlan,
  upsertDocument,
} from './store.ts';

const DEFAULT_MAX_UPLOAD = 100 * 1024 * 1024;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string,
    message: string
  ) {
    super(message);
  }
}

export const json = (
  value: unknown,
  status = 200,
  headers: HeadersInit = {}
): Response =>
  new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });

/** True when the PDF declares encryption: its trailer references an /Encrypt dictionary. */
export function looksEncrypted(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(
    '/Encrypt'
  );
}

export const isPdf = (bytes: Uint8Array): boolean =>
  Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    Math.min(bytes.byteLength, 1024)
  ).includes('%PDF-');

interface Upload {
  bytes: Uint8Array;
  filename: string | null;
  fields: URLSearchParams;
}

async function readUpload(request: Request, env: Env): Promise<Upload> {
  const max = Number(env.MAX_UPLOAD_BYTES ?? DEFAULT_MAX_UPLOAD);
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > max)
    throw new HttpError(413, 'TOO_LARGE', `the limit is ${max} bytes`);
  const fields = new URL(request.url).searchParams;
  const type = request.headers.get('content-type') ?? '';
  let bytes: Uint8Array;
  let filename: string | null = null;
  if (type.startsWith('multipart/form-data')) {
    const form = await request.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') {
      throw new HttpError(
        400,
        'FILE_REQUIRED',
        'send the PDF in a form field named file'
      );
    }
    bytes = new Uint8Array(await file.arrayBuffer());
    filename = file.name || null;
    for (const [key, value] of form.entries()) {
      if (key !== 'file' && typeof value === 'string' && value !== '')
        fields.set(key, value);
    }
  } else {
    bytes = new Uint8Array(await request.arrayBuffer());
    filename = request.headers.get('x-filename');
  }
  if (bytes.byteLength > max)
    throw new HttpError(413, 'TOO_LARGE', `the limit is ${max} bytes`);
  if (bytes.byteLength === 0)
    throw new HttpError(400, 'EMPTY_UPLOAD', 'the upload is empty');
  return { bytes, filename, fields };
}

function profileOf(fields: URLSearchParams): Profile {
  const profile = (fields.get('profile') ?? 'pdf_ua1_standard') as Profile;
  if (!PROFILES.includes(profile)) {
    throw new HttpError(
      400,
      'INVALID_PROFILE',
      `profile must be one of ${PROFILES.join(', ')}`
    );
  }
  return profile;
}

/** The tenant's plan sets page concurrency; locally a request may pick another tier to test. */
function tierOf(
  fields: URLSearchParams,
  env: Env,
  plan: string | undefined
): Tier {
  const requested = isLocal(env) ? fields.get('tier') : null;
  const tier = (requested || plan || env.DEFAULT_TIER || 'free') as Tier;
  if (!TIERS.includes(tier))
    throw new HttpError(
      400,
      'INVALID_TIER',
      `tier must be one of ${TIERS.join(', ')}`
    );
  return tier;
}

function debugFailPages(
  fields: URLSearchParams,
  env: Env
): number[] | undefined {
  const raw = fields.get('debug_fail_pages');
  if (!raw) return undefined;
  if (!isLocal(env))
    throw new HttpError(400, 'NOT_ALLOWED', 'debug_fail_pages is local only');
  const pages = raw.split(',').map((s) => Number(s.trim()));
  if (pages.some((n) => !Number.isInteger(n) || n < 1)) {
    throw new HttpError(
      400,
      'INVALID_INPUT',
      'debug_fail_pages is a comma-separated page list'
    );
  }
  return pages;
}

const titleFrom = (
  fields: URLSearchParams,
  filename: string | null
): string | null =>
  fields.get('title') || (filename ? filename.replace(/\.pdf$/i, '') : null);

export interface Submission {
  tenantId: string;
  bytes: Uint8Array;
  title: string | null;
  profile: Profile;
  /** Upload fields: `tier` (local only), `lang`. */
  fields: URLSearchParams;
  requestedVia: 'dashboard' | 'api' | 'accessible_link';
  requestedBy: string | null;
  failPages?: number[];
}

/**
 * Ingest PDF bytes for a tenant: store the original, then answer from the cache or start a
 * `remediate` instance. Every entry point (jobs API, Accessible Link) comes through here.
 */
/** The file a finished job's output_key names: the page for html_first, else the PDF. */
export const outputFile = (profile: Profile): 'output.pdf' | 'output.html' =>
  profile === 'html_first' ? 'output.html' : 'output.pdf';

export async function submitJob(
  env: Env,
  submission: Submission
): Promise<{
  job: JobRow;
  cacheHit: boolean;
  /** Set when the job waits for a free slot (jobqueue.ts). */
  waiting?: { position: number; concurrentJobs: number };
}> {
  const { tenantId, bytes, title, profile, fields, failPages } = submission;
  if (!isPdf(bytes))
    throw new HttpError(422, 'NOT_A_PDF', 'the upload is not a PDF');
  if (looksEncrypted(bytes)) {
    throw new HttpError(
      422,
      'ENCRYPTED_PDF',
      'encrypted PDFs cannot be remediated; remove the password first'
    );
  }

  const sha256 = await sha256Hex(bytes);
  const inputs = recipeInputsFor(env, profile);
  const recipe = await computeRecipe(inputs);
  const jobId = crypto.randomUUID();
  const newJob = {
    id: jobId,
    tenantId,
    profile,
    engine: env.ENGINE_NAME,
    engineVersion: env.ENGINE_VERSION,
    validatorVersion: `${inputs.validator_name} ${inputs.validator_version}`,
    sha256,
    recipe,
    requestedVia: submission.requestedVia,
    requestedBy: submission.requestedBy,
  };

  // A file whose deletion is still open must not be stored again under the same key.
  await withTenant(env, tenantId, (tx) => assertNotBeingDeleted(tx, sha256));
  // Content-addressed original: identical bytes are stored once per tenant.
  const key = originalKey(tenantId, sha256);
  if (!(await sealed(env, env.ORIGINALS).head(key))) {
    await sealed(env, env.ORIGINALS).put(key, bytes, {
      httpMetadata: { contentType: 'application/pdf' },
      sha256,
    });
  }

  const { job, cacheHit, documentId, tier, heldAt } = await withTenant(
    env,
    tenantId,
    async (tx) => {
      const plan = await tenantPlan(tx, tenantId);
      const tier = tierOf(fields, env, plan);
      const documentId = await upsertDocument(tx, {
        tenantId,
        sha256,
        byteSize: bytes.byteLength,
        title,
      });
      const cached = await findCachedArtifact(tx, tenantId, sha256, recipe);
      if (cached) {
        const source = await getJob(tx, cached.job_id);
        const job = await insertJob(
          tx,
          { ...newJob, documentId },
          {
            outputKey: `${cached.artifact_prefix}${outputFile(profile)}`,
            pageCount: source?.page_count ?? null,
          }
        );
        return { job, cacheHit: true, documentId, tier, heldAt: null };
      }
      // The free plan's pages (allowance.ts): a cache hit above is always free. The page
      // count is not known until split, which checks again with it.
      const refused = overAllowance(
        await planLimits(tx, plan),
        await pagesUsed(tx),
        null
      );
      if (refused) throw new HttpError(402, FREE_PAGES_USED, refused);
      const job = await insertJob(tx, { ...newJob, documentId });
      // Past the plan's concurrent-job limit the job waits its turn (jobqueue.ts).
      const heldAt = await holdIfBusy(tx, tenantId, plan, jobId);
      return { job, cacheHit: false, documentId, tier, heldAt };
    }
  );

  if (cacheHit) {
    // A cache hit is complete at once; job.completed tells webhook receivers too.
    await env.JOB_EVENTS.sendBatch([
      {
        body: jobEvent({
          type: 'job.cache_hit',
          job_id: jobId,
          tenant_id: tenantId,
        }),
      },
      {
        body: jobEvent({
          type: 'job.completed',
          job_id: jobId,
          tenant_id: tenantId,
          detail: { cache_hit: true },
        }),
      },
    ]);
    return { job, cacheHit: true };
  }

  const params: RemediateParams = {
    jobId,
    tenantId,
    documentId,
    sha256,
    recipe,
    profile,
    tier,
    title,
    lang: fields.get('lang'),
    ...(failPages ? { debugFailPages: failPages } : {}),
  };
  if (heldAt !== null) {
    const position = await withTenant(env, tenantId, async (tx) => {
      await keepParams(tx, params);
      return waitingPosition(tx, jobId);
    });
    // A job that finished meanwhile may have freed a slot before the params were kept.
    const started = await startWaiting(env, tenantId);
    if (!started.includes(jobId)) {
      const waiting = { position, concurrentJobs: heldAt };
      const base = (env.PUBLIC_URL ?? '').replace(/\/$/, '');
      await env.JOB_EVENTS.send(
        jobEvent({
          type: 'job.waiting',
          job_id: jobId,
          tenant_id: tenantId,
          detail: waitingDetail(position, heldAt, base, jobId),
        })
      );
      await notifyWaiting(
        env,
        tenantId,
        heldAt,
        `${base || 'http://localhost:8787'}${runNowPath(jobId)}`
      );
      const held = await withTenant(env, tenantId, (tx) => getJob(tx, jobId));
      return { job: held!, cacheHit: false, waiting };
    }
  } else {
    await startWorkflow(env, params);
  }
  const created = await withTenant(env, tenantId, (tx) => getJob(tx, jobId));
  return { job: created!, cacheHit: false };
}

/** POST /v1/jobs: ingest, then a cache hit or a new `remediate` instance. */
async function createJob(
  request: Request,
  env: Env,
  principal: Principal
): Promise<Response> {
  const upload = await readUpload(request, env);
  const profile = profileOf(upload.fields);
  const failPages = debugFailPages(upload.fields, env);
  const { job, cacheHit, waiting } = await submitJob(env, {
    tenantId: principal.tenantId,
    bytes: upload.bytes,
    title: titleFrom(upload.fields, upload.filename),
    profile,
    fields: upload.fields,
    requestedVia: principal.kind === 'session' ? 'dashboard' : 'api',
    requestedBy: principal.userId,
    ...(failPages ? { failPages } : {}),
  });
  if (cacheHit) return json(present(job, request), 200);
  const extra = waiting
    ? {
        waiting: waitingDetail(
          waiting.position,
          waiting.concurrentJobs,
          new URL(request.url).origin,
          job.id
        ),
      }
    : {};
  return json(present(job, request, extra), 202, {
    location: `/v1/jobs/${job.id}`,
  });
}

/** The public shape of a job. */
const present = (
  job: JobRow,
  request: Request,
  extra: Record<string, unknown> = {}
) => presentJob(job, new URL(request.url).origin, extra);

/** The public shape of a job, its links under `base` (also the webhook payload's job). */
export function presentJob(
  job: JobRow,
  base: string,
  extra: Record<string, unknown> = {}
) {
  const done = TERMINAL.includes(job.status);
  return {
    id: job.id,
    document_id: job.document_id,
    title: job.title ?? null,
    status: job.status,
    profile: job.profile,
    cache_hit: job.cache_hit,
    source_sha256: job.source_sha256,
    recipe: job.recipe,
    engine: job.engine
      ? { name: job.engine, version: job.engine_version }
      : null,
    page_count: job.page_count,
    failed_pages: job.failed_pages ?? [],
    validation: job.validation ?? null,
    remediation: job.remediation ?? null,
    error: job.error_code
      ? { code: job.error_code, message: job.error_message }
      : null,
    created_at: job.created_at,
    started_at: job.started_at,
    completed_at: job.completed_at,
    links: {
      self: `${base}/v1/jobs/${job.id}`,
      pages: `${base}/v1/jobs/${job.id}/pages`,
      inspect: `${base}/v1/jobs/${job.id}/inspect`,
      ...(done && job.output_key
        ? { output: `${base}/v1/jobs/${job.id}/output` }
        : {}),
      ...((job.validation as { report_key?: string } | null)?.report_key
        ? { validation: `${base}/v1/jobs/${job.id}/validation` }
        : {}),
    },
    ...extra,
  };
}

async function loadJob(
  env: Env,
  tenantId: string,
  jobId: string
): Promise<JobRow> {
  if (!isUuid(jobId)) throw new HttpError(404, 'NOT_FOUND', 'no such job');
  const job = await withTenant(env, tenantId, (tx) => getJob(tx, jobId));
  if (!job) throw new HttpError(404, 'NOT_FOUND', 'no such job');
  return job;
}

async function streamObject(
  bucket: SealedBucket,
  key: string,
  filename: string
): Promise<Response> {
  const object = await bucket.get(key);
  if (!object)
    throw new HttpError(404, 'NOT_FOUND', 'the file is not available');
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('content-disposition', `attachment; filename="${filename}"`);
  return new Response(object.body, { headers });
}

/** One page of a job from the `pages` bucket: as split, after OCR, tagged or described. */
function pageFile(
  env: Env,
  job: JobRow,
  page: string,
  variant: string | undefined,
  engine: string | null = null
): Promise<Response> {
  const number = Number(page);
  if (!Number.isInteger(number) || number < 1 || number > (job.page_count ?? 0))
    throw new HttpError(404, 'NOT_FOUND', 'no such page');
  if (variant === 'source')
    return streamObject(
      sealed(env, env.PAGES),
      pageKey(job.tenant_id, job.id, number),
      `page-${number}.pdf`
    );
  if (variant === 'tagged' && engine) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(engine))
      throw new HttpError(404, 'NOT_FOUND', 'no such engine');
    return streamObject(
      sealed(env, env.PAGES),
      compareTaggedPageKey(job.tenant_id, job.id, engine, number),
      `page-${number}-${engine}.pdf`
    );
  }
  if (variant === 'tagged')
    return streamObject(
      sealed(env, env.PAGES),
      taggedPageKey(job.tenant_id, job.id, number),
      `page-${number}-tagged.pdf`
    );
  if (variant === 'ocr')
    return streamObject(
      sealed(env, env.PAGES),
      ocrPageKey(job.tenant_id, job.id, number),
      `page-${number}-ocr.pdf`
    );
  if (variant === 'described')
    return streamObject(
      sealed(env, env.PAGES),
      describedPageKey(job.tenant_id, job.id, number),
      `page-${number}-described.pdf`
    );
  throw new HttpError(404, 'NOT_FOUND', 'use source, ocr, tagged or described');
}

export async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean); // ["v1", "jobs", id?, sub?]
  if (parts[0] !== 'v1' || parts[1] !== 'jobs' || parts.length > 6) {
    throw new HttpError(404, 'NOT_FOUND', 'no such route');
  }
  const [, , jobId, sub, page, variant] = parts;
  if (
    parts.length > 4 &&
    ((sub !== 'pages' && sub !== 'compare') || parts.length !== 6)
  ) {
    throw new HttpError(404, 'NOT_FOUND', 'no such route');
  }
  if (sub === 'run-now' && parts.length !== 4) {
    throw new HttpError(404, 'NOT_FOUND', 'no such route');
  }

  // A "run now" link in an email is a GET: signed out, it goes to sign-in and back; signed
  // in, straight to the Checkout page.
  if (sub === 'run-now' && jobId && request.method === 'GET') {
    let signedIn: Principal;
    try {
      signedIn = await authenticate(request, env);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        const back = new URL('/sign-in', url);
        back.searchParams.set('redirect', url.toString());
        return Response.redirect(back.toString(), 303);
      }
      throw error;
    }
    requirePermission(signedIn, 'jobs:write');
    return Response.redirect(
      await runNowCheckoutUrl(request, env, signedIn.tenantId, jobId),
      303
    );
  }

  const principal = await authenticate(request, env);
  requirePermission(
    principal,
    request.method === 'POST' ? 'jobs:write' : 'jobs:read'
  );
  const { tenantId } = principal;

  if (!jobId) {
    if (request.method === 'POST') return createJob(request, env, principal);
    if (request.method === 'GET') {
      const jobs = await withTenant(env, tenantId, (tx) => listJobs(tx));
      return json({ jobs: jobs.map((job) => present(job, request)) });
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET or POST');
  }
  if (sub === 'run-now') {
    if (request.method !== 'POST')
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use POST');
    return runNowCheckout(request, env, tenantId, jobId);
  }
  if (request.method !== 'GET')
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');

  const job = await loadJob(env, tenantId, jobId);
  switch (sub) {
    case undefined: {
      const [pages, evidence, position] = await withTenant(
        env,
        tenantId,
        async (tx) =>
          [
            await pageSummary(tx, job.id),
            await getEvidencePack(tx, job.id),
            job.status === 'waiting' ? await waitingPosition(tx, job.id) : 0,
          ] as const
      );
      const waiting =
        job.status === 'waiting'
          ? {
              waiting: {
                position,
                run_now_url: `${new URL(request.url).origin}${runNowPath(job.id)}`,
              },
            }
          : {};
      return json(
        present(job, request, { pages, evidence: evidence ?? null, ...waiting })
      );
    }
    case 'pages':
      if (page)
        return pageFile(
          env,
          job,
          page,
          variant,
          url.searchParams.get('engine')
        );
      return json({
        pages: await withTenant(env, tenantId, (tx) =>
          listPageTasks(tx, job.id)
        ),
      });
    case 'output': {
      if (!TERMINAL.includes(job.status) || !job.output_key) {
        throw new HttpError(409, 'NOT_READY', `the job is ${job.status}`);
      }
      const ext = job.output_key.endsWith('.html') ? 'html' : 'pdf';
      return streamObject(
        sealed(env, env.ARTIFACTS),
        job.output_key,
        `accessible-${job.source_sha256.slice(0, 12)}.${ext}`
      );
    }
    case 'inspect': {
      const base = new URL(request.url).origin;
      return json(
        await inspectJob(env, tenantId, job, present(job, request), base)
      );
    }
    case 'original':
      return streamObject(
        sealed(env, env.ORIGINALS),
        originalKey(job.tenant_id, job.source_sha256),
        `original-${job.source_sha256.slice(0, 12)}.pdf`
      );
    case 'compare': {
      // page = the engine name, variant = output or validation.
      if (!page || (variant !== 'output' && variant !== 'validation'))
        throw new HttpError(
          404,
          'NOT_FOUND',
          'use compare/:engine/output or validation'
        );
      let prefix: string;
      try {
        prefix = comparePrefix(job.tenant_id, job.id, page);
      } catch {
        throw new HttpError(404, 'NOT_FOUND', 'no such engine');
      }
      return variant === 'output'
        ? streamObject(
            sealed(env, env.PAGES),
            `${prefix}output.pdf`,
            `${page}-output.pdf`
          )
        : streamObject(
            sealed(env, env.PAGES),
            `${prefix}verapdf.json`,
            `${page}-verapdf.json`
          );
    }
    case 'evidence': {
      // The signed evidence pack as one zip, for the customer to keep and check offline.
      const pack = await withTenant(env, tenantId, (tx) =>
        getEvidencePack(tx, job.id)
      );
      const prefix = pack?.evidence_prefix;
      if (typeof prefix !== 'string')
        throw new HttpError(404, 'NOT_FOUND', 'this job has no evidence pack');
      const response = await callPipeline(env, '/evidence/bundle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ evidence_prefix: prefix }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          error_code?: string;
          message?: string;
        };
        console.error('evidence bundle failed', response.status, body);
        throw new HttpError(
          503,
          'EVIDENCE_UNAVAILABLE',
          'the evidence pack could not be read right now; try again shortly'
        );
      }
      return new Response(response.body, {
        headers: {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="evidence-${job.source_sha256.slice(0, 12)}.zip"`,
        },
      });
    }
    case 'validation': {
      const report = (job.validation as { report_key?: string } | null)
        ?.report_key;
      if (!report)
        throw new HttpError(
          404,
          'NOT_FOUND',
          'no validator report for this job'
        );
      return streamObject(sealed(env, env.ARTIFACTS), report, 'verapdf.json');
    }
    default:
      throw new HttpError(404, 'NOT_FOUND', 'no such route');
  }
}
