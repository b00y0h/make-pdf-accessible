// The evidence and audit export buckets (ADR-0004, Pipeline Spec 4, Enterprise Spec 4).
//
// Evidence packs stay in S3 while the rest of the pipeline runs on Cloudflare (ADR-0013), because
// R2 bucket locks can be lifted by an account administrator and S3 Object Lock in compliance mode
// cannot. Keys follow `{tenant_id}/evidence/{sha256}/{recipe}/{job_id}/` (ADR-0008). The pipeline
// role writes packs with an explicit lock mode and retain-until date per object; the bucket's
// default retention covers anything written without one. Customers download through the API's
// 15-minute presigned URLs; the bucket is never public.
import * as AWS from '@alchemy.run/aws';
import type { PolicyStatement } from '@alchemy.run/aws/IAM';
import * as Effect from 'effect/Effect';
import { awsSliceNames, type EnvironmentConfig } from '../config.ts';

/** Default retention for the bucket (the per-object date can only be later). */
export const evidenceLockConfiguration = (env: EnvironmentConfig) => ({
  mode: env.evidenceObjectLockMode,
  days: `${env.evidenceRetentionDays} days` as const,
});

/** Refuse plain HTTP; nothing else is granted by the bucket policy (roles grant access). */
export const evidenceBucketPolicy = (bucketName: string): PolicyStatement[] => [
  {
    Sid: 'DenyInsecureTransport',
    Effect: 'Deny',
    Principal: '*',
    Action: ['s3:*'],
    Resource: [`arn:aws:s3:::${bucketName}`, `arn:aws:s3:::${bucketName}/*`],
    Condition: { Bool: { 'aws:SecureTransport': 'false' } },
  },
];

const LockedBucket = (
  id: string,
  bucketName: string,
  env: EnvironmentConfig,
  tags: Record<string, string>
) =>
  Effect.gen(function* () {
    return yield* AWS.S3.Bucket(id, {
      bucketName,
      // Object Lock can only be turned on when the bucket is created; it implies versioning.
      objectLockEnabled: true,
      versioning: 'Enabled',
      objectLockConfiguration: evidenceLockConfiguration(env),
      encryption: { sseAlgorithm: 'aws:kms', bucketKeyEnabled: true },
      publicAccessBlock: {
        blockPublicAcls: true,
        ignorePublicAcls: true,
        blockPublicPolicy: true,
        restrictPublicBuckets: true,
      },
      objectOwnership: 'BucketOwnerEnforced',
      policy: evidenceBucketPolicy(bucketName),
      forceDestroy: false,
      tags,
    });
  });

export const EvidenceBucket = (
  env: EnvironmentConfig,
  tags: Record<string, string>
) =>
  LockedBucket('EvidenceBucket', awsSliceNames(env).evidenceBucket, env, tags);

/**
 * The monthly audit log exports (Enterprise Spec 4): `{tenant_id}/audit/{YYYY-MM}/` holds
 * gzipped JSON-lines parts and a manifest signed with the evidence key, written by the
 * pipeline Container (mpa_pipeline.evidence.audit_export). Same lock settings as evidence.
 */
export const AuditExportBucket = (
  env: EnvironmentConfig,
  tags: Record<string, string>
) =>
  LockedBucket(
    'AuditExportBucket',
    awsSliceNames(env).auditExportBucket,
    env,
    tags
  );
