// The `remediate` Workflow (ADR-0002 as amended by ADR-0013, Pipeline Spec 5): one instance
// per job, started by the jobs API after ingest. Steps: split -> per-page tag (at most the
// tier's page_concurrency in flight) -> merge -> validate -> evidence -> finish.
//
// Step results stay small (R2 keys, counts and flags), far under the 1 MiB step-result limit.
// Page bytes live in R2; the Python steps receive and return bytes over HTTP.
import { Buffer } from 'node:buffer';
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from 'cloudflare:workers';
import { type Tx, withTenant } from './db.ts';
import { type Env, type JobEvent, type Tier, pageConcurrency } from './env.ts';
import { jobEvent } from './events.ts';
import { artifactPrefix, originalKey, pageKey, taggedPageKey } from './keys.ts';
import {
  StepError,
  callPipeline,
  ensureOk,
  errorCodeOf,
  errorMessageOf,
  permanent,
} from './pipeline.ts';
import type { Profile } from './recipe.ts';
import { sha256Hex } from './recipe.ts';
import {
  type EvidencePackRow,
  type JobStatus,
  insertEvidencePack,
  insertPageTasks,
  recordArtifact,
  updateDocumentAfterJob,
  updateJob,
  updatePageTask,
} from './store.ts';

export interface RemediateParams {
  jobId: string;
  tenantId: string;
  documentId: string;
  sha256: string;
  recipe: string;
  profile: Profile;
  tier: Tier;
  title: string | null;
  lang: string | null;
  /** Local runs only: pages whose tag step fails on every attempt, to exercise `partial`. */
  debugFailPages?: number[];
}

export interface TimelineEntry {
  at: string;
  step: string;
  status: string;
  detail?: Record<string, unknown>;
}

interface SplitResult {
  pages: number;
  hasTextLayer: boolean[];
  title: string | null;
  lang: string | null;
  at: string;
}

interface PageOutcome {
  page: number;
  ok: boolean;
  errorCode?: string;
}

interface FileEntry {
  path: string;
  sha256: string;
  bytes: number;
}

export interface ValidationSummary {
  status: 'run' | 'not_run' | 'error';
  reason?: string;
  compliant?: boolean;
  failed_rules?: number;
  validator?: { name: string; version: string };
  report_key?: string;
  file?: FileEntry;
  at: string;
}

interface EvidenceSummary {
  status: 'run' | 'not_run' | 'error';
  reason?: string;
  evidence_prefix?: string;
  manifest_sha256?: string;
  at: string;
}

/** Retry policy for calls into Containers: transient failures back off exponentially. */
const PAGE_RETRIES: WorkflowStepConfig['retries'] = {
  limit: 3,
  delay: '2 seconds',
  backoff: 'exponential',
};
const STEP_RETRIES: WorkflowStepConfig = {
  retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' },
};

const now = (): string => new Date().toISOString();

/**
 * Run `worker` over `items` with at most `limit` in flight, keeping input order in the result.
 * Workflows has no Map state (ADR-0013); this pool is the per-tier page concurrency.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index]!);
      }
    }
  );
  await Promise.all(lanes);
  return results;
}

export class RemediateWorkflow extends WorkflowEntrypoint<
  Env,
  RemediateParams
> {
  override async run(
    event: Readonly<WorkflowEvent<RemediateParams>>,
    step: WorkflowStep
  ) {
    const p = event.payload;
    const env = this.env;
    const db = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
      withTenant(env, p.tenantId, fn);
    const emit = (type: JobEvent['type'], detail?: Record<string, unknown>) =>
      env.JOB_EVENTS.send(
        jobEvent({ type, job_id: p.jobId, tenant_id: p.tenantId, detail })
      );
    const prefix = artifactPrefix(p.tenantId, p.sha256, p.recipe);
    const started = await step.do('start', async () => {
      await db((tx) =>
        updateJob(tx, p.jobId, { status: 'splitting', started: true })
      );
      await emit('job.started');
      return now();
    });

    try {
      // 5A. Split into single pages in the `pages` bucket.
      const split = await step.do(
        'split',
        STEP_RETRIES,
        this.timed(p, 'split', async (): Promise<SplitResult> => {
          const original = await env.ORIGINALS.get(
            originalKey(p.tenantId, p.sha256)
          );
          if (!original)
            throw permanent('ORIGINAL_MISSING', 'the original is not in R2');
          const response = await ensureOk(
            await callPipeline(env, '/split', {
              method: 'POST',
              headers: { 'content-type': 'application/pdf' },
              body: await original.arrayBuffer(),
            }),
            'split'
          );
          const body = (await response.json()) as {
            pages: number;
            has_text_layer: boolean[];
            title: string | null;
            lang: string | null;
            page_pdfs_b64: string[];
          };
          await Promise.all(
            body.page_pdfs_b64.map((b64, i) =>
              env.PAGES.put(
                pageKey(p.tenantId, p.jobId, i + 1),
                Buffer.from(b64, 'base64'),
                {
                  httpMetadata: { contentType: 'application/pdf' },
                }
              )
            )
          );
          await db(async (tx) => {
            await insertPageTasks(tx, p.tenantId, p.jobId, body.pages);
            await updateJob(tx, p.jobId, {
              status: 'processing_pages',
              page_count: body.pages,
            });
          });
          return {
            pages: body.pages,
            hasTextLayer: body.has_text_layer,
            title: body.title,
            lang: body.lang,
            at: now(),
          };
        })
      );

      // 5B. Page fan-out: at most page_concurrency page steps in flight.
      const limit = pageConcurrency(env, p.tier);
      const lang = p.lang ?? split.lang ?? 'en';
      const numbers = Array.from({ length: split.pages }, (_, i) => i + 1);
      const outcomes = await mapPool(numbers, limit, (page) =>
        this.tagPage(step, p, page, lang)
      );
      const failed = outcomes.filter((o) => !o.ok).map((o) => o.page);
      const succeeded = outcomes.filter((o) => o.ok).map((o) => o.page);
      const pagesDone = now();

      // 5C. Merge whatever succeeded; a job with failed pages is `partial`, not failed.
      if (succeeded.length === 0) {
        throw permanent('ALL_PAGES_FAILED', `all ${split.pages} pages failed`);
      }
      const status: JobStatus = failed.length > 0 ? 'partial' : 'completed';
      const outputPath =
        status === 'completed' ? 'output.pdf' : `partial/${p.jobId}/output.pdf`;
      const output = await step.do(
        'merge',
        STEP_RETRIES,
        this.timed(
          p,
          'merge',
          async (): Promise<FileEntry & { at: string }> => {
            await db((tx) =>
              updateJob(tx, p.jobId, {
                status: 'merging',
                failed_pages: failed,
              })
            );
            const pages = await Promise.all(
              succeeded.map(async (page) => {
                const object = await env.PAGES.get(
                  taggedPageKey(p.tenantId, p.jobId, page)
                );
                if (!object)
                  throw new StepError(
                    'TAGGED_PAGE_MISSING',
                    `page ${page} is not in R2`
                  );
                const bytes = await object.arrayBuffer();
                return {
                  page_number: page,
                  pdf_b64: Buffer.from(bytes).toString('base64'),
                };
              })
            );
            const response = await ensureOk(
              await callPipeline(env, '/merge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  doc_meta: {
                    title: p.title ?? split.title ?? 'Untitled document',
                    lang,
                    profile: p.profile,
                  },
                  pages,
                }),
              }),
              'merge'
            );
            const merged = new Uint8Array(await response.arrayBuffer());
            await env.ARTIFACTS.put(`${prefix}${outputPath}`, merged, {
              httpMetadata: { contentType: 'application/pdf' },
              customMetadata: { job_id: p.jobId, status },
            });
            return {
              path: outputPath,
              sha256: await sha256Hex(merged),
              bytes: merged.byteLength,
              at: now(),
            };
          }
        )
      );

      const validation = await step.do(
        'validate',
        STEP_RETRIES,
        this.timed(p, 'validate', () =>
          this.validate(p, prefix, output.path, status)
        )
      );
      const evidence = await step.do(
        'evidence',
        STEP_RETRIES,
        this.timed(p, 'evidence', () =>
          this.evidence(p, {
            status,
            started,
            pages: { total: split.pages, succeeded: succeeded.length, failed },
            files: [
              { path: output.path, sha256: output.sha256, bytes: output.bytes },
              ...(validation.file ? [validation.file] : []),
            ],
            validation,
            timeline: [
              { at: started, step: 'start', status: 'done' },
              {
                at: split.at,
                step: 'split',
                status: 'done',
                detail: { pages: split.pages },
              },
              {
                at: pagesDone,
                step: 'pages',
                status: failed.length ? 'partial' : 'done',
                detail: { succeeded: succeeded.length, failed },
              },
              { at: output.at, step: 'merge', status: 'done' },
              {
                at: validation.at,
                step: 'validate',
                status: validation.status,
              },
            ],
          })
        )
      );

      await step.do(
        'finish',
        STEP_RETRIES,
        this.timed(p, 'finish', async () => {
          await db(async (tx) => {
            await updateJob(tx, p.jobId, {
              status,
              output_key: `${prefix}${output.path}`,
              failed_pages: failed,
              completed: true,
            });
            await setJobSummary(tx, p.jobId, validation, {
              status: 'run',
              engine: { name: env.ENGINE_NAME, version: env.ENGINE_VERSION },
              pages: {
                total: split.pages,
                succeeded: succeeded.length,
                failed,
              },
              ...(env.ENGINE_NAME === 'fake'
                ? {
                    reason:
                      'fake engine: structure tree only, the output is not PDF/UA compliant',
                  }
                : {}),
            });
            await updateDocumentAfterJob(tx, p.documentId, {
              pageCount: split.pages,
              textLayer: split.hasTextLayer,
              job: status === 'completed' ? 'completed' : 'partial',
            });
            // Only a complete output joins the cache; a partial one is re-run next time.
            if (status === 'completed') {
              await recordArtifact(tx, {
                tenantId: p.tenantId,
                sha256: p.sha256,
                recipe: p.recipe,
                prefix,
                jobId: p.jobId,
              });
            }
          });
          await emit(status === 'completed' ? 'job.completed' : 'job.partial', {
            failed_pages: failed,
            evidence: evidence.status,
          });
        })
      );
      return { status, pages: split.pages, failed };
    } catch (error) {
      const code = errorCodeOf(error);
      const message = errorMessageOf(error);
      await step.do('fail', STEP_RETRIES, async () => {
        await db(async (tx) => {
          await updateJob(tx, p.jobId, {
            status: 'failed',
            error_code: code,
            error_message: message,
            completed: true,
          });
          await updateDocumentAfterJob(tx, p.documentId, { job: 'failed' });
        });
        await emit('job.failed', { error_code: code });
      });
      return { status: 'failed', error_code: code };
    }
  }

  /** Send a timeline event; a Queue hiccup must not fail or retry the step it describes. */
  private async send(event: JobEvent): Promise<void> {
    try {
      await this.env.JOB_EVENTS.send(event);
    } catch (error) {
      console.error('job event not sent', event.type, error);
    }
  }

  /** Wrap a step body so every attempt records step.started and step.finished or step.failed. */
  private timed<T>(
    p: RemediateParams,
    name: string,
    body: () => Promise<T>
  ): (ctx: { attempt: number }) => Promise<T> {
    return async (ctx) => {
      const base = {
        job_id: p.jobId,
        tenant_id: p.tenantId,
        step: name,
        attempt: ctx.attempt,
      };
      await this.send(jobEvent({ type: 'step.started', ...base }));
      const began = Date.now();
      try {
        const value = await body();
        const status = (value as { status?: unknown } | undefined)?.status;
        await this.send(
          jobEvent({
            type: 'step.finished',
            ...base,
            duration_ms: Date.now() - began,
            ...(typeof status === 'string' ? { detail: { status } } : {}),
          })
        );
        return value;
      } catch (error) {
        await this.send(
          jobEvent({
            type: 'step.failed',
            ...base,
            duration_ms: Date.now() - began,
            error_code: errorCodeOf(error),
            detail: { message: errorMessageOf(error) },
          })
        );
        throw error;
      }
    };
  }

  /** One page: tag it, or record it failed once its retries run out. */
  private async tagPage(
    step: WorkflowStep,
    p: RemediateParams,
    page: number,
    lang: string
  ): Promise<PageOutcome> {
    const env = this.env;
    const db = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
      withTenant(env, p.tenantId, fn);
    try {
      return await step.do(
        `page ${page}`,
        { retries: PAGE_RETRIES, timeout: '5 minutes' },
        async (ctx): Promise<PageOutcome> => {
          const base = {
            job_id: p.jobId,
            tenant_id: p.tenantId,
            step: `page ${page}`,
            page,
            attempt: ctx.attempt,
            engine: env.ENGINE_NAME,
          };
          await this.send(jobEvent({ type: 'page.attempt', ...base }));
          const began = Date.now();
          try {
            await db((tx) =>
              updatePageTask(tx, p.jobId, page, {
                status: 'running',
                stage: 'tag',
                attempts: ctx.attempt,
              })
            );
            const source = await env.PAGES.get(
              pageKey(p.tenantId, p.jobId, page)
            );
            if (!source)
              throw permanent('PAGE_MISSING', `page ${page} is not in R2`);
            const query = new URLSearchParams({
              page: String(page),
              profile: p.profile,
              lang,
            });
            if (p.debugFailPages?.includes(page)) query.set('fail', '1');
            const response = await ensureOk(
              await callPipeline(env, `/tag-page?${query}`, {
                method: 'POST',
                headers: { 'content-type': 'application/pdf' },
                body: await source.arrayBuffer(),
              }),
              `tag page ${page}`
            );
            const engine = response.headers.get('x-engine');
            const version = response.headers.get('x-engine-version');
            if (engine !== env.ENGINE_NAME || version !== env.ENGINE_VERSION) {
              // The recipe names the engine; output from another one must not be cached under it.
              throw permanent(
                'ENGINE_VERSION_MISMATCH',
                `expected ${env.ENGINE_NAME} ${env.ENGINE_VERSION}, got ${engine} ${version}`
              );
            }
            await env.PAGES.put(
              taggedPageKey(p.tenantId, p.jobId, page),
              await response.arrayBuffer(),
              {
                httpMetadata: { contentType: 'application/pdf' },
              }
            );
            const engineMs = Date.now() - began;
            await db((tx) =>
              updatePageTask(tx, p.jobId, page, {
                status: 'succeeded',
                attempts: ctx.attempt,
                engineMs,
              })
            );
            await this.send(
              jobEvent({
                type: 'page.tagged',
                ...base,
                engine: engine ?? env.ENGINE_NAME,
                duration_ms: engineMs,
                detail: {
                  engine_version: version,
                  struct_elements: Number(
                    response.headers.get('x-struct-elements') ?? 0
                  ),
                  ocr_required: response.headers.get('x-ocr-required') === '1',
                },
              })
            );
            return { page, ok: true };
          } catch (error) {
            await this.send(
              jobEvent({
                type: 'page.attempt_failed',
                ...base,
                duration_ms: Date.now() - began,
                error_code: errorCodeOf(error),
                detail: { message: errorMessageOf(error) },
              })
            );
            throw error;
          }
        }
      );
    } catch (error) {
      const code = errorCodeOf(error);
      const message = errorMessageOf(error);
      return step.do(
        `page ${page} failed`,
        STEP_RETRIES,
        async (): Promise<PageOutcome> => {
          await db((tx) =>
            updatePageTask(tx, p.jobId, page, {
              status: 'failed',
              errorCode: code,
              errorMessage: message,
            })
          );
          await this.send(
            jobEvent({
              type: 'page.failed',
              job_id: p.jobId,
              tenant_id: p.tenantId,
              step: `page ${page}`,
              page,
              engine: env.ENGINE_NAME,
              error_code: code,
              detail: { message },
            })
          );
          return { page, ok: false, errorCode: code };
        }
      );
    }
  }

  /** veraPDF (Pipeline Spec 4) when a validator is configured; otherwise recorded as not run. */
  private async validate(
    p: RemediateParams,
    prefix: string,
    outputPath: string,
    status: JobStatus
  ): Promise<ValidationSummary> {
    const env = this.env;
    if (!env.VALIDATOR_URL) {
      return {
        status: 'not_run',
        reason: 'no validator configured (VALIDATOR_URL is unset)',
        at: now(),
      };
    }
    await withTenant(env, p.tenantId, (tx) =>
      updateJob(tx, p.jobId, { status: 'validating' })
    );
    const output = await env.ARTIFACTS.get(`${prefix}${outputPath}`);
    if (!output)
      throw new StepError('OUTPUT_MISSING', 'the merged output is not in R2');
    const url = new URL('/validate', env.VALIDATOR_URL);
    url.searchParams.set('profile', p.profile);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf' },
      body: await output.arrayBuffer(),
    });
    if (response.status === 422) {
      const body = (await response.json().catch(() => ({}))) as {
        error_code?: string;
        message?: string;
      };
      return {
        status: 'error',
        reason: body.error_code ?? 'VALIDATOR_ERROR',
        at: now(),
      };
    }
    await ensureOk(response, 'validate');
    const text = await response.text();
    const result = JSON.parse(text) as {
      validator: { name: string; version: string };
      compliant: boolean;
      failed_rules: number;
    };
    // A partial job's report sits beside its own output, so it never overwrites the cache's.
    const path =
      status === 'completed'
        ? 'validator/verapdf.json'
        : `partial/${p.jobId}/validator/verapdf.json`;
    const bytes = new TextEncoder().encode(text);
    await env.ARTIFACTS.put(`${prefix}${path}`, bytes, {
      httpMetadata: { contentType: 'application/json' },
    });
    return {
      status: 'run',
      compliant: result.compliant,
      failed_rules: result.failed_rules,
      validator: result.validator,
      report_key: `${prefix}${path}`,
      file: { path, sha256: await sha256Hex(bytes), bytes: bytes.byteLength },
      at: now(),
    };
  }

  /** The signed evidence pack (Pipeline Spec 4), written by the pipeline service itself. */
  private async evidence(
    p: RemediateParams,
    run: {
      status: JobStatus;
      started: string;
      pages: { total: number; succeeded: number; failed: number[] };
      files: FileEntry[];
      validation: ValidationSummary;
      timeline: TimelineEntry[];
    }
  ): Promise<EvidenceSummary> {
    const env = this.env;
    if (env.EVIDENCE_ENABLED !== '1') {
      return {
        status: 'not_run',
        reason: 'evidence is disabled (EVIDENCE_ENABLED is not 1)',
        at: now(),
      };
    }
    await withTenant(env, p.tenantId, (tx) =>
      updateJob(tx, p.jobId, { status: 'evidence' })
    );
    let validation: unknown = {
      status: run.validation.status,
      reason: run.validation.reason,
    };
    if (run.validation.report_key) {
      const report = await env.ARTIFACTS.get(run.validation.report_key);
      if (report) validation = await report.json();
    }
    const response = await ensureOk(
      await callPipeline(env, '/evidence', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          job_id: p.jobId,
          tenant_id: p.tenantId,
          document_sha256: p.sha256,
          recipe: p.recipe,
          profile: p.profile,
          status: run.status,
          engine: { name: env.ENGINE_NAME, version: env.ENGINE_VERSION },
          pages: run.pages,
          files: run.files,
          validation,
          qa: [],
          timeline: run.timeline,
          started_at: run.started,
          completed_at: now(),
        }),
      }),
      'evidence'
    );
    const pack = (await response.json()) as EvidencePackRow;
    await withTenant(env, p.tenantId, (tx) =>
      insertEvidencePack(tx, {
        ...pack,
        tenantId: p.tenantId,
        documentId: p.documentId,
        jobId: p.jobId,
      })
    );
    return {
      status: 'run',
      evidence_prefix: pack.evidence_prefix,
      manifest_sha256: pack.manifest_sha256,
      at: now(),
    };
  }
}

/** jobs.validation and jobs.remediation hold the Spec 1 convention objects ({status, reason, ...}). */
async function setJobSummary(
  tx: Tx,
  jobId: string,
  validation: ValidationSummary,
  remediation: Record<string, unknown>
): Promise<void> {
  const { file: _file, at: _at, ...summary } = validation;
  await tx.query(
    `UPDATE jobs SET validation = $2, remediation = $3 WHERE id = $1`,
    [jobId, JSON.stringify(summary), JSON.stringify(remediation)]
  );
}
