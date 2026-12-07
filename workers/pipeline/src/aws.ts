// AWS credentials for the pipeline Container through IAM Roles Anywhere (ADR-0013): no IAM user
// and no long-lived key. The Worker reads the Container's workload certificate and key from the
// Secrets Store (the monthly renewal workflow rewrites them) and hands them to the Container as
// environment variables; aws_signing_helper in the image exchanges them for one-hour credentials
// (services/pipeline mpa_pipeline/aws.py).
//
// GET /v1/diag/aws asks the Container who it is to AWS (sts:GetCallerIdentity). It proves the
// chain end to end and exists outside prod only.
import { HttpError, json } from './api.ts';
import { authenticate, requirePermission } from './auth.ts';
import type { Env } from './env.ts';
import { callPipeline } from './pipeline.ts';

/** The Container's Roles Anywhere settings, or an empty object where none are bound. */
export async function rolesAnywhereEnv(
  env: Env
): Promise<Record<string, string>> {
  if (
    !env.AWS_RA_CERT ||
    !env.AWS_RA_KEY ||
    !env.AWS_RA_TRUST_ANCHOR_ARN ||
    !env.AWS_RA_PROFILE_ARN ||
    !env.AWS_RA_ROLE_ARN
  ) {
    return {};
  }
  const [certificate, privateKey] = await Promise.all([
    env.AWS_RA_CERT.get(),
    env.AWS_RA_KEY.get(),
  ]);
  return {
    AWS_ROLES_ANYWHERE_CERTIFICATE_PEM: certificate,
    AWS_ROLES_ANYWHERE_PRIVATE_KEY_PEM: privateKey,
    AWS_ROLES_ANYWHERE_TRUST_ANCHOR_ARN: env.AWS_RA_TRUST_ANCHOR_ARN,
    AWS_ROLES_ANYWHERE_PROFILE_ARN: env.AWS_RA_PROFILE_ARN,
    AWS_ROLES_ANYWHERE_ROLE_ARN: env.AWS_RA_ROLE_ARN,
    AWS_REGION: env.AWS_REGION ?? 'us-east-1',
  };
}

export const isAwsDiagPath = (pathname: string): boolean =>
  pathname === '/v1/diag/aws';

export async function handleAwsDiag(
  request: Request,
  env: Env
): Promise<Response> {
  if (env.ENVIRONMENT === 'prod') {
    throw new HttpError(404, 'NOT_FOUND', 'no such route');
  }
  if (request.method !== 'GET') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET');
  }
  requirePermission(await authenticate(request, env), 'jobs:read');
  // Environments without a Roles Anywhere profile yet (config.ts) have nothing to prove.
  if (!env.AWS_RA_ROLE_ARN) return json({ configured: false });
  const response = await callPipeline(env, '/aws/identity', { method: 'GET' });
  const body = (await response.json()) as Record<string, unknown>;
  return json(
    { configured: true, expected_role_arn: env.AWS_RA_ROLE_ARN, ...body },
    response.ok ? 200 : 502
  );
}
