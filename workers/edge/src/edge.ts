// Pure parts of the edge Worker, kept free of Workers-only imports so they run under vitest.
//
// The edge Worker (ADR-0013) is the API's public front door: `api.makepdfaccessible.com` in prod,
// workers.dev outside it. Today it forwards only what the marketing site calls (`/v1/public/*`)
// and `/health` to the `api` Container; every other path is a 404 here, so nothing reaches the
// Container that it is not ready to serve.

import type { LeadAlertEnv } from './alerts.ts';
import type { CrmEnv } from './crm.ts';

/** The bindings and variables infra/alchemy/stacks/api.ts gives the Worker. */
export interface Env extends LeadAlertEnv, CrmEnv {
  /** The `api` Container's Durable Object namespace. */
  API: DurableObjectNamespace;
  /** S3 credentials for the public bucket, as JSON (a secret; Cloudflare.R2.S3Credentials). */
  PUBLIC_S3: string;
  ENVIRONMENT: string;
  /** Comma-separated origins allowed to call the public routes (the marketing site). */
  MARKETING_ORIGINS: string;
  PUBLIC_SITE_REPORT_ENABLED: string;
  PUBLIC_LEADS_ENABLED: string;
  PUBLIC_PDF_CHECK_ENABLED: string;
}

/** What `Cloudflare.R2.S3Credentials` delivers (path-style endpoint, without the bucket). */
export interface S3CredentialsValue {
  endpoint: string;
  bucketName: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** Key prefixes in the public bucket. The bucket's lifecycle rule deletes `checks/` daily. */
export const CHECKS_PREFIX = 'checks/';
export const INTAKE_PREFIX = 'intake/';

/** Paths the Container serves. */
export const isForwarded = (pathname: string): boolean =>
  pathname === '/health' || pathname.startsWith('/v1/public/');

export const origins = (env: Pick<Env, 'MARKETING_ORIGINS'>): string[] =>
  env.MARKETING_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

/**
 * Environment variables for the Container process (services/api/app/config.py). The Python
 * code speaks S3 through boto3, which R2 answers at the credentials' endpoint.
 */
export function containerEnv(env: Env): Record<string, string> {
  const s3 = JSON.parse(env.PUBLIC_S3) as S3CredentialsValue;
  return {
    ENVIRONMENT: env.ENVIRONMENT,
    STAGE: env.ENVIRONMENT,
    LOG_LEVEL: 'INFO',
    CORS_ORIGINS: origins(env).join(','),
    PUBLIC_SITE_REPORT_ENABLED: env.PUBLIC_SITE_REPORT_ENABLED,
    PUBLIC_LEADS_ENABLED: env.PUBLIC_LEADS_ENABLED,
    PUBLIC_PDF_CHECK_ENABLED: env.PUBLIC_PDF_CHECK_ENABLED,
    // Free PDF checks: presigned PUT from the browser, result JSON beside the upload.
    PDF_TEMP_BUCKET: s3.bucketName,
    PUBLIC_PDF_CHECK_PREFIX: CHECKS_PREFIX,
    // Site reports and leads are kept as JSON objects until a CRM is chosen.
    CRM_PROVIDER: 'store',
    PUBLIC_INTAKE_BUCKET: s3.bucketName,
    PUBLIC_INTAKE_PREFIX: INTAKE_PREFIX,
    AWS_ENDPOINT_URL: s3.endpoint,
    AWS_REGION: s3.region,
    AWS_DEFAULT_REGION: s3.region,
    AWS_ACCESS_KEY_ID: s3.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.secretAccessKey,
  };
}

/**
 * The request the Container sees. The client IP the rate limits count is the one Cloudflare
 * saw (CF-Connecting-IP); whatever X-Forwarded-For the client sent is replaced, so a visitor
 * cannot pick their own rate-limit key.
 */
export function forwardedRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of ['x-forwarded-for', 'x-real-ip', 'forwarded']) headers.delete(name);
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) headers.set('x-forwarded-for', ip);
  headers.set('x-forwarded-proto', 'https');
  return new Request(request, { headers });
}

/** A JSON error in the API's shape, with CORS headers when the origin is allowed. */
export function errorResponse(
  request: Request,
  env: Pick<Env, 'MARKETING_ORIGINS'>,
  status: number,
  message: string
): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  const origin = request.headers.get('origin');
  if (origin && origins(env).includes(origin)) {
    headers.set('access-control-allow-origin', origin);
    headers.set('vary', 'Origin');
  }
  return new Response(JSON.stringify({ error: `http_${status}`, message }), {
    status,
    headers,
  });
}

export const NOT_FOUND = 'Not found';
export const STARTING =
  'The service is starting up. Please try again in a few seconds.';
