// The API's edge Worker and the `api` Container (ADR-0013, Deployment Spec 11), with the public R2
// bucket the marketing site's free PDF check and forms use.
//
//   edge Worker  workers/edge: forwards /v1/public/* and /health to the Container, sets the client
//                IP from CF-Connecting-IP; api.makepdfaccessible.com in prod, workers.dev elsewhere
//   Container    services/api/Dockerfile.container (FastAPI, app.public_app), one instance that
//                sleeps when idle
//   R2 bucket    <prefix>-public: checks/ (uploads and results, deleted after a day) and intake/
//                (site report requests and leads, kept); the browser PUTs to it with a presigned
//                URL, so its CORS rule allows the marketing origins
//
// The Container reaches the bucket through R2's S3 API with credentials Alchemy derives from a
// bucket-scoped account API token (Cloudflare.R2.S3Credentials); the Worker hands them to the
// Container as environment variables (workers/edge/src/edge.ts).
import { fileURLToPath } from 'node:url';
import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import {
  domainsFor,
  type EnvironmentConfig,
  marketingOrigins,
  namePrefix,
  publicBucketName,
  ROOT_DOMAIN,
} from '../config.ts';
import { COMPATIBILITY_DATE } from './marketing.ts';
import { abortStaleUploads } from './r2.ts';

const DAY = 24 * 60 * 60;

const repoPath = (relative: string) =>
  fileURLToPath(new URL(`../../../../${relative}`, import.meta.url));

/** Which public routes are on, per environment. All three are on everywhere for now. */
// The environment is the switch point once routes differ per environment.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const publicRoutes = (_env: EnvironmentConfig) => ({
  PUBLIC_SITE_REPORT_ENABLED: 'true',
  PUBLIC_LEADS_ENABLED: 'true',
  PUBLIC_PDF_CHECK_ENABLED: 'true',
});

/** checks/ holds disposable uploads and results; intake/ is kept. */
export const publicBucketLifecycle: Cloudflare.R2.BucketLifecycleRule[] = [
  {
    id: 'delete-checks-after-1-day',
    enabled: true,
    prefix: 'checks/',
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: DAY } },
  },
  ...abortStaleUploads,
];

/** The marketing site's browsers PUT the file to check with a presigned URL. */
export const publicBucketCors = (
  env: EnvironmentConfig
): Cloudflare.R2.BucketCorsRule[] => [
  {
    id: 'marketing-pdf-check-uploads',
    allowedMethods: ['PUT'],
    allowedOrigins: marketingOrigins(env),
    allowedHeaders: ['content-type'],
    exposeHeaders: ['etag'],
    maxAgeSeconds: 3600,
  },
];

/** The edge Worker's custom domain: prod only, for the same reason as the marketing site. */
export const apiDomain = (env: EnvironmentConfig) =>
  env.account === 'prod'
    ? { name: domainsFor(env).api, zoneName: ROOT_DOMAIN }
    : undefined;

export const PublicApi = (env: EnvironmentConfig) =>
  Effect.gen(function* () {
    const prefix = namePrefix(env);
    const sizing = env.containers.api;

    const bucket = yield* Cloudflare.R2.Bucket('PublicBucket', {
      name: publicBucketName(env),
      storageClass: 'Standard',
      locationHint: 'enam',
      lifecycleRules: publicBucketLifecycle,
      cors: publicBucketCors(env),
      // Holds leads (personal data) in prod; elsewhere it is test data.
      forceDestroy: env.name !== 'prod',
    });

    // Lead alerts (workers/edge/src/alerts.ts): a send_email binding, only where configured.
    const alerts: Record<
      string,
      Cloudflare.Email.SendEmail | string | Redacted.Redacted<string>
    > = {};
    if (env.leadAlerts) {
      alerts.LEAD_ALERTS = yield* Cloudflare.Email.SendEmail('LeadAlerts');
      alerts.LEAD_ALERT_FROM = env.leadAlerts.from;
      alerts.LEAD_ALERT_TO = env.leadAlerts.to.join(',');
    }
    // Leads to Attio (workers/edge/src/crm.ts): the workspace token comes from the deploy's
    // environment (GitHub secret ATTIO_API_KEY on <env>-infrastructure) and is bound as a secret.
    // Without it the CRM step is off.
    const attioKey = process.env.ATTIO_API_KEY?.trim();
    if (attioKey) alerts.ATTIO_API_KEY = Redacted.make(attioKey);

    const worker = yield* Cloudflare.Worker('ApiEdge', {
      name: `${prefix}-api`,
      main: repoPath('workers/edge/src/index.ts'),
      compatibility: { date: COMPATIBILITY_DATE, flags: ['nodejs_compat'] },
      env: {
        API: Cloudflare.Container('Api', {
          name: `${prefix}-api`,
          className: 'ApiContainer',
          context: repoPath('services'),
          dockerfile: 'api/Dockerfile.container',
          instanceType: sizing.instanceType,
          maxInstances: sizing.maxInstances,
          rollout: env.containerRollout,
        }),
        PUBLIC_S3: Cloudflare.R2.S3Credentials(bucket, {
          access: 'read-write',
        }),
        ENVIRONMENT: env.name,
        MARKETING_ORIGINS: marketingOrigins(env).join(','),
        ...publicRoutes(env),
        ...alerts,
      },
      domain: apiDomain(env),
      workersDev: env.account !== 'prod',
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true },
      },
    });

    return { bucket, worker };
  });
