// The pipeline Worker (workers/pipeline; ADR-0013, Pipeline Spec 5, Inventory Spec 2), once per
// environment:
//
//   Worker      the jobs API (/v1/jobs), the crawl routes (/v1/sites/:id/crawls, /v1/crawls),
//               the `remediate` and `crawl` Workflows and the `job-events` consumer
//   Containers  `pipeline` (services/pipeline: split, OCR, tag, describe, merge) and `crawler`
//               (services/crawler: crawl batches and triage), each sleeping when idle
//   Queue       <prefix>-job-events, consumed by the same Worker
//   Hyperdrive  the environment's Neon branch as app_rw (row-level security applies)
//   Random      WEBHOOK_KEK, which encrypts webhook signing secrets (workers/pipeline webhooks.ts)
//   Turnstile   the widget on the marketing site's free crawl form; the Worker checks its tokens
//               (workers/pipeline freecrawl.ts). Needs Account > Turnstile > Edit on the token.
//
// The R2 buckets belong to the platform stack (src/platform/r2.ts) and are bound by name here.
// The database URLs come from the deploy's environment: `mpa-db app-env` (services/db) derives
// them from DATABASE_MIGRATOR_URL and puts DATABASE_APP_URL (direct, for Hyperdrive) and
// DATABASE_APP_POOLED_URL (for the crawler Container, which cannot use Hyperdrive) in it.
//
// Sign-in: the auth Worker (src/platform/auth.ts) is bound as AUTH, so a signed-in session
// works beside API keys. The dashboard Worker (src/platform/dashboard.ts) is bound as DASHBOARD
// outside production and serves every path this Worker does not. Not yet here: the validator Container and the evidence step (validation and evidence are recorded as not_run).
// Bedrock alt text and semantic QA follow config.ts bedrockAiSteps.
import { fileURLToPath } from 'node:url';
import * as Cloudflare from '@alchemy.run/cloudflare';
import { Random } from 'alchemy/Random';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import {
  awsSliceNames,
  domainsFor,
  type EnvironmentConfig,
  namePrefix,
  r2BucketNames,
  ROOT_DOMAIN,
  marketingOrigins,
  pipelinePublicUrl,
  rolesAnywhereRuntime,
} from '../config.ts';
import { COMPATIBILITY_DATE } from './marketing.ts';

/** The hosts the free crawl Turnstile widget runs on: the marketing site's. */
export const turnstileDomains = (env: EnvironmentConfig): string[] => [
  ...new Set(marketingOrigins(env).map((origin) => new URL(origin).hostname)),
];

const repoPath = (relative: string) =>
  fileURLToPath(new URL(`../../../../${relative}`, import.meta.url));

/** What an offline plan uses when no database URL is in the environment. */
const OFFLINE_DATABASE_URL =
  'postgresql://app_rw:offline-plan@db.invalid:5432/mpa';

export interface DatabaseUrls {
  direct: string;
  pooled: string;
}

/** DATABASE_APP_URL and DATABASE_APP_POOLED_URL from the environment (see the header). */
export const databaseUrlsFromEnv = (
  environment: Record<string, string | undefined> = process.env
): DatabaseUrls => {
  const direct = environment.DATABASE_APP_URL?.trim();
  const pooled = environment.DATABASE_APP_POOLED_URL?.trim();
  if (direct && pooled) return { direct, pooled };
  if (environment.MPA_AWS_ENDPOINT) {
    return { direct: OFFLINE_DATABASE_URL, pooled: OFFLINE_DATABASE_URL };
  }
  throw new Error(
    'DATABASE_APP_URL and DATABASE_APP_POOLED_URL are not set: run `mpa-db app-env` first ' +
      '(services/db; the infrastructure workflow does) or export them'
  );
};

/** A Postgres URL as Hyperdrive's origin. */
export const hyperdriveOrigin = (url: string) => {
  const parsed = new URL(url);
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
    throw new Error('the database URL must be postgresql://');
  }
  return {
    scheme: 'postgres' as const,
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
};

/** Plain settings of the Worker (workers/pipeline/src/env.ts), per environment. */
export const pipelineVars = (env: EnvironmentConfig) => ({
  ENVIRONMENT: env.name,
  DEFAULT_TIER: 'team',
  ENGINE_NAME: 'fake',
  ENGINE_VERSION: '0.1.0',
  COMPARE_ENGINES: '',
  VALIDATOR_NAME: 'veraPDF',
  VALIDATOR_VERSION: '1.28.1',
  // Must equal HTML_BUILDER_VERSION in services/pipeline (mpa_pipeline/exports/html.py).
  HTML_BUILDER_VERSION: '1.1.0',
  // axe-core and vnu-jar pinned in services/pipeline/validator-html/package.json.
  HTML_VALIDATOR_NAME: 'axe-core+nu',
  HTML_VALIDATOR_VERSION: '4.14.1+26.11.28',
  EVIDENCE_ENABLED: '0',
  OCR_ENGINE: 'ocrmypdf-17',
  OCR_REVIEW_CONFIDENCE: '0.85',
  // Figure alt text and semantic QA after merge: Claude on Bedrock where the environment has
  // Bedrock access (config.ts bedrockAiSteps), else the free stub and deterministic rules.
  ALT_TEXT_MODE: env.bedrockAiSteps ? 'bedrock' : 'stub',
  QA_MODE: env.bedrockAiSteps ? 'bedrock' : 'rules',
  QA_CONFIDENCE_THRESHOLD: '0.6',
  BEDROCK_MODEL_ALT_TEXT: 'us.anthropic.claude-opus-5-5',
  BEDROCK_MODEL_SEMANTIC_QA: 'us.anthropic.claude-opus-5-5',
  BEDROCK_MODEL_CLASSIFY: 'us.anthropic.claude-haiku-5-5',
  PROMPT_VERSIONS: JSON.stringify({ alt_text: 'alt_text.v1', qa: 'qa.v1' }),
  PAGE_CONCURRENCY_BY_TIER: JSON.stringify(env.pageConcurrencyByTier),
  MAX_UPLOAD_BYTES: String(100 * 1024 * 1024),
});

/**
 * The pipeline Container's AWS credentials (IAM Roles Anywhere, ADR-0013): its workload
 * certificate and key as Secrets Store bindings (the renewal workflow,
 * .github/workflows/roles-anywhere-renew.yml, rewrites them monthly) and the ARNs that
 * aws_signing_helper needs. Empty where the environment's profile ids are not yet recorded in
 * config.ts, and the Container then runs without AWS credentials.
 */
export const pipelineAwsBindings = (
  env: EnvironmentConfig
): Record<
  string,
  string | ReturnType<typeof Cloudflare.SecretsStore.Secret.lookup>
> => {
  const runtime = rolesAnywhereRuntime(env, 'pipeline');
  if (!runtime) return {};
  return {
    AWS_RA_CERT: Cloudflare.SecretsStore.Secret.lookup({
      storeId: runtime.storeId,
      name: runtime.certSecret,
    }),
    AWS_RA_KEY: Cloudflare.SecretsStore.Secret.lookup({
      storeId: runtime.storeId,
      name: runtime.keySecret,
    }),
    AWS_REGION: runtime.region,
    AWS_RA_TRUST_ANCHOR_ARN: runtime.trustAnchorArn,
    AWS_RA_PROFILE_ARN: runtime.profileArn,
    AWS_RA_ROLE_ARN: runtime.roleArn,
  };
};

/**
 * Evidence packs in deployed stages (ADR-0004, Pipeline Spec 4): the pipeline Container signs
 * with the platform's KMS key and writes to its Object Lock bucket (platform/kms.ts,
 * evidence.ts) as the `pipeline` Roles Anywhere role. On where that role is set up, and only
 * in the nonprod account for now: prod's bucket is in compliance mode, which nobody can undo,
 * so it is turned on there with the production launch (ADR-COMPLETION-PLAN step 16).
 */
export const pipelineEvidenceVars = (
  env: EnvironmentConfig
): Record<string, string> => {
  if (env.account === 'prod' || !rolesAnywhereRuntime(env, 'pipeline'))
    return {};
  const names = awsSliceNames(env);
  return {
    EVIDENCE_ENABLED: '1',
    EVIDENCE_BUCKET: names.evidenceBucket,
    EVIDENCE_KMS_KEY_ID: names.evidenceSigningKeyAlias,
    EVIDENCE_OBJECT_LOCK_MODE: env.evidenceObjectLockMode,
    EVIDENCE_RETENTION_DAYS: String(env.evidenceRetentionDays),
    // Monthly audit log exports (workers/pipeline auditexport.ts); the platform stack
    // creates the bucket, so deploy it first.
    AUDIT_EXPORT_BUCKET: names.auditExportBucket,
    // Tier keys for SSE-C data keys (objectkeys.ts). R2_SSEC turned on after a deploy of
    // code that reads sealed objects (PR 267), so no running job meets one it cannot read.
    DATA_KEY_ALIAS_PREFIX: names.dataKeyAliasPrefix,
    R2_SSEC: '1',
  };
};

/**
 * Hourly cron for scheduled re-crawls (Inventory Spec 6): the Worker's `scheduled` handler
 * starts the crawls that are due. Minute 17 keeps it off the top of the hour.
 */
export const SCHEDULE_CRONS = ['17 * * * *'];

/** Subrequests one pipeline Worker invocation or Workflow instance may make (one per page step
 * call, R2 read or write, query and event); about 100,000 pages' worth. */
export const PIPELINE_SUBREQUESTS = 1_000_000;

/**
 * Workers Rate Limiting on the public Accessible Links, per client IP (wrangler.jsonc has the
 * same values for local runs). Namespace ids are per account; 1101 is this one's.
 */
export const LINK_RATE_LIMIT = {
  namespaceId: 1101,
  simple: { limit: 120, period: 60 as const },
};

// The pipeline Worker's public origin lives in config.ts (the marketing site's CSP needs it
// too); re-exported here, where its callers look for it.
export { pipelinePublicUrl } from '../config.ts';

/**
 * The pipeline Worker's custom domain: prod only (a nonprod Worker cannot use the prod zone).
 * Sign-in, checkout, WordPress connect and the jobs API all answer on it, so one host-only
 * session cookie serves them all.
 */
export const appDomain = (env: EnvironmentConfig) =>
  env.account === 'prod'
    ? { name: domainsFor(env).app, zoneName: ROOT_DOMAIN }
    : undefined;

export const PipelineWorker = (
  env: EnvironmentConfig,
  database: DatabaseUrls,
  auth?: { worker: Cloudflare.Worker; url: string },
  dashboard?: Cloudflare.Worker
) =>
  Effect.gen(function* () {
    const prefix = namePrefix(env);
    const buckets = r2BucketNames(env);

    const hyperdrive = yield* Cloudflare.Hyperdrive.Connection('Database', {
      name: `${prefix}-db`,
      // No query cache: Hyperdrive caches reads for 60 s by default, so a row read just before
      // it was written (a TOTP secret, a job's status, a session) would read as missing.
      caching: { disabled: true },
      origin: (() => {
        const origin = hyperdriveOrigin(database.direct);
        return { ...origin, password: Redacted.make(origin.password) };
      })(),
    });

    // Encrypts webhook signing secrets at rest. Minted once and kept in Alchemy's state, so
    // redeploys keep it; replacing it would make every stored secret unreadable.
    const webhookKek = yield* Random('WebhookKek', { bytes: 32 });

    // Bots must not start free crawls (Bob, 2026-12-11): the marketing form shows this widget
    // and the Worker checks each token with its secret before recording a request.
    const freeCrawlTurnstile = yield* Cloudflare.Turnstile.Widget(
      'FreeCrawlTurnstile',
      {
        name: `${prefix}-free-crawl`,
        domains: turnstileDomains(env),
        mode: 'managed',
      }
    );

    // Customer data stays in env.jurisdiction where one is set (config.ts).
    const where = env.jurisdiction
      ? { jurisdiction: env.jurisdiction }
      : ({} as const);
    // Not the Workflows yet: a Workflow in a jurisdiction is only found through a binding that
    // names it, and Alchemy beta.88 (and the Cloudflare SDK under it) can't put `jurisdiction`
    // on a Worker's workflow binding. Bound without it, create() answers workflow.not_found,
    // so every crawl and job failed to start on staging. The Workflows hold step results and
    // job parameters (file names, page counts); PDFs and outputs stay in R2 in the jurisdiction.
    // Add `...where` back once the binding carries the jurisdiction.
    const jobEvents = yield* Cloudflare.Queues.Queue('JobEvents', {
      name: `${prefix}-job-events`,
      ...where,
    });

    const worker = yield* Cloudflare.Worker('Pipeline', {
      name: `${prefix}-pipeline`,
      main: repoPath('workers/pipeline/src/index.ts'),
      compatibility: { date: COMPATIBILITY_DATE, flags: ['nodejs_compat'] },
      env: {
        INCOMING: Cloudflare.R2.Bucket.lookup({
          name: buckets.incoming,
          ...where,
        }),
        ORIGINALS: Cloudflare.R2.Bucket.lookup({
          name: buckets.originals,
          ...where,
        }),
        ARTIFACTS: Cloudflare.R2.Bucket.lookup({
          name: buckets.artifacts,
          ...where,
        }),
        PAGES: Cloudflare.R2.Bucket.lookup({ name: buckets.pages, ...where }),
        JOB_EVENTS: jobEvents,
        HYPERDRIVE: hyperdrive,
        LINK_LIMITER: Cloudflare.RateLimit('LINK_LIMITER', LINK_RATE_LIMIT),
        REMEDIATE: Cloudflare.Workflow('Remediate', {
          workflowName: `${prefix}-remediate`,
          className: 'RemediateWorkflow',
        }),
        CRAWL: Cloudflare.Workflow('Crawl', {
          workflowName: `${prefix}-crawl`,
          className: 'CrawlWorkflow',
        }),
        PIPELINE: Cloudflare.Container('PipelineContainer', {
          name: `${prefix}-pipeline`,
          className: 'PipelineContainer',
          context: repoPath('services/pipeline'),
          dockerfile: 'Dockerfile.pipeline',
          instanceType: env.containers.pipeline.instanceType,
          maxInstances: env.containers.pipeline.maxInstances,
          rollout: env.containerRollout,
          ...(env.jurisdiction
            ? { constraints: { jurisdiction: env.jurisdiction } }
            : {}),
        }),
        CRAWLER: Cloudflare.Container('CrawlerContainer', {
          name: `${prefix}-crawler`,
          className: 'CrawlerContainer',
          context: repoPath('services'),
          dockerfile: 'crawler/Dockerfile',
          instanceType: env.containers.crawler.instanceType,
          maxInstances: env.containers.crawler.maxInstances,
          rollout: env.containerRollout,
          ...(env.jurisdiction
            ? { constraints: { jurisdiction: env.jurisdiction } }
            : {}),
        }),
        // The crawler Container connects to Postgres itself (pooled endpoint, app_rw).
        CRAWLER_DATABASE_URL: Redacted.make(database.pooled),
        WEBHOOK_KEK: webhookKek.text,
        ...stripeSecretsFromEnv(),
        ...(auth ? { AUTH: auth.worker, AUTH_URL: auth.url } : {}),
        // The customer dashboard (platform/dashboard.ts) answers every other path.
        ...(dashboard ? { DASHBOARD: dashboard } : {}),
        PUBLIC_URL: pipelinePublicUrl(env),
        // Operator keys for /v1/prospects (workers/pipeline prospects.ts): hashes only.
        ...(env.operatorKeys?.length
          ? { OPERATOR_KEYS: env.operatorKeys.join(',') }
          : {}),
        // The marketing site may start a free crawl here (workers/pipeline freecrawl.ts).
        MARKETING_ORIGINS: marketingOrigins(env).join(','),
        TURNSTILE_SITE_KEY: freeCrawlTurnstile.sitekey,
        TURNSTILE_SECRET_KEY: freeCrawlTurnstile.secret,
        // Customer notices (workers/pipeline notify.ts): only where a sending domain exists.
        ...(env.customerEmail
          ? {
              EMAIL: yield* Cloudflare.Email.SendEmail('CustomerEmail'),
              EMAIL_FROM: env.customerEmail.from,
            }
          : {}),
        ...pipelineAwsBindings(env),
        ...pipelineVars(env),
        // After pipelineVars, whose EVIDENCE_ENABLED is '0'.
        ...pipelineEvidenceVars(env),
      },
      domain: appDomain(env),
      workersDev: env.account !== 'prod',
      crons: SCHEDULE_CRONS,
      // A Workflow instance shares the Worker's subrequest limit, 10,000 by default. Each page
      // makes several (pipeline Container, R2, Postgres, events), so a 1,500-page job ran out
      // at about page 1,000 on staging (2026-12-10) and its remaining pages failed with "Too
      // many API requests by single Worker invocation". Workflows may raise it to 10 million.
      limits: { subrequests: PIPELINE_SUBREQUESTS },
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true },
      },
    });

    yield* Cloudflare.Queues.Consumer('JobEventsConsumer', {
      queueId: jobEvents.queueId,
      scriptName: worker.workerName,
      settings: { batchSize: 50, maxWaitTimeMs: 1000 },
    });

    return { worker, hyperdrive, jobEvents };
  });

/**
 * Stripe for self-serve checkout (workers/pipeline billing.ts): STRIPE_SECRET_KEY is a GitHub
 * secret on <env>-infrastructure, STRIPE_WEBHOOK_SECRET comes from scripts/stripe-sync.mjs in
 * the same deploy. Both are bound as secrets; unset, the billing routes answer 503.
 */
export const stripeSecretsFromEnv = (
  environment: Record<string, string | undefined> = process.env
): Record<string, Redacted.Redacted<string>> => {
  const out: Record<string, Redacted.Redacted<string>> = {};
  const key = environment.STRIPE_SECRET_KEY?.trim();
  const webhook = environment.STRIPE_WEBHOOK_SECRET?.trim();
  if (key) out.STRIPE_SECRET_KEY = Redacted.make(key);
  if (key && webhook) out.STRIPE_WEBHOOK_SECRET = Redacted.make(webhook);
  return out;
};
