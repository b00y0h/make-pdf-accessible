// IAM Roles Anywhere roles and profiles for one environment (ADR-0013, Deployment Spec 11).
//
// Cloudflare Workers and Containers have no AWS identity of their own. Each workload holds an
// X.509 certificate issued by our offline CA (the account stack's trust anchor) and exchanges it
// for short-lived credentials for its role. There are no IAM users and no access keys.
//
// Each role trusts only certificates our CA issued with the workload's own subject CN
// (`pdf-accessibility-<env>-<workload>`), so dev and staging, which share the dev account and its
// trust anchor, cannot use each other's roles. Permissions name the AWS slice's resources by the
// fixed names in config.ts (awsSliceNames); the keys and buckets themselves are created by the
// specs that need them.
import * as AWS from '@alchemy.run/aws';
import * as Effect from 'effect/Effect';
import {
  accountOf,
  awsSliceNames,
  type EnvironmentConfig,
  namePrefix,
  rolesAnywhereCaCommonName,
  rolesAnywhereIssuingCaCommonName,
} from '../config.ts';

export const WORKLOADS = ['pipeline', 'api', 'edge'] as const;
export type Workload = (typeof WORKLOADS)[number];

/** The certificate subject CN a workload presents. */
export const workloadCommonName = (
  env: EnvironmentConfig,
  workload: Workload
) => `${namePrefix(env)}-${workload}`;

/**
 * Trust policy: Roles Anywhere, our CAs (the offline one and the issuing one the renewal workflow
 * uses), this workload's certificate only.
 */
export const rolesAnywhereTrustPolicy = (
  env: EnvironmentConfig,
  workload: Workload
) => {
  const account = accountOf(env);
  return {
    Version: '2012-10-17' as const,
    Statement: [
      {
        Effect: 'Allow' as const,
        Principal: { Service: 'rolesanywhere.amazonaws.com' },
        Action: ['sts:AssumeRole', 'sts:TagSession', 'sts:SetSourceIdentity'],
        Condition: {
          ArnLike: {
            'aws:SourceArn': `arn:aws:rolesanywhere:${account.region}:${account.accountId}:trust-anchor/*`,
          },
          StringEquals: {
            'aws:PrincipalTag/x509Issuer/CN': [
              rolesAnywhereCaCommonName(account),
              rolesAnywhereIssuingCaCommonName(account),
            ],
            'aws:PrincipalTag/x509Subject/CN': workloadCommonName(
              env,
              workload
            ),
          },
        },
      },
    ],
  };
};

type Statement = {
  Sid: string;
  Effect: 'Allow';
  Action: string[];
  Resource: string | string[];
  Condition?: Record<string, Record<string, string | string[]>>;
};

/** What each workload may do in the AWS slice, and nothing else. */
export const workloadPolicy = (env: EnvironmentConfig, workload: Workload) => {
  const account = accountOf(env);
  const names = awsSliceNames(env);
  const keyArns = `arn:aws:kms:${account.region}:${account.accountId}:key/*`;
  const bucket = (name: string) => `arn:aws:s3:::${name}/*`;

  // Per-object data keys for SSE-C, under the tenant's tier key or System key (ADR-0008). Every
  // call must name the tenant in the encryption context.
  const dataKeys = (actions: string[]): Statement => ({
    Sid: 'TenantDataKeys',
    Effect: 'Allow',
    Action: actions,
    Resource: keyArns,
    Condition: {
      'ForAnyValue:StringLike': {
        'kms:ResourceAliases': `${names.dataKeyAliasPrefix}*`,
      },
      Null: { 'kms:EncryptionContext:tenant_id': 'false' },
    },
  });
  const evidenceKey = (actions: string[]): Statement => ({
    Sid: 'EvidenceSigningKey',
    Effect: 'Allow',
    Action: actions,
    Resource: keyArns,
    Condition: {
      'ForAnyValue:StringEquals': {
        'kms:ResourceAliases': names.evidenceSigningKeyAlias,
      },
    },
  });
  const sendEmail: Statement = {
    Sid: 'SendEmail',
    Effect: 'Allow',
    Action: ['ses:SendEmail', 'ses:SendRawEmail'],
    Resource: `arn:aws:ses:${account.region}:${account.accountId}:identity/${names.sesIdentity}`,
  };

  const statements: Record<Workload, Statement[]> = {
    // Remediation steps in Containers: describe with Claude, write and sign evidence, write the
    // monthly audit exports.
    pipeline: [
      dataKeys(['kms:GenerateDataKey', 'kms:Decrypt']),
      evidenceKey(['kms:Sign', 'kms:GetPublicKey']),
      {
        // PutObjectRetention is required to set a retain-until date on PutObject (Spec 4).
        Sid: 'WriteEvidence',
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:PutObjectRetention', 's3:GetObject'],
        Resource: [
          bucket(names.evidenceBucket),
          bucket(names.auditExportBucket),
        ],
      },
      {
        // Without ListBucket a missing key reads as AccessDenied, not NoSuchKey; the evidence
        // step checks for an existing pack before writing one, so a retried step is a no-op.
        Sid: 'ListEvidence',
        Effect: 'Allow',
        Action: ['s3:ListBucket'],
        Resource: [
          `arn:aws:s3:::${names.evidenceBucket}`,
          `arn:aws:s3:::${names.auditExportBucket}`,
        ],
      },
      {
        // US cross-region inference profiles route to models in several US regions (ADR-0011).
        Sid: 'InvokeClaude',
        Effect: 'Allow',
        Action: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
        ],
        Resource: [
          'arn:aws:bedrock:us-*::foundation-model/anthropic.*',
          `arn:aws:bedrock:${account.region}:${account.accountId}:inference-profile/us.anthropic.*`,
        ],
      },
      {
        Sid: 'ApplyGuardrail',
        Effect: 'Allow',
        Action: ['bedrock:ApplyGuardrail'],
        Resource: `arn:aws:bedrock:${account.region}:${account.accountId}:guardrail/*`,
      },
    ],
    // The API: ingest rewrites uploads into `originals` with SSE-C, downloads decrypt, evidence
    // and audit exports are served with short-lived presigned URLs, reports are e-mailed.
    api: [
      dataKeys(['kms:GenerateDataKey', 'kms:Decrypt']),
      evidenceKey(['kms:GetPublicKey', 'kms:Verify']),
      {
        Sid: 'ReadEvidence',
        Effect: 'Allow',
        Action: ['s3:GetObject'],
        Resource: [
          bucket(names.evidenceBucket),
          bucket(names.auditExportBucket),
        ],
      },
      sendEmail,
    ],
    // The edge Worker and the job-events consumer: stream SSE-C downloads, send notifications.
    edge: [dataKeys(['kms:Decrypt']), sendEmail],
  };
  return { Version: '2012-10-17' as const, Statement: statements[workload] };
};

export const RolesAnywhereWorkloads = (
  env: EnvironmentConfig,
  tags: Record<string, string>
) =>
  Effect.gen(function* () {
    const prefix = namePrefix(env);
    const result: Partial<
      Record<
        Workload,
        { role: AWS.IAM.Role; profile: AWS.RolesAnywhere.Profile }
      >
    > = {};
    for (const workload of WORKLOADS) {
      const id = workload[0]!.toUpperCase() + workload.slice(1);
      const role = yield* AWS.IAM.Role(`${id}WorkloadRole`, {
        roleName: `${prefix}-${workload}-workload`,
        description: `Cloudflare ${workload} workload in ${env.name}, through IAM Roles Anywhere`,
        assumeRolePolicyDocument: rolesAnywhereTrustPolicy(env, workload),
        maxSessionDuration: '1 hour',
        inlinePolicies: {
          [`${workload}-aws-slice`]: workloadPolicy(env, workload),
        },
        tags: { ...tags, Name: `${prefix}-${workload}-workload` },
      });
      const profile = yield* AWS.RolesAnywhere.Profile(`${id}WorkloadProfile`, {
        profileName: `${prefix}-${workload}`,
        roleArns: [role.roleArn],
        duration: '1 hour',
        enabled: true,
        tags: { ...tags, Name: `${prefix}-${workload}` },
      });
      result[workload] = { role, profile };
    }
    return result as Record<
      Workload,
      { role: AWS.IAM.Role; profile: AWS.RolesAnywhere.Profile }
    >;
  });
