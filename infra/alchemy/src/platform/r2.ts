// R2 buckets for one environment (ADR-0013, Deployment Spec 11). Keys stay
// `{tenant_id}/{kind}/...` and are built by the one shared key-builder (ADR-0008).
//
//   incoming   browser uploads (presigned PUT), deleted after 7 days; R2's own encryption
//   originals  the ingested file, rewritten with SSE-C under a KMS-wrapped data key
//   artifacts  remediated outputs and reports, SSE-C
//   pages      per-page working files of a running job, deleted after 7 days, SSE-C
//
// Evidence and audit exports are not here: they stay in S3 with Object Lock (ADR-0004).
import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Effect from 'effect/Effect';
import {
  domainsFor,
  type EnvironmentConfig,
  r2BucketNames,
} from '../config.ts';

const DAY = 24 * 60 * 60;

/** Lifecycle for buckets that only hold short-lived working files. */
export const expireAfterDays = (
  days: number
): Cloudflare.R2.BucketLifecycleRule[] => [
  {
    id: `delete-after-${days}-days`,
    enabled: true,
    prefix: '',
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: days * DAY } },
    abortMultipartUploadsTransition: {
      condition: { type: 'Age', maxAge: DAY },
    },
  },
];

/** Every bucket drops multipart uploads abandoned for a day. */
export const abortStaleUploads: Cloudflare.R2.BucketLifecycleRule[] = [
  {
    id: 'abort-stale-multipart-uploads',
    enabled: true,
    prefix: '',
    abortMultipartUploadsTransition: {
      condition: { type: 'Age', maxAge: DAY },
    },
  },
];

/** Browsers upload straight to `incoming` with a presigned PUT from the dashboard. */
export const incomingCors = (
  env: EnvironmentConfig
): Cloudflare.R2.BucketCorsRule[] => [
  {
    id: 'dashboard-uploads',
    allowedMethods: ['PUT', 'HEAD'],
    allowedOrigins: [`https://${domainsFor(env).dashboard}`],
    allowedHeaders: ['content-type', 'content-md5', 'x-amz-checksum-sha256'],
    exposeHeaders: ['etag'],
    maxAgeSeconds: 3600,
  },
];

export const R2Buckets = (env: EnvironmentConfig) =>
  Effect.gen(function* () {
    const names = r2BucketNames(env);
    // Data residency (ADR-0013): the location hint keeps storage in eastern North America, and
    // in staging and prod the US jurisdiction guarantees it (config.ts `jurisdiction`; changing
    // it replaces the buckets, which nonprod may empty).
    const common = {
      storageClass: 'Standard',
      locationHint: 'enam',
      ...(env.jurisdiction ? { jurisdiction: env.jurisdiction } : {}),
    } as const;

    const incoming = yield* Cloudflare.R2.Bucket('Incoming', {
      ...common,
      name: names.incoming,
      lifecycleRules: expireAfterDays(7),
      cors: incomingCors(env),
      // Uploads that were never ingested are disposable.
      forceDestroy: env.name !== 'prod',
    });
    const originals = yield* Cloudflare.R2.Bucket('Originals', {
      ...common,
      name: names.originals,
      lifecycleRules: abortStaleUploads,
      forceDestroy: env.name !== 'prod',
    });
    const artifacts = yield* Cloudflare.R2.Bucket('Artifacts', {
      ...common,
      name: names.artifacts,
      lifecycleRules: abortStaleUploads,
      forceDestroy: env.name !== 'prod',
    });
    const pages = yield* Cloudflare.R2.Bucket('Pages', {
      ...common,
      name: names.pages,
      lifecycleRules: expireAfterDays(7),
      forceDestroy: env.name !== 'prod',
    });
    return { incoming, originals, artifacts, pages };
  });
