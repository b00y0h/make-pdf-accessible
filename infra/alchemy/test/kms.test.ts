import { describe, expect, it } from 'vitest';
import { awsSliceNames, ENVIRONMENTS } from '../src/config.ts';
import {
  systemTenantKeyAlias,
  systemTenantKeyPolicy,
} from '../src/platform/kms.ts';
import { workloadPolicy } from '../src/platform/roles-anywhere.ts';

const TENANT = '0b6f3c1e-8f7a-4c2d-9e51-3a9d2b7c4f10';

describe('System tenant keys (ADR-0008 layer 3)', () => {
  it('sit under the data key alias prefix, so the pipeline role covers them', () => {
    const env = ENVIRONMENTS.prod;
    const alias = systemTenantKeyAlias(env, TENANT);
    expect(alias).toBe(
      `${awsSliceNames(env).dataKeyAliasPrefix}tenant-${TENANT}`
    );
    const policy = JSON.stringify(workloadPolicy(env, 'pipeline'));
    expect(policy).toContain(`${awsSliceNames(env).dataKeyAliasPrefix}*`);
  });

  it('refuse data use without this tenant in the encryption context', () => {
    const policy = systemTenantKeyPolicy('123456789012', TENANT);
    const [admin, deny] = policy.Statement;
    expect(admin).toMatchObject({
      Effect: 'Allow',
      Principal: { AWS: 'arn:aws:iam::123456789012:root' },
    });
    expect(deny).toMatchObject({
      Effect: 'Deny',
      Principal: '*',
      Condition: {
        StringNotEquals: { 'kms:EncryptionContext:tenant_id': TENANT },
      },
    });
    expect(deny!.Action).toContain('kms:GenerateDataKey*');
    expect(deny!.Action).toContain('kms:Decrypt');
  });

  it('are configured nowhere yet', () => {
    for (const env of Object.values(ENVIRONMENTS))
      expect(env.systemTenantKeys ?? []).toEqual([]);
  });
});
