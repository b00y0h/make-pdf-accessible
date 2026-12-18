// Bindings and settings of the pipeline Worker (wrangler.jsonc; Alchemy in deployed stages).
import type { CrawlParams } from './crawl.ts';
import type { RemediateParams } from './remediate.ts';

export type Tier = 'free' | 'starter' | 'team' | 'campus' | 'system';

export interface Env {
  // R2 buckets (ADR-0013). EVIDENCE is not here: evidence goes to the S3 Object Lock bucket
  // through the evidence step (Pipeline Spec 4), never from this Worker.
  INCOMING: R2Bucket;
  ORIGINALS: R2Bucket;
  ARTIFACTS: R2Bucket;
  PAGES: R2Bucket;

  REMEDIATE: Workflow<RemediateParams>;
  /** The `crawl` Workflow (Inventory Spec 2). */
  CRAWL: Workflow<CrawlParams>;
  /** Job events, and the webhook attempts they lead to (webhooks.ts). */
  JOB_EVENTS: Queue<QueueBody>;
  HYPERDRIVE: Hyperdrive;
  /** Requests per client IP to the public Accessible Links (absent: no limit). */
  LINK_LIMITER?: RateLimit;
  /** The `pipeline` Container (Durable Object namespace). Unused when PIPELINE_URL is set. */
  PIPELINE: DurableObjectNamespace;

  /** `local`, `dev`, `staging` or `prod`. `local` enables the test console and debug faults. */
  ENVIRONMENT: string;
  /** Call the Python steps at this URL instead of a Container (local runs without Docker). */
  PIPELINE_URL?: string;
  /** The `crawler` Container (Durable Object namespace). Unused when CRAWLER_URL is set. */
  CRAWLER?: DurableObjectNamespace;
  /** Call the crawler service at this URL instead of a Container (local runs). */
  CRAWLER_URL?: string;
  /**
   * Postgres URL for the crawler Container, as the app role (secret). The Container connects
   * itself because it cannot use HYPERDRIVE.
   */
  CRAWLER_DATABASE_URL?: string;
  /**
   * AWS credentials for the pipeline Container (IAM Roles Anywhere, ADR-0013): its workload
   * certificate and key from the Secrets Store, and what aws_signing_helper needs. All unset
   * locally and where the environment has no Roles Anywhere profile yet (aws.ts).
   */
  AWS_RA_CERT?: SecretsStoreSecret;
  AWS_RA_KEY?: SecretsStoreSecret;
  AWS_REGION?: string;
  AWS_RA_TRUST_ANCHOR_ARN?: string;
  AWS_RA_PROFILE_ARN?: string;
  AWS_RA_ROLE_ARN?: string;
  /** veraPDF validator (Pipeline Spec 4). Unset: validation is recorded as not_run. */
  VALIDATOR_URL?: string;
  /** "1" to run the evidence step (Pipeline Spec 4) in the pipeline service. */
  EVIDENCE_ENABLED?: string;
  /** The evidence store (infra platform/pipeline.ts pipelineEvidenceVars), for the Container. */
  EVIDENCE_BUCKET?: string;
  EVIDENCE_KMS_KEY_ID?: string;
  EVIDENCE_OBJECT_LOCK_MODE?: string;
  EVIDENCE_RETENTION_DAYS?: string;
  /**
   * SSE-C on R2 (objectkeys.ts): "1" writes new objects with per-prefix data keys wrapped
   * under `${DATA_KEY_ALIAS_PREFIX}team|campus`. Reads handle both either way.
   */
  R2_SSEC?: string;
  DATA_KEY_ALIAS_PREFIX?: string;
  /** The Object Lock bucket for monthly audit exports (auditexport.ts); unset: off. */
  AUDIT_EXPORT_BUCKET?: string;
  /**
   * OCR for scanned pages (OCRmyPDF and Tesseract in the pipeline service), named in the
   * recipe, e.g. "ocrmypdf-17". Empty: scanned pages are tagged without OCR.
   */
  OCR_ENGINE?: string;
  /** Pages whose mean OCR word confidence is below this get an ocr_page review item. */
  OCR_REVIEW_CONFIDENCE?: string;
  /**
   * Who writes figure alt text: "stub" (canned text, no cost; the default), "bedrock"
   * (Claude through Bedrock, BEDROCK_MODEL_ALT_TEXT) or "off". The pipeline service must run
   * with the same ALT_TEXT_MODE; a mismatch fails the page rather than mislabel the recipe.
   */
  ALT_TEXT_MODE?: string;
  /**
   * Who checks headings, tables and reading order after merge: "rules" (deterministic
   * checks, no cost; the default), "bedrock" (the rules plus Claude, BEDROCK_MODEL_SEMANTIC_QA)
   * or "off". The pipeline service must run with the same QA_MODE.
   */
  QA_MODE?: string;
  /** Semantic QA elements scored below this become review items (default 0.6). */
  QA_CONFIDENCE_THRESHOLD?: string;
  /**
   * The auth Worker (workers/auth), which checks session cookies and bearer session tokens.
   * Unset: only API keys work.
   */
  AUTH?: Fetcher;
  /** Where people sign in (the auth Worker's public URL); the console links to it. */
  AUTH_URL?: string;
  /**
   * The customer dashboard Worker (dashboard.ts): it serves every path this Worker does not.
   * Unset (production for now, and local runs): those paths answer 404.
   */
  DASHBOARD?: Fetcher;

  ENGINE_NAME: string;
  ENGINE_VERSION: string;
  /**
   * More engines to run on every page beside ENGINE_NAME, comma-separated (e.g. "inhouse"),
   * so the job view can put their results side by side. The pipeline service must load them
   * (MPA_COMPARE_ENGINES). They never change the job's output, status or cache entry.
   */
  COMPARE_ENGINES?: string;
  VALIDATOR_NAME: string;
  VALIDATOR_VERSION: string;
  /**
   * The pipeline service's HTML_BUILDER_VERSION (services/pipeline mpa_pipeline.exports.html),
   * part of the html_first recipe; test/recipe.test.ts checks the two agree.
   */
  HTML_BUILDER_VERSION: string;
  /** The html_first validator (services/pipeline validator-html): axe-core and Nu. */
  HTML_VALIDATOR_NAME: string;
  /** "<axe-core>+<vnu>", as validator-html/package.json pins them. */
  HTML_VALIDATOR_VERSION: string;
  BEDROCK_MODEL_ALT_TEXT: string;
  BEDROCK_MODEL_SEMANTIC_QA: string;
  BEDROCK_MODEL_CLASSIFY: string;
  /** JSON object, e.g. {"alt_text":"alt_text.v1","qa":"qa.v1"}. */
  PROMPT_VERSIONS: string;
  GUARDRAIL_VERSION?: string;
  /** JSON object of page steps in flight per job by tier (config.pageConcurrencyByTier). */
  PAGE_CONCURRENCY_BY_TIER: string;
  /** Tier used when the tenant's plan is unknown (locally). */
  DEFAULT_TIER?: string;
  /** Largest upload accepted, in bytes. */
  MAX_UPLOAD_BYTES?: string;
  /**
   * 32 bytes, hex: encrypts webhook signing secrets at rest (webhooks.ts). A secret; Alchemy
   * generates one per stage. Unset: the webhook routes answer 503.
   */
  WEBHOOK_KEK?: string;
  /** The customer dashboard, linked from connected plugins. Unset: none (local: the console). */
  DASHBOARD_URL?: string;
  /** This Worker's public base URL, for links in webhook payloads. */
  PUBLIC_URL?: string;
  /**
   * Operator keys for /v1/prospects without a browser session (prospects.ts operatorKeyOf):
   * `<sha256 hex of the key>=<notify address>` pairs, comma-separated. Only hashes are
   * configured; the key itself lives with whoever runs the crawls. Unset: none.
   */
  OPERATOR_KEYS?: string;
  /**
   * Comma-separated origins of the marketing site, which may start a free crawl
   * (freecrawl.ts, CORS). Unset: no browser origin may (locally any localhost may).
   */
  MARKETING_ORIGINS?: string;
  /**
   * Cloudflare Turnstile on the marketing site's free crawl form (freecrawl.ts): the widget's
   * site key, served to the form, and its secret, checked on the server. Unset secret: free
   * crawls answer 503, except locally where the check is skipped.
   */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Customer notices (notify.ts): the Email Sending binding and its sender, prod only. */
  EMAIL?: SendEmail;
  EMAIL_FROM?: string;
  /** Stripe secret key (test mode outside prod). Unset: the billing routes answer 503. */
  STRIPE_SECRET_KEY?: string;
  /** The signing secret of this stage's Stripe webhook endpoint (billing.ts). */
  STRIPE_WEBHOOK_SECRET?: string;
  /** A fake Stripe API for local end-to-end tests; honoured only when ENVIRONMENT is local. */
  STRIPE_API_BASE?: string;
  /** Where Stripe Checkout's "back" goes; default: this Worker's welcome page. */
  BILLING_CANCEL_URL?: string;
}

/** A webhook delivery to try now (webhooks.ts), on the same Queue as job events. */
export interface WebhookAttempt {
  kind: 'webhook.attempt';
  tenant_id: string;
  delivery_id: string;
}

/** Check that a publication is live (connectors.ts), on the same Queue. */
export interface PublicationVerify {
  kind: 'publication.verify';
  tenant_id: string;
  publication_id: string;
}

/** Send one job's overage pages to the Stripe meter (billing.ts), on the same Queue. */
export interface BillingReport {
  kind: 'billing.report';
  tenant_id: string;
  job_id: string;
}

export type QueueBody =
  JobEvent | WebhookAttempt | PublicationVerify | BillingReport;

export const isBillingReport = (body: QueueBody): body is BillingReport =>
  (body as BillingReport).kind === 'billing.report';

export const isWebhookAttempt = (body: QueueBody): body is WebhookAttempt =>
  (body as WebhookAttempt).kind === 'webhook.attempt';

export const isPublicationVerify = (
  body: QueueBody
): body is PublicationVerify =>
  (body as PublicationVerify).kind === 'publication.verify';

/**
 * A stage event on the `job-events` Queue. The consumer mirrors each one into `job_events`
 * (services/db 0004), which the job timeline reads. `id` makes a redelivery a no-op.
 */
export interface JobEvent {
  id: string;
  type:
    | 'job.waiting'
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
    | 'page.ocr'
    | 'page.ocr_skipped'
    | 'page.ocr_failed'
    | 'page.described'
    | 'page.describe_failed'
    | 'engine.compared'
    | 'engine.compare_failed'
    | 'qa.scored'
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

export type AltTextMode = 'off' | 'stub' | 'bedrock';

export function altTextMode(env: Env): AltTextMode {
  const mode = env.ALT_TEXT_MODE || 'stub';
  if (mode !== 'off' && mode !== 'stub' && mode !== 'bedrock') {
    throw new Error(`ALT_TEXT_MODE must be off, stub or bedrock, got ${mode}`);
  }
  return mode;
}

/** The alt text model the recipe names: the Bedrock model id, "stub" or "none". */
export function altTextModel(env: Env): string {
  const mode = altTextMode(env);
  if (mode === 'bedrock') return env.BEDROCK_MODEL_ALT_TEXT;
  return mode === 'stub' ? 'stub' : 'none';
}

export type QaMode = 'off' | 'rules' | 'bedrock';

export function qaMode(env: Env): QaMode {
  const mode = env.QA_MODE || 'rules';
  if (mode !== 'off' && mode !== 'rules' && mode !== 'bedrock') {
    throw new Error(`QA_MODE must be off, rules or bedrock, got ${mode}`);
  }
  return mode;
}

/** The semantic QA model the recipe names: the Bedrock model id, "rules" or "none". */
export function qaModel(env: Env): string {
  const mode = qaMode(env);
  if (mode === 'bedrock') return env.BEDROCK_MODEL_SEMANTIC_QA;
  return mode === 'rules' ? 'rules' : 'none';
}

export function qaConfidenceThreshold(env: Env): number {
  const value = Number(env.QA_CONFIDENCE_THRESHOLD ?? '0.6');
  return Number.isFinite(value) ? value : 0.6;
}

/** COMPARE_ENGINES as a list, without the main engine and duplicates. */
export function compareEngines(env: Env): string[] {
  const names = (env.COMPARE_ENGINES ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name && name !== env.ENGINE_NAME);
  return [...new Set(names)];
}

export const ocrEnabled = (env: Env): boolean => Boolean(env.OCR_ENGINE);

export function ocrReviewConfidence(env: Env): number {
  const value = Number(env.OCR_REVIEW_CONFIDENCE ?? '0.85');
  return Number.isFinite(value) ? value : 0.85;
}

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
