// Bindings and settings of the pipeline Worker (wrangler.jsonc; Alchemy in deployed stages).
import type { RemediateParams } from './remediate.ts';

export type Tier = 'free' | 'team' | 'campus' | 'system';

export interface Env {
  // R2 buckets (ADR-0013). EVIDENCE is not here: evidence goes to the S3 Object Lock bucket
  // through the evidence step (Pipeline Spec 4), never from this Worker.
  INCOMING: R2Bucket;
  ORIGINALS: R2Bucket;
  ARTIFACTS: R2Bucket;
  PAGES: R2Bucket;

  REMEDIATE: Workflow<RemediateParams>;
  JOB_EVENTS: Queue<JobEvent>;
  HYPERDRIVE: Hyperdrive;
  /** The `pipeline` Container (Durable Object namespace). Unused when PIPELINE_URL is set. */
  PIPELINE: DurableObjectNamespace;

  /** `local`, `dev`, `staging` or `prod`. `local` enables the test console and debug faults. */
  ENVIRONMENT: string;
  /** Call the Python steps at this URL instead of a Container (local runs without Docker). */
  PIPELINE_URL?: string;
  /** veraPDF validator (Pipeline Spec 4). Unset: validation is recorded as not_run. */
  VALIDATOR_URL?: string;
  /** "1" to run the evidence step (Pipeline Spec 4) in the pipeline service. */
  EVIDENCE_ENABLED?: string;
  /** Tenant used when a request carries no X-Tenant-Id (local only; auth is not built yet). */
  DEV_TENANT_ID?: string;

  ENGINE_NAME: string;
  ENGINE_VERSION: string;
  VALIDATOR_NAME: string;
  VALIDATOR_VERSION: string;
  BEDROCK_MODEL_ALT_TEXT: string;
  BEDROCK_MODEL_SEMANTIC_QA: string;
  BEDROCK_MODEL_CLASSIFY: string;
  /** JSON object, e.g. {"alt_text":"alt_text.v1","qa":"qa.v1"}. */
  PROMPT_VERSIONS: string;
  GUARDRAIL_VERSION?: string;
  /** JSON object of page steps in flight per job by tier (config.pageConcurrencyByTier). */
  PAGE_CONCURRENCY_BY_TIER: string;
  /** Tier used for page concurrency until plan_limits exists. */
  DEFAULT_TIER?: string;
  /** Largest upload accepted, in bytes. */
  MAX_UPLOAD_BYTES?: string;
}

/**
 * A stage event on the `job-events` Queue. The consumer mirrors each one into `job_events`
 * (services/db 0004), which the job timeline reads. `id` makes a redelivery a no-op.
 */
export interface JobEvent {
  id: string;
  type:
    | 'job.created'
    | 'job.cache_hit'
    | 'job.started'
    | 'step.started'
    | 'step.finished'
    | 'step.failed'
    | 'page.attempt'
    | 'page.tagged'
    | 'page.attempt_failed'
    | 'page.failed'
    | 'job.completed'
    | 'job.partial'
    | 'job.failed';
  job_id: string;
  tenant_id: string;
  at: string;
  /** split, merge, validate, evidence, finish; or `page N` for page events. */
  step?: string;
  page?: number;
  /** 1 for the first try; a retried step or page counts up. */
  attempt?: number;
  /** The engine that tagged a page, so runs of several engines can sit side by side. */
  engine?: string;
  duration_ms?: number;
  error_code?: string;
  detail?: Record<string, unknown>;
}

export const isLocal = (env: Env): boolean => env.ENVIRONMENT === 'local';

export function pageConcurrency(env: Env, tier: Tier): number {
  const table = JSON.parse(env.PAGE_CONCURRENCY_BY_TIER) as Partial<
    Record<Tier, number>
  >;
  const value = table[tier];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `PAGE_CONCURRENCY_BY_TIER has no positive integer for tier ${tier}`
    );
  }
  return value;
}
