// The `remediate` Workflow (ADR-0002 as amended by ADR-0013, Pipeline Spec 5): one instance
// per job, started by the jobs API after ingest. Steps: split -> per page (at most the tier's
// page_concurrency in flight): OCR when the page has no text layer, tag, describe (alt text)
// -> merge -> validate -> evidence -> finish.
//
// Step results stay small (R2 keys, counts and flags), far under the 1 MiB step-result limit.
// Page bytes live in R2; the Python steps receive and return bytes over HTTP.
import { sealed } from './objectkeys.ts';
import { Buffer } from 'node:buffer';
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from 'cloudflare:workers';
import {
  FREE_PAGES_USED,
  lockPlan,
  overAllowance,
  pagesUsed,
} from './allowance.ts';
import { type Tx, withTenant } from './db.ts';
import {
  type Env,
  type JobEvent,
  type Tier,
  altTextMode,
  compareEngines,
  ocrEnabled,
  ocrReviewConfidence,
  pageConcurrency,
  qaConfidenceThreshold,
  qaMode,
} from './env.ts';
import { jobEvent } from './events.ts';
import { planLimits } from './limits.ts';
import {
  artifactPrefix,
  comparePrefix,
  compareTaggedPageKey,
  describedPageKey,
  ocrPageKey,
  originalKey,
  pageKey,
  taggedPageKey,
} from './keys.ts';
import {
  StepError,
  callPipeline,
  type FontsSummary,
  ensureOk,
  errorCodeOf,
  errorMessageOf,
  fontsFrom,
  permanent,
} from './pipeline.ts';
import type { Profile } from './recipe.ts';
import { retentionDays, tenantRetentionYears } from './retention.ts';
import { sha256Hex } from './recipe.ts';
import {
  type EvidencePackRow,
  type JobStatus,
  getEvidencePack,
  getJob,
  insertEvidencePack,
  insertPageTasks,
  recordArtifact,
  replaceQaReviewItems,
  replaceReviewItems,
  setPageAltTextCount,
  setPageOcr,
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
  /**
   * A review run (Pipeline Spec 6): once every review item of a finished job is answered,
   * write the edited alt text into the delivered file, check it again and sign a new
   * revision of the evidence pack. Started by review.ts; the instance id is
   * `review-<job>-<revision>`.
   */
  review?: { revision: number };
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
  /** plan_limits.page_concurrency; absent from a split recorded before it was. */
  pageConcurrency?: number;
}

interface PageOutcome {
  page: number;
  ok: boolean;
  errorCode?: string;
  /** The describe step wrote alt text, so merge reads the described page. */
  described?: boolean;
  /** Machine-written alt text, recorded in the evidence pack's qa/elements.jsonl. */
  qa?: QaEntry[];
  /** Comparison engines (COMPARE_ENGINES) that tagged this page. */
  compared?: string[];
}

/** QAElement in services/pipeline (models.py). */
interface QaEntry {
  element_id: string;
  page_number: number;
  kind: 'figure' | 'heading' | 'table' | 'reading_order';
  confidence: number;
  finding: string | null;
  model: string;
  prompt_version: string;
}

/** PageText in services/pipeline (models.py), as JSON. */
interface PageTextJson {
  page_number: number;
  lang: string | null;
  blocks: { text: string; kind: string; level: number | null }[];
  source: 'text_layer' | 'ocr';
  confidence: number | null;
}

/** The OCR step's result for one page; page_text goes to the tag step. */
interface OcrSummary {
  status: 'done' | 'skipped' | 'failed';
  reason?: string;
  confidence?: number | null;
  words?: number;
  engine_version?: string;
  pageText?: PageTextJson;
}

/** One figure from POST /describe-page (FigureDescription in services/pipeline). */
export interface FigureResult {
  element_ref: string;
  page_number: number;
  index: number;
  status: 'described' | 'refused' | 'kept' | 'skipped';
  alt: string | null;
  decorative: boolean;
  long_description: string | null;
  confidence: number | null;
  needs_review: boolean;
  source: 'stub' | 'bedrock' | 'document';
  model: string | null;
  prompt_version: string | null;
  crop: 'bbox' | 'image' | 'page' | null;
  note: string | null;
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

/** ReviewInfo in services/pipeline (evidence/models.py). */
interface ReviewRecord {
  revision: number;
  supersedes: string;
  items_total: number;
  verified_by: string | null;
  verified_at: string;
  decisions: {
    element_ref: string;
    kind: string;
    action: 'approve' | 'edit' | 'reject';
    alt?: string | null;
    decorative?: boolean | null;
    resolved_by: string | null;
    resolved_at: string;
    applied: boolean;
  }[];
}

/** What a review run reads once: the finished job, its pack and the answered items. */
interface ReviewLoad {
  status: JobStatus;
  outputKey: string | null;
  pages: number;
  failed: number[];
  validation: ValidationSummary | null;
  pack: { manifest_sha256: string; revision: number } | null;
  open: number;
  items: {
    element_ref: string;
    kind: string;
    status: string;
    resolution: {
      action?: string;
      alt?: string;
      decorative?: boolean;
    } | null;
    resolved_by: string | null;
    resolved_at: string;
  }[];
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
    if (p.review) return this.reviewRun(p, p.review.revision, prefix, step);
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
          const original = await sealed(env, env.ORIGINALS).get(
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
              sealed(env, env.PAGES).put(
                pageKey(p.tenantId, p.jobId, i + 1),
                Buffer.from(b64, 'base64'),
                {
                  httpMetadata: { contentType: 'application/pdf' },
                }
              )
            )
          );
          const concurrency = await db(async (tx) => {
            // The free plan's pages (allowance.ts), with the tenant locked so concurrent
            // jobs are checked one after the other. Nothing is processed past it.
            const refused = overAllowance(
              await planLimits(tx, await lockPlan(tx, p.tenantId)),
              await pagesUsed(tx, p.jobId),
              body.pages
            );
            if (refused) throw permanent(FREE_PAGES_USED, refused);
            await insertPageTasks(tx, p.tenantId, p.jobId, body.pages);
            await updateJob(tx, p.jobId, {
              status: 'processing_pages',
              page_count: body.pages,
            });
            // p.tier is the tenant's plan, or locally a tier picked to test with.
            return (await planLimits(tx, p.tier)).pageConcurrency;
          });
          return {
            pages: body.pages,
            pageConcurrency: concurrency,
            hasTextLayer: body.has_text_layer,
            title: body.title,
            lang: body.lang,
            at: now(),
          };
        })
      );

      // 5B. Page fan-out: at most page_concurrency page steps in flight.
      // From plan_limits, read in the split step; a job split before that was recorded
      // (one running through a deploy) falls back to the configured table.
      const limit = split.pageConcurrency ?? pageConcurrency(env, p.tier);
      const lang = p.lang ?? split.lang ?? 'en';
      const numbers = Array.from({ length: split.pages }, (_, i) => i + 1);
      const outcomes = await mapPool(numbers, limit, (page) =>
        this.processPage(step, p, page, lang, !split.hasTextLayer[page - 1])
      );
      const failed = outcomes.filter((o) => !o.ok).map((o) => o.page);
      const succeeded = outcomes.filter((o) => o.ok).map((o) => o.page);
      const described = new Set(
        outcomes.filter((o) => o.described).map((o) => o.page)
      );
      const qa = outcomes.flatMap((o) => o.qa ?? []);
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
          async (): Promise<
            FileEntry & { at: string; fonts: FontsSummary }
          > => {
            await db((tx) =>
              updateJob(tx, p.jobId, {
                status: 'merging',
                failed_pages: failed,
              })
            );
            const pages = await Promise.all(
              succeeded.map(async (page) => {
                const object = await sealed(env, env.PAGES).get(
                  described.has(page)
                    ? describedPageKey(p.tenantId, p.jobId, page)
                    : taggedPageKey(p.tenantId, p.jobId, page)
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
            const fonts = fontsFrom(response);
            const merged = new Uint8Array(await response.arrayBuffer());
            await sealed(env, env.ARTIFACTS).put(
              `${prefix}${outputPath}`,
              merged,
              {
                httpMetadata: { contentType: 'application/pdf' },
                customMetadata: { job_id: p.jobId, status },
              }
            );
            return {
              path: outputPath,
              sha256: await sha256Hex(merged),
              bytes: merged.byteLength,
              fonts,
              at: now(),
            };
          }
        )
      );

      // Spec 6: headings, tables and reading order of the merged file, scored by rules (and
      // Claude when QA_MODE=bedrock); low scores go to the review queue.
      const semantic =
        qaMode(env) === 'off'
          ? null
          : await step.do(
              'qa',
              STEP_RETRIES,
              this.timed(p, 'qa', () =>
                this.semanticQa(p, `${prefix}${output.path}`, lang)
              )
            );
      qa.push(...(semantic?.elements ?? []));

      const docTitle = p.title ?? split.title ?? 'Untitled document';
      // html_first: the HTML page built from the merged file's structure is the output; the
      // tagged PDF stays beside it (Campus and System plans get it with the conversion).
      const html =
        p.profile === 'html_first'
          ? await step.do(
              'export html',
              STEP_RETRIES,
              this.timed(p, 'export html', () =>
                this.exportHtml(p, prefix, output.path, status, {
                  title: docTitle,
                  lang,
                })
              )
            )
          : null;

      // html_first: the page is judged (axe-core and Nu), not the PDF it came from.
      const validation = await step.do(
        'validate',
        STEP_RETRIES,
        this.timed(p, 'validate', () =>
          this.validate(p, prefix, (html ?? output).path, status)
        )
      );
      // Comparison engines: merged and validated beside the job, for the job view only.
      for (const engine of compareEngines(env)) {
        const done = outcomes
          .filter((o) => o.compared?.includes(engine))
          .map((o) => o.page);
        const missed = numbers.filter((n) => !done.includes(n));
        await step.do(`compare ${engine}`, STEP_RETRIES, () =>
          this.compareOutput(p, engine, done, missed, { title: docTitle, lang })
        );
      }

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
              ...(html
                ? [{ path: html.path, sha256: html.sha256, bytes: html.bytes }]
                : []),
              ...(validation.file ? [validation.file] : []),
            ],
            validation,
            qa,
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
              ...(semantic
                ? [
                    {
                      at: semantic.at,
                      step: 'qa',
                      status: 'done',
                      detail: {
                        elements: semantic.elements.length,
                        needs_review: semantic.needsReview,
                        mode: semantic.mode,
                      },
                    },
                  ]
                : []),
              ...(html
                ? [
                    {
                      at: html.at,
                      step: 'export html',
                      status: 'done',
                      detail: html.stats,
                    },
                  ]
                : []),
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
              output_key: `${prefix}${(html ?? output).path}`,
              failed_pages: failed,
              completed: true,
            });
            await setJobSummary(tx, p.jobId, validation, {
              status: 'run',
              engine: { name: env.ENGINE_NAME, version: env.ENGINE_VERSION },
              ...(compareEngines(env).length
                ? { compare_engines: compareEngines(env) }
                : {}),
              pages: {
                total: split.pages,
                succeeded: succeeded.length,
                failed,
              },
              fonts: output.fonts,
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
            // What the plan's page allowance counts (billing.ts): the pages we delivered.
            billable_pages: split.pages - failed.length,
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

  /**
   * One page: OCR when it has no text layer, then tag, then describe its figures. OCR and
   * describe failures do not fail the page: it is tagged without OCR text, or merged without
   * machine alt text, and the failure is on the timeline.
   */
  private async processPage(
    step: WorkflowStep,
    p: RemediateParams,
    page: number,
    lang: string,
    scanned: boolean
  ): Promise<PageOutcome> {
    const ocr =
      scanned && ocrEnabled(this.env)
        ? await this.ocrPage(step, p, page, lang)
        : null;
    const tagged = await this.tagPage(step, p, page, lang, ocr);
    const compared: string[] = [];
    for (const engine of compareEngines(this.env)) {
      if (await this.comparePage(step, p, page, lang, ocr, engine))
        compared.push(engine);
    }
    if (!tagged.ok || altTextMode(this.env) === 'off')
      return { ...tagged, compared };
    return {
      ...tagged,
      compared,
      ...(await this.describePage(step, p, page, lang)),
    };
  }

  /** The /tag-page request for a page: the split page, or the OCR'd one with its text. */
  private async tagRequest(
    p: RemediateParams,
    page: number,
    lang: string,
    ocr: OcrSummary | null
  ): Promise<{ query: URLSearchParams; init: RequestInit }> {
    const env = this.env;
    const ocrDone = ocr?.status === 'done';
    const source = await sealed(env, env.PAGES).get(
      ocrDone
        ? ocrPageKey(p.tenantId, p.jobId, page)
        : pageKey(p.tenantId, p.jobId, page)
    );
    if (!source) throw permanent('PAGE_MISSING', `page ${page} is not in R2`);
    const query = new URLSearchParams({
      page: String(page),
      profile: p.profile,
      lang,
    });
    // With OCR text, the engine gets it beside the page (TagOptions' page_text).
    const init: RequestInit = ocrDone
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            pdf_b64: Buffer.from(await source.arrayBuffer()).toString('base64'),
            page_text: ocr.pageText,
          }),
        }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/pdf' },
          body: await source.arrayBuffer(),
        };
    return { query, init };
  }

  /**
   * Tag a page with a comparison engine (COMPARE_ENGINES) for the job view. Its events carry
   * that engine and `compare: true`; a failure is recorded and never fails the page or job.
   */
  private async comparePage(
    step: WorkflowStep,
    p: RemediateParams,
    page: number,
    lang: string,
    ocr: OcrSummary | null,
    engine: string
  ): Promise<boolean> {
    const env = this.env;
    const name = `page ${page} compare ${engine}`;
    const base = {
      job_id: p.jobId,
      tenant_id: p.tenantId,
      step: name,
      page,
      engine,
    };
    try {
      return await step.do(
        name,
        { retries: { limit: 1, delay: '2 seconds' }, timeout: '5 minutes' },
        async (ctx): Promise<boolean> => {
          const attempt = { ...base, attempt: ctx.attempt };
          await this.send(
            jobEvent({
              type: 'page.attempt',
              ...attempt,
              detail: { compare: true },
            })
          );
          const began = Date.now();
          try {
            const { query, init } = await this.tagRequest(p, page, lang, ocr);
            query.set('engine', engine);
            const response = await ensureOk(
              await callPipeline(env, `/tag-page?${query}`, init),
              `tag page ${page} with ${engine}`
            );
            const got = response.headers.get('x-engine');
            if (got !== engine)
              throw permanent(
                'ENGINE_MISMATCH',
                `asked for ${engine}, got ${got}`
              );
            await sealed(env, env.PAGES).put(
              compareTaggedPageKey(p.tenantId, p.jobId, engine, page),
              await response.arrayBuffer(),
              { httpMetadata: { contentType: 'application/pdf' } }
            );
            await this.send(
              jobEvent({
                type: 'page.tagged',
                ...attempt,
                duration_ms: Date.now() - began,
                detail: {
                  compare: true,
                  engine_version: response.headers.get('x-engine-version'),
                  struct_elements: Number(
                    response.headers.get('x-struct-elements') ?? 0
                  ),
                  ocr_required: response.headers.get('x-ocr-required') === '1',
                },
              })
            );
            return true;
          } catch (error) {
            await this.send(
              jobEvent({
                type: 'page.attempt_failed',
                ...attempt,
                duration_ms: Date.now() - began,
                error_code: errorCodeOf(error),
                detail: { compare: true, message: errorMessageOf(error) },
              })
            );
            throw error;
          }
        }
      );
    } catch (error) {
      const code = errorCodeOf(error);
      const message = errorMessageOf(error);
      return step.do(`${name} failed`, STEP_RETRIES, async () => {
        await this.send(
          jobEvent({
            type: 'page.failed',
            ...base,
            error_code: code,
            detail: { compare: true, message },
          })
        );
        return false;
      });
    }
  }

  /**
   * Merge and validate one comparison engine's pages. The result is an `engine.compared`
   * event for the job view; nothing here touches the job's own output.
   */
  private async compareOutput(
    p: RemediateParams,
    engine: string,
    pages: number[],
    failed: number[],
    meta: { title: string; lang: string }
  ): Promise<{ ok: boolean }> {
    const env = this.env;
    const prefix = comparePrefix(p.tenantId, p.jobId, engine);
    const began = Date.now();
    const base = {
      job_id: p.jobId,
      tenant_id: p.tenantId,
      step: `compare ${engine}`,
      engine,
    };
    try {
      if (pages.length === 0)
        throw permanent('ALL_PAGES_FAILED', `${engine} tagged no pages`);
      const tagged = await Promise.all(
        pages.map(async (page) => {
          const object = await sealed(env, env.PAGES).get(
            compareTaggedPageKey(p.tenantId, p.jobId, engine, page)
          );
          if (!object)
            throw permanent('TAGGED_PAGE_MISSING', `page ${page} is not in R2`);
          return {
            page_number: page,
            pdf_b64: Buffer.from(await object.arrayBuffer()).toString('base64'),
          };
        })
      );
      const merged = await ensureOk(
        await callPipeline(env, `/merge?engine=${encodeURIComponent(engine)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            doc_meta: { ...meta, profile: p.profile },
            pages: tagged,
          }),
        }),
        `merge ${engine}`
      );
      const fonts = fontsFrom(merged);
      const output = new Uint8Array(await merged.arrayBuffer());
      await sealed(env, env.PAGES).put(`${prefix}output.pdf`, output, {
        httpMetadata: { contentType: 'application/pdf' },
      });
      let validation: Record<string, unknown> = {
        status: 'not_run',
        reason: 'no validator configured (VALIDATOR_URL is unset)',
      };
      if (env.VALIDATOR_URL) {
        const url = new URL('/validate', env.VALIDATOR_URL);
        url.searchParams.set('profile', p.profile);
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/pdf' },
          body: output,
        });
        if (response.ok) {
          const text = await response.text();
          await sealed(env, env.PAGES).put(`${prefix}verapdf.json`, text, {
            httpMetadata: { contentType: 'application/json' },
          });
          const result = JSON.parse(text) as Record<string, unknown>;
          validation = {
            status: 'run',
            compliant: result['compliant'],
            failed_rules: result['failed_rules'],
            failed_checks: result['failed_checks'],
            failures: Array.isArray(result['failures'])
              ? (result['failures'] as Record<string, unknown>[])
                  .slice(0, 20)
                  .map((f) => ({
                    clause: f['clause'],
                    test_number: f['test_number'],
                    description: f['description'],
                    failed_checks: f['failed_checks'],
                  }))
              : [],
          };
        } else {
          validation = { status: 'error', reason: `HTTP ${response.status}` };
        }
      }
      await this.send(
        jobEvent({
          type: 'engine.compared',
          ...base,
          duration_ms: Date.now() - began,
          detail: {
            pages: pages.length,
            failed_pages: failed,
            bytes: output.byteLength,
            fonts,
            validation,
          },
        })
      );
      return { ok: true };
    } catch (error) {
      await this.send(
        jobEvent({
          type: 'engine.compare_failed',
          ...base,
          duration_ms: Date.now() - began,
          error_code: errorCodeOf(error),
          detail: { message: errorMessageOf(error), failed_pages: failed },
        })
      );
      return { ok: false };
    }
  }

  /** OCRmyPDF and Tesseract on a page with no text layer (Spec 5B). */
  private async ocrPage(
    step: WorkflowStep,
    p: RemediateParams,
    page: number,
    lang: string
  ): Promise<OcrSummary> {
    const env = this.env;
    const db = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
      withTenant(env, p.tenantId, fn);
    const name = `page ${page} ocr`;
    try {
      return await step.do(
        name,
        { retries: PAGE_RETRIES, timeout: '10 minutes' },
        async (ctx): Promise<OcrSummary> => {
          const base = {
            job_id: p.jobId,
            tenant_id: p.tenantId,
            step: name,
            page,
            attempt: ctx.attempt,
          };
          const began = Date.now();
          await db((tx) =>
            updatePageTask(tx, p.jobId, page, {
              status: 'running',
              stage: 'ocr',
              attempts: ctx.attempt,
            })
          );
          const source = await sealed(env, env.PAGES).get(
            pageKey(p.tenantId, p.jobId, page)
          );
          if (!source)
            throw permanent('PAGE_MISSING', `page ${page} is not in R2`);
          const query = new URLSearchParams({ page: String(page), lang });
          const response = await callPipeline(env, `/ocr-page?${query}`, {
            method: 'POST',
            headers: { 'content-type': 'application/pdf' },
            body: await source.arrayBuffer(),
          });
          if (response.status === 422) {
            const body = (await response.json().catch(() => ({}))) as {
              error_code?: string;
              message?: string;
            };
            if (body.error_code === 'OCR_UNAVAILABLE') {
              // Not installed where the pipeline service runs (e.g. no tesseract on a laptop).
              await this.send(
                jobEvent({
                  type: 'page.ocr_skipped',
                  ...base,
                  detail: { reason: body.message ?? 'OCR is not installed' },
                })
              );
              return { status: 'skipped', reason: body.error_code };
            }
            throw permanent(
              body.error_code ?? 'OCR_REJECTED',
              body.message ?? `OCR rejected page ${page}`
            );
          }
          await ensureOk(response, `ocr page ${page}`);
          const result = (await response.json()) as {
            pdf_b64: string;
            page_text: PageTextJson;
            confidence: number | null;
            words: number;
            engine: string;
            engine_version: string;
            lang: string;
          };
          await sealed(env, env.PAGES).put(
            ocrPageKey(p.tenantId, p.jobId, page),
            Buffer.from(result.pdf_b64, 'base64'),
            { httpMetadata: { contentType: 'application/pdf' } }
          );
          const low =
            result.confidence === null ||
            result.confidence < ocrReviewConfidence(env);
          await db(async (tx) => {
            await setPageOcr(tx, p.jobId, page, result.confidence);
            await replaceReviewItems(
              tx,
              {
                tenantId: p.tenantId,
                documentId: p.documentId,
                jobId: p.jobId,
              },
              'ocr_page',
              page,
              low
                ? [
                    {
                      elementRef: `page:${page}`,
                      confidence: result.confidence,
                      proposed: {
                        words: result.words,
                        engine: result.engine,
                        engine_version: result.engine_version,
                        lang: result.lang,
                        reason:
                          result.words === 0
                            ? 'OCR found no words on a page without a text layer'
                            : `mean word confidence below ${ocrReviewConfidence(env)}`,
                      },
                    },
                  ]
                : []
            );
          });
          await this.send(
            jobEvent({
              type: 'page.ocr',
              ...base,
              duration_ms: Date.now() - began,
              detail: {
                confidence: result.confidence,
                words: result.words,
                engine: result.engine,
                engine_version: result.engine_version,
                lang: result.lang,
                needs_review: low,
              },
            })
          );
          return {
            status: 'done',
            confidence: result.confidence,
            words: result.words,
            engine_version: result.engine_version,
            pageText: result.page_text,
          };
        }
      );
    } catch (error) {
      const code = errorCodeOf(error);
      const message = errorMessageOf(error);
      return step.do(
        `${name} failed`,
        STEP_RETRIES,
        async (): Promise<OcrSummary> => {
          await this.send(
            jobEvent({
              type: 'page.ocr_failed',
              job_id: p.jobId,
              tenant_id: p.tenantId,
              step: name,
              page,
              error_code: code,
              detail: { message },
            })
          );
          return { status: 'failed', reason: code };
        }
      );
    }
  }

  /** Semantic QA of the merged file (Spec 6); low-confidence elements become review items. */
  private async semanticQa(
    p: RemediateParams,
    key: string,
    lang: string
  ): Promise<{
    elements: QaEntry[];
    needsReview: number;
    mode: string;
    at: string;
  }> {
    const env = this.env;
    const mode = qaMode(env);
    const merged = await sealed(env, env.ARTIFACTS).get(key);
    if (!merged) throw new StepError('OUTPUT_MISSING', `${key} is not in R2`);
    const response = await ensureOk(
      await callPipeline(env, `/qa?${new URLSearchParams({ lang })}`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf' },
        body: await merged.arrayBuffer(),
      }),
      'qa'
    );
    const result = (await response.json()) as {
      elements: QaEntry[];
      qa: { mode: string; model?: string; prompt_version?: string };
      usage?: { input_tokens: number; output_tokens: number };
    };
    if (result.qa.mode !== mode) {
      // The recipe names the QA model; output from another one must not be cached.
      throw permanent(
        'QA_MISMATCH',
        `expected QA_MODE ${mode}, the pipeline service runs ${result.qa.mode}`
      );
    }
    const threshold = qaConfidenceThreshold(env);
    const kindOf = {
      heading: 'heading_level',
      table: 'table_header',
      reading_order: 'reading_order',
    } as const;
    const flagged = result.elements.filter(
      (e) => e.kind !== 'figure' && e.confidence < threshold
    );
    await withTenant(env, p.tenantId, (tx) =>
      replaceQaReviewItems(
        tx,
        { tenantId: p.tenantId, documentId: p.documentId, jobId: p.jobId },
        flagged.map((e) => ({
          elementRef: e.element_id,
          kind: kindOf[e.kind as keyof typeof kindOf],
          confidence: e.confidence,
          proposed: {
            finding: e.finding,
            page: e.page_number,
            model: e.model,
            prompt_version: e.prompt_version,
          },
        }))
      )
    );
    // The usage meters (usage.ts) count QA elements and model tokens from this event.
    await this.send(
      jobEvent({
        type: 'qa.scored',
        job_id: p.jobId,
        tenant_id: p.tenantId,
        step: 'qa',
        detail: {
          ...result.qa,
          elements: result.elements.length,
          needs_review: flagged.length,
          usage: result.usage ?? null,
        },
      })
    );
    return {
      elements: result.elements,
      needsReview: flagged.length,
      mode,
      at: now(),
    };
  }

  /** Alt text for the page's figures (Spec 6), written to /Alt and to review_items. */
  private async describePage(
    step: WorkflowStep,
    p: RemediateParams,
    page: number,
    lang: string
  ): Promise<Pick<PageOutcome, 'described' | 'qa'>> {
    const env = this.env;
    const mode = altTextMode(env);
    const name = `page ${page} describe`;
    try {
      return await step.do(
        name,
        { retries: PAGE_RETRIES, timeout: '10 minutes' },
        async (ctx): Promise<Pick<PageOutcome, 'described' | 'qa'>> => {
          const base = {
            job_id: p.jobId,
            tenant_id: p.tenantId,
            step: name,
            page,
            attempt: ctx.attempt,
          };
          const began = Date.now();
          const tagged = await sealed(env, env.PAGES).get(
            taggedPageKey(p.tenantId, p.jobId, page)
          );
          if (!tagged)
            throw permanent('TAGGED_PAGE_MISSING', `page ${page} is not in R2`);
          const query = new URLSearchParams({ page: String(page), lang });
          const response = await ensureOk(
            await callPipeline(env, `/describe-page?${query}`, {
              method: 'POST',
              headers: { 'content-type': 'application/pdf' },
              body: await tagged.arrayBuffer(),
            }),
            `describe page ${page}`
          );
          const result = (await response.json()) as {
            pdf_b64: string;
            figures: FigureResult[];
            describer: {
              mode: string;
              model?: string;
              prompt_version?: string;
            };
            usage?: { input_tokens: number; output_tokens: number };
          };
          if (result.describer.mode !== mode) {
            // The recipe names the alt text model; output from another one must not be cached.
            throw permanent(
              'DESCRIBER_MISMATCH',
              `expected ALT_TEXT_MODE ${mode}, the pipeline service runs ${result.describer.mode}`
            );
          }
          await sealed(env, env.PAGES).put(
            describedPageKey(p.tenantId, p.jobId, page),
            Buffer.from(result.pdf_b64, 'base64'),
            { httpMetadata: { contentType: 'application/pdf' } }
          );
          const review = result.figures.filter((f) => f.needs_review);
          await withTenant(env, p.tenantId, async (tx) => {
            await setPageAltTextCount(
              tx,
              p.jobId,
              page,
              result.figures.filter((f) => f.status === 'described').length
            );
            await replaceReviewItems(
              tx,
              {
                tenantId: p.tenantId,
                documentId: p.documentId,
                jobId: p.jobId,
              },
              'alt_text',
              page,
              review.map((f) => ({
                elementRef: f.element_ref,
                confidence: f.confidence,
                proposed: {
                  status: f.status,
                  alt: f.alt,
                  decorative: f.decorative,
                  long_description: f.long_description,
                  source: f.source,
                  model: f.model,
                  prompt_version: f.prompt_version,
                  crop: f.crop,
                  note: f.note,
                },
              }))
            );
          });
          await this.send(
            jobEvent({
              type: 'page.described',
              ...base,
              duration_ms: Date.now() - began,
              detail: {
                ...result.describer,
                usage: result.usage ?? null,
                needs_review: review.length,
                figures: result.figures.map((f) => ({
                  ...f,
                  long_description: f.long_description?.slice(0, 500) ?? null,
                })),
              },
            })
          );
          return {
            described: true,
            qa: result.figures
              .filter((f) => f.status === 'described' && f.confidence !== null)
              .map((f) => ({
                element_id: f.element_ref,
                page_number: page,
                kind: 'figure' as const,
                confidence: f.confidence as number,
                finding: `alt text written by ${f.source}; pending human review`,
                model: f.model ?? result.describer.model ?? 'unknown',
                prompt_version:
                  f.prompt_version ??
                  result.describer.prompt_version ??
                  'unknown',
              })),
          };
        }
      );
    } catch (error) {
      const code = errorCodeOf(error);
      const message = errorMessageOf(error);
      return step.do(
        `${name} failed`,
        STEP_RETRIES,
        async (): Promise<Pick<PageOutcome, 'described' | 'qa'>> => {
          await this.send(
            jobEvent({
              type: 'page.describe_failed',
              job_id: p.jobId,
              tenant_id: p.tenantId,
              step: name,
              page,
              error_code: code,
              detail: { message },
            })
          );
          return { described: false };
        }
      );
    }
  }

  /** Tag one page (with the OCR text when OCR ran), or record it failed once its retries run out. */
  private async tagPage(
    step: WorkflowStep,
    p: RemediateParams,
    page: number,
    lang: string,
    ocr: OcrSummary | null = null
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
            const { query, init } = await this.tagRequest(p, page, lang, ocr);
            if (p.debugFailPages?.includes(page)) query.set('fail', '1');
            const response = await ensureOk(
              await callPipeline(env, `/tag-page?${query}`, init),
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
            await sealed(env, env.PAGES).put(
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
  /** The html_first output: the pipeline service builds it from the merged file's tags. */
  private async exportHtml(
    p: RemediateParams,
    prefix: string,
    outputPath: string,
    status: JobStatus,
    /** Without a title or lang the builder takes the PDF's own metadata title and /Lang. */
    meta: { title: string | null; lang: string | null },
    /** Where the page goes; by default the cached (or the partial job's own) output.html. */
    destination?: string
  ): Promise<FileEntry & { at: string; stats: Record<string, number> }> {
    const env = this.env;
    const merged = await sealed(env, env.ARTIFACTS).get(
      `${prefix}${outputPath}`
    );
    if (!merged)
      throw new StepError('OUTPUT_MISSING', 'the merged output is not in R2');
    const query = new URLSearchParams();
    if (meta.title) query.set('title', meta.title);
    if (meta.lang) query.set('lang', meta.lang);
    const response = await ensureOk(
      await callPipeline(env, `/export-html?${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf' },
        body: await merged.arrayBuffer(),
      }),
      'export html'
    );
    const result = (await response.json()) as {
      html: string;
      builder_version: string;
      headings: number;
      tables: number;
      figures: number;
      links: number;
      figures_without_alt: number;
      figures_with_image?: number;
    };
    // The recipe names the builder version; a different builder must not fill this cache entry.
    if (result.builder_version !== env.HTML_BUILDER_VERSION) {
      throw permanent(
        'HTML_BUILDER_MISMATCH',
        `the pipeline service builds HTML ${result.builder_version}, the recipe names ${env.HTML_BUILDER_VERSION}`
      );
    }
    const path =
      destination ??
      (status === 'completed'
        ? 'output.html'
        : `partial/${p.jobId}/output.html`);
    const bytes = new TextEncoder().encode(result.html);
    await sealed(env, env.ARTIFACTS).put(`${prefix}${path}`, bytes, {
      httpMetadata: { contentType: 'text/html; charset=utf-8' },
      customMetadata: { job_id: p.jobId, status },
    });
    return {
      path,
      sha256: await sha256Hex(bytes),
      bytes: bytes.byteLength,
      at: now(),
      stats: {
        headings: result.headings,
        tables: result.tables,
        figures: result.figures,
        links: result.links,
        figures_without_alt: result.figures_without_alt,
        figures_with_image: result.figures_with_image ?? 0,
      },
    };
  }

  /**
   * The review run: once a person has answered every review item of a finished job, the
   * edited alt text goes into the delivered PDF (a new object, so the cached artifact other
   * jobs share is unchanged), the PDF/UA check runs on it again and a new revision of the
   * evidence pack records the answers. For html_first the edits go into the tagged PDF beside
   * the page, and the page is rebuilt from it and checked by the HTML validator. The job keeps
   * its status throughout.
   */
  private async reviewRun(
    p: RemediateParams,
    revision: number,
    prefix: string,
    step: WorkflowStep
  ) {
    const env = this.env;
    const db = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
      withTenant(env, p.tenantId, fn);
    const started = await step.do('review start', async () => now());
    const load = await step.do(
      'review load',
      STEP_RETRIES,
      (): Promise<ReviewLoad> =>
        db(async (tx) => {
          const job = await getJob(tx, p.jobId);
          if (!job || (job.status !== 'completed' && job.status !== 'partial'))
            throw permanent('JOB_NOT_FINISHED', 'the job has not finished');
          const pack = (await getEvidencePack(tx, p.jobId)) as
            { manifest_sha256: string; revision: number } | undefined;
          const items = await tx.query<{
            element_ref: string;
            kind: string;
            status: string;
            resolution: ReviewLoad['items'][number]['resolution'];
            resolved_by: string | null;
            resolved_at: Date | string | null;
          }>(
            `SELECT element_ref, kind, status, resolution, resolved_by, resolved_at
               FROM review_items WHERE job_id = $1 ORDER BY element_ref`,
            [p.jobId]
          );
          return {
            status: job.status,
            outputKey: job.output_key,
            pages: job.page_count ?? 0,
            failed: job.failed_pages ?? [],
            validation: (job.validation as ValidationSummary | null) ?? null,
            pack: pack
              ? {
                  manifest_sha256: pack.manifest_sha256.trim(),
                  revision: Number(pack.revision ?? 1),
                }
              : null,
            open: items.filter((i) => i.status === 'open').length,
            items: items
              .filter((i) => i.status !== 'open')
              .map((i) => ({
                element_ref: i.element_ref,
                kind: i.kind,
                status: i.status,
                resolution: i.resolution,
                resolved_by: i.resolved_by,
                resolved_at: new Date(
                  i.resolved_at ?? Date.now()
                ).toISOString(),
              })),
          };
        })
    );
    // Someone reopened an item, or answered it again, since this run was started.
    if (load.open > 0)
      return { status: 'skipped', reason: 'items are open again' };
    if (load.pack && load.pack.revision >= revision)
      return { status: 'skipped', reason: 'this revision is already written' };

    const edits = load.items.filter(
      (i) => i.kind === 'alt_text' && i.status === 'edited' && i.resolution
    );
    const isPdf = !!load.outputKey?.endsWith('.pdf');
    // html_first: the edits go into the tagged PDF the page was built from, which always sits
    // beside it (written by merge, or by an earlier review run), and the page is rebuilt.
    const isHtml = !!load.outputKey?.endsWith('/output.html');
    const output = await step.do(
      'review apply',
      STEP_RETRIES,
      async (): Promise<
        (FileEntry & { applied: string[]; missing: string[] }) | null
      > => {
        if (!load.outputKey || !load.outputKey.startsWith(prefix)) return null;
        // With no edits an html_first page is left as it is, with no file in the revision.
        if (!isPdf && !(isHtml && edits.length > 0)) return null;
        const source = isHtml
          ? `${load.outputKey.slice(0, -'html'.length)}pdf`
          : load.outputKey;
        const object = await sealed(env, env.ARTIFACTS).get(source);
        if (!object)
          throw new StepError(
            'OUTPUT_MISSING',
            'the delivered file is not in R2'
          );
        const original = new Uint8Array(await object.arrayBuffer());
        if (edits.length === 0) {
          return {
            path: load.outputKey.slice(prefix.length),
            sha256: await sha256Hex(original),
            bytes: original.byteLength,
            applied: [],
            missing: [],
          };
        }
        const response = await ensureOk(
          await callPipeline(env, '/apply-review', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              pdf_b64: Buffer.from(original).toString('base64'),
              changes: edits.map((e) => ({
                element_ref: e.element_ref,
                alt: e.resolution?.alt ?? '',
                decorative: e.resolution?.decorative === true,
              })),
            }),
          }),
          'apply review'
        );
        const body = (await response.json()) as {
          pdf_b64: string;
          applied: string[];
          missing: string[];
        };
        const reviewed = new Uint8Array(Buffer.from(body.pdf_b64, 'base64'));
        const path = `reviewed/${p.jobId}/${revision}/output.pdf`;
        await sealed(env, env.ARTIFACTS).put(`${prefix}${path}`, reviewed, {
          httpMetadata: { contentType: 'application/pdf' },
          customMetadata: {
            job_id: p.jobId,
            review_revision: String(revision),
          },
        });
        return {
          path,
          sha256: await sha256Hex(reviewed),
          bytes: reviewed.byteLength,
          applied: body.applied,
          missing: body.missing,
        };
      }
    );
    const changed = !!output && output.applied.length > 0;

    // html_first: the page is rebuilt from the reviewed PDF into the revision's own folder,
    // so the cached page other jobs share is never overwritten.
    const revisionDir = `reviewed/${p.jobId}/${revision}`;
    const page =
      changed && isHtml
        ? await step.do('review export html', STEP_RETRIES, () =>
            this.exportHtml(
              p,
              prefix,
              output.path,
              load.status,
              { title: p.title || null, lang: p.lang || null },
              `${revisionDir}/output.html`
            )
          )
        : null;

    // The changed file is checked again (the page, for html_first); an unchanged one keeps its
    // report.
    const validation: ValidationSummary = changed
      ? await step.do('review validate', STEP_RETRIES, () =>
          page
            ? this.validate(
                p,
                prefix,
                page.path,
                load.status,
                true,
                `${revisionDir}/validator/html.json`
              )
            : this.validate(p, prefix, output.path, load.status, true)
        )
      : (load.validation ?? {
          status: 'not_run',
          reason: 'the delivered file has no PDF/UA report',
          at: now(),
        });

    const applied = new Set(output?.applied ?? []);
    const resolvedTimes = load.items.map((i) => i.resolved_at).sort();
    const last = load.items.find(
      (i) => i.resolved_at === resolvedTimes[resolvedTimes.length - 1]
    );
    const evidence = load.pack
      ? await step.do('review evidence', STEP_RETRIES, () =>
          this.evidence(p, {
            status: load.status === 'partial' ? 'partial' : 'completed',
            started,
            pages: {
              total: load.pages,
              succeeded: load.pages - load.failed.length,
              failed: load.failed,
            },
            files: output
              ? [
                  {
                    path: output.path,
                    sha256: output.sha256,
                    bytes: output.bytes,
                  },
                  ...(page
                    ? [
                        {
                          path: page.path,
                          sha256: page.sha256,
                          bytes: page.bytes,
                        },
                        ...(validation.file ? [validation.file] : []),
                      ]
                    : []),
                ]
              : [],
            validation,
            qa: [],
            timeline: [
              { at: started, step: 'review', status: 'started' },
              ...(changed
                ? [
                    {
                      at: validation.at,
                      step: 'review validate',
                      status: validation.status,
                      detail: { applied: output.applied.length },
                    },
                  ]
                : []),
            ],
            review: {
              revision,
              supersedes: load.pack!.manifest_sha256,
              items_total: load.items.length,
              verified_by: last?.resolved_by ?? null,
              verified_at: last?.resolved_at ?? now(),
              decisions: load.items.map((i) => ({
                element_ref: i.element_ref,
                kind: i.kind,
                action: (i.resolution?.action ?? 'approve') as
                  'approve' | 'edit' | 'reject',
                ...(i.resolution?.action === 'edit'
                  ? {
                      alt: i.resolution.alt ?? '',
                      decorative: i.resolution.decorative === true,
                    }
                  : {}),
                resolved_by: i.resolved_by,
                resolved_at: i.resolved_at,
                applied: applied.has(i.element_ref),
              })),
            },
          })
        )
      : null;

    await step.do('review finish', STEP_RETRIES, () =>
      db(async (tx) => {
        if (changed) {
          const summary: Partial<ValidationSummary> = { ...validation };
          delete summary.file;
          delete summary.at;
          await tx.query(
            `UPDATE jobs SET output_key = $2, validation = $3, updated_at = now()
              WHERE id = $1`,
            [
              p.jobId,
              `${prefix}${(page ?? output).path}`,
              JSON.stringify(summary),
            ]
          );
        }
        // Each edit records whether it reached the file, for the review screen.
        for (const item of edits) {
          await tx.query(
            `UPDATE review_items
                SET resolution = resolution || jsonb_build_object('applied', $3::boolean)
              WHERE job_id = $1 AND element_ref = $2 AND status = 'edited'`,
            [p.jobId, item.element_ref, applied.has(item.element_ref)]
          );
        }
        if (evidence?.status === 'run' && load.items.length > 0) {
          await tx.query(
            `UPDATE evidence_packs SET verified_by = $2, verified_at = $3
              WHERE job_id = $1 AND revision = $4`,
            [
              p.jobId,
              last?.resolved_by ?? null,
              last?.resolved_at ?? now(),
              revision,
            ]
          );
        }
      })
    );
    return {
      status: 'reviewed',
      revision,
      applied: output?.applied.length ?? 0,
      missing: output?.missing ?? [],
      evidence: evidence?.status ?? 'not_run',
    };
  }

  private async validate(
    p: RemediateParams,
    prefix: string,
    outputPath: string,
    status: JobStatus,
    /** A review run leaves the finished job's status alone. */
    quiet = false,
    /** Where the report goes; by default beside the cached (or partial) output. */
    reportPath?: string
  ): Promise<ValidationSummary> {
    const env = this.env;
    if (!env.VALIDATOR_URL) {
      return {
        status: 'not_run',
        reason: 'no validator configured (VALIDATOR_URL is unset)',
        at: now(),
      };
    }
    if (!quiet)
      await withTenant(env, p.tenantId, (tx) =>
        updateJob(tx, p.jobId, { status: 'validating' })
      );
    const output = await sealed(env, env.ARTIFACTS).get(
      `${prefix}${outputPath}`
    );
    if (!output)
      throw new StepError('OUTPUT_MISSING', 'the merged output is not in R2');
    const isHtml = outputPath.endsWith('.html');
    const url = new URL('/validate', env.VALIDATOR_URL);
    url.searchParams.set('profile', p.profile);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': isHtml ? 'text/html; charset=utf-8' : 'application/pdf',
      },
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
    const report = isHtml ? 'validator/html.json' : 'validator/verapdf.json';
    const path =
      reportPath ??
      (status === 'completed' ? report : `partial/${p.jobId}/${report}`);
    const bytes = new TextEncoder().encode(text);
    await sealed(env, env.ARTIFACTS).put(`${prefix}${path}`, bytes, {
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
      qa: QaEntry[];
      timeline: TimelineEntry[];
      /** A review revision: written beside the first pack, which stays as it was. */
      review?: ReviewRecord;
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
    if (!run.review)
      await withTenant(env, p.tenantId, (tx) =>
        updateJob(tx, p.jobId, { status: 'evidence' })
      );
    // The pack takes the validator's report or nothing: without one (no validator configured,
    // or html_first before the HTML validator exists) it records validation as not run.
    let validation: unknown = null;
    // The tenant's retention period, read now: a raise after this pack is written reaches
    // it through the retention sweep (retention.ts).
    const years = await tenantRetentionYears(env, p.tenantId);
    if (run.validation.report_key) {
      const report = await sealed(env, env.ARTIFACTS).get(
        run.validation.report_key
      );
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
          qa: run.qa,
          timeline: run.timeline,
          started_at: run.started,
          completed_at: now(),
          retention_days: retentionDays(new Date(), years),
          ...(run.review ? { review: run.review } : {}),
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
        ...(run.review
          ? { revision: run.review.revision, supersedes: run.review.supersedes }
          : {}),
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
  const summary: Partial<ValidationSummary> = { ...validation };
  delete summary.file;
  delete summary.at;
  await tx.query(
    `UPDATE jobs SET validation = $2, remediation = $3 WHERE id = $1`,
    [jobId, JSON.stringify(summary), JSON.stringify(remediation)]
  );
}
