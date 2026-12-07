import { describe, expect, it, vi } from 'vitest';
import { handleAwsDiag, isAwsDiagPath, rolesAnywhereEnv } from '../src/aws.ts';
import type { Env } from '../src/env.ts';

vi.mock('../src/auth.ts', () => ({
  authenticate: async () => ({ tenantId: 't', permissions: ['jobs:read'] }),
  requirePermission: () => undefined,
}));

const secret = (value: string) => ({ get: async () => value });

const bound = {
  ENVIRONMENT: 'dev',
  AWS_RA_CERT: secret('-----BEGIN CERTIFICATE-----'),
  AWS_RA_KEY: secret('-----BEGIN PRIVATE KEY-----'),
  AWS_REGION: 'us-east-1',
  AWS_RA_TRUST_ANCHOR_ARN: 'arn:aws:rolesanywhere:us-east-1:1:trust-anchor/t',
  AWS_RA_PROFILE_ARN: 'arn:aws:rolesanywhere:us-east-1:1:profile/p',
  AWS_RA_ROLE_ARN:
    'arn:aws:iam::1:role/pdf-accessibility-dev-pipeline-workload',
} as unknown as Env;

describe('Roles Anywhere settings for the pipeline Container', () => {
  it('passes the certificate, key and ARNs from the bindings', async () => {
    expect(await rolesAnywhereEnv(bound)).toEqual({
      AWS_ROLES_ANYWHERE_CERTIFICATE_PEM: '-----BEGIN CERTIFICATE-----',
      AWS_ROLES_ANYWHERE_PRIVATE_KEY_PEM: '-----BEGIN PRIVATE KEY-----',
      AWS_ROLES_ANYWHERE_TRUST_ANCHOR_ARN: bound.AWS_RA_TRUST_ANCHOR_ARN,
      AWS_ROLES_ANYWHERE_PROFILE_ARN: bound.AWS_RA_PROFILE_ARN,
      AWS_ROLES_ANYWHERE_ROLE_ARN: bound.AWS_RA_ROLE_ARN,
      AWS_REGION: 'us-east-1',
    });
  });

  it('passes nothing when a binding is missing (local runs)', async () => {
    expect(
      await rolesAnywhereEnv({ ...bound, AWS_RA_KEY: undefined } as Env)
    ).toEqual({});
    expect(await rolesAnywhereEnv({ ENVIRONMENT: 'local' } as Env)).toEqual({});
  });
});

describe('GET /v1/diag/aws', () => {
  it('matches only its own path', () => {
    expect(isAwsDiagPath('/v1/diag/aws')).toBe(true);
    expect(isAwsDiagPath('/v1/diag/aws/x')).toBe(false);
  });

  it('does not exist in prod', async () => {
    await expect(
      handleAwsDiag(new Request('https://x/v1/diag/aws'), {
        ENVIRONMENT: 'prod',
      } as Env)
    ).rejects.toMatchObject({ status: 404 });
  });

  it('reports an environment without a Roles Anywhere profile as not configured', async () => {
    const response = await handleAwsDiag(new Request('https://x/v1/diag/aws'), {
      ENVIRONMENT: 'staging',
    } as Env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ configured: false });
  });
});
