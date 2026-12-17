// The evidence signing key (ADR-0004, Pipeline Spec 4).
//
// An asymmetric RSA-3072 SIGN_VERIFY key. The pipeline's evidence step signs sha256(manifest.json)
// with it (RSASSA_PKCS1_V1_5_SHA_256, MessageType DIGEST) through its Roles Anywhere role; the API
// serves the public key so customers can verify packs offline. The private key never leaves KMS.
// Asymmetric keys cannot rotate automatically: a new key gets a new alias target, and old packs
// keep naming the key ARN that signed them.
import * as AWS from '@alchemy.run/aws';
import * as Effect from 'effect/Effect';
import {
  awsSliceNames,
  type EnvironmentConfig,
  namePrefix,
} from '../config.ts';

export const EVIDENCE_KEY_SPEC = 'RSA_3072' as const;
export const EVIDENCE_SIGNING_ALGORITHM = 'RSASSA_PKCS1_V1_5_SHA_256' as const;

export const EvidenceSigningKey = (
  env: EnvironmentConfig,
  tags: Record<string, string>
) =>
  Effect.gen(function* () {
    const names = awsSliceNames(env);
    const key = yield* AWS.KMS.Key('EvidenceSigningKey', {
      description: `${namePrefix(env)} evidence pack signing key (ADR-0004)`,
      keySpec: EVIDENCE_KEY_SPEC,
      keyUsage: 'SIGN_VERIFY',
      // Losing this key would leave published packs unverifiable; wait the longest window.
      deletionWindow: '30 days',
      tags,
    });
    const alias = yield* AWS.KMS.Alias('EvidenceSigningKeyAlias', {
      aliasName: names.evidenceSigningKeyAlias,
      targetKeyId: key.keyId,
    });
    return { key, alias };
  });

/** The tier keys (ADR-0008 layer 3): free, Starter and Team share `team`; Campus and System `campus`. */
export const DATA_KEY_TIERS = ['team', 'campus'] as const;
export type DataKeyTier = (typeof DATA_KEY_TIERS)[number];

/**
 * Symmetric keys that wrap the per-prefix data keys for SSE-C on R2 (ADR-0008, ADR-0013). The
 * pipeline Container asks for a data key with the tenant id in the encryption context, and the
 * role policy refuses any call without one, so a wrapped key only opens for its own tenant.
 * Rotated yearly by KMS; old key material stays available to decrypt.
 */
export const TenantDataKeys = (
  env: EnvironmentConfig,
  tags: Record<string, string>
) =>
  Effect.gen(function* () {
    const names = awsSliceNames(env);
    const keys: Partial<
      Record<DataKeyTier, { keyArn: unknown; aliasName: unknown }>
    > = {};
    for (const tier of DATA_KEY_TIERS) {
      const id = `DataKey${tier[0]!.toUpperCase()}${tier.slice(1)}`;
      const key = yield* AWS.KMS.Key(id, {
        description: `${namePrefix(env)} ${tier} tier data keys for R2 (ADR-0008)`,
        enableKeyRotation: true,
        // Losing this key loses every object written under it; wait the longest window.
        deletionWindow: '30 days',
        tags,
      });
      const alias = yield* AWS.KMS.Alias(`${id}Alias`, {
        aliasName: `${names.dataKeyAliasPrefix}${tier}` as `alias/${string}`,
        targetKeyId: key.keyId,
      });
      keys[tier] = { keyArn: key.keyArn, aliasName: alias.aliasName };
    }
    return keys;
  });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The alias of a System tenant's own key: the tier prefix, so the pipeline's role covers it. */
export const systemTenantKeyAlias = (
  env: EnvironmentConfig,
  tenantId: string
): `alias/${string}` =>
  `${awsSliceNames(env).dataKeyAliasPrefix}tenant-${tenantId}` as `alias/${string}`;

/**
 * The key policy of a System tenant's key. The account keeps administering it (without that
 * statement a key can be locked out for good), but no principal can use it for data unless the
 * call carries this tenant's id as `tenant_id` in the encryption context. IAM already demands
 * some tenant id; the key itself demands this one.
 */
export const systemTenantKeyPolicy = (accountId: string, tenantId: string) => ({
  Version: '2012-10-17' as const,
  Statement: [
    {
      Sid: 'AccountAdministers',
      Effect: 'Allow' as const,
      Principal: { AWS: `arn:aws:iam::${accountId}:root` },
      Action: ['kms:*'],
      Resource: '*',
    },
    {
      Sid: 'OnlyThisTenant',
      Effect: 'Deny' as const,
      Principal: '*',
      Action: [
        'kms:Encrypt',
        'kms:Decrypt',
        'kms:ReEncrypt*',
        'kms:GenerateDataKey*',
      ],
      Resource: '*',
      Condition: {
        StringNotEquals: { 'kms:EncryptionContext:tenant_id': tenantId },
      },
    },
  ],
});

/** One key per System tenant listed in the environment's `systemTenantKeys`. */
export const SystemTenantKeys = (
  env: EnvironmentConfig,
  accountId: string,
  tags: Record<string, string>
) =>
  Effect.gen(function* () {
    const keys: Record<string, { keyArn: unknown; aliasName: unknown }> = {};
    for (const tenantId of env.systemTenantKeys ?? []) {
      if (!UUID.test(tenantId))
        throw new Error(`systemTenantKeys: not a tenant id: ${tenantId}`);
      const id = `DataKeyTenant${tenantId.replace(/-/g, '')}`;
      const key = yield* AWS.KMS.Key(id, {
        description: `${namePrefix(env)} data keys for System tenant ${tenantId} (ADR-0008)`,
        enableKeyRotation: true,
        deletionWindow: '30 days',
        policy: systemTenantKeyPolicy(accountId, tenantId),
        tags: { ...tags, TenantId: tenantId },
      });
      const alias = yield* AWS.KMS.Alias(`${id}Alias`, {
        aliasName: systemTenantKeyAlias(env, tenantId),
        targetKeyId: key.keyId,
      });
      keys[tenantId] = { keyArn: key.keyArn, aliasName: alias.aliasName };
    }
    return keys;
  });
