import { describe, expect, it } from 'vitest';
import {
  CHECKS_PREFIX,
  containerEnv,
  type Env,
  errorResponse,
  forwardedRequest,
  INTAKE_PREFIX,
  isForwarded,
} from '../src/edge.ts';

const env: Env = {
  API: {} as DurableObjectNamespace,
  PUBLIC_S3: JSON.stringify({
    endpoint: 'https://acct.r2.cloudflarestorage.com',
    bucketName: 'pdf-accessibility-dev-public',
    region: 'auto',
    accessKeyId: 'key-id',
    secretAccessKey: 'secret',
  }),
  ENVIRONMENT: 'dev',
  MARKETING_ORIGINS: 'https://a.example, https://b.example',
  PUBLIC_SITE_REPORT_ENABLED: 'true',
  PUBLIC_LEADS_ENABLED: 'true',
  PUBLIC_PDF_CHECK_ENABLED: 'false',
};

describe('isForwarded', () => {
  it('forwards only the public routes and the health check', () => {
    expect(isForwarded('/health')).toBe(true);
    expect(isForwarded('/v1/public/leads')).toBe(true);
    expect(isForwarded('/v1/public/pdf-check/abc')).toBe(true);
    for (const path of ['/', '/v1/documents', '/v1/public', '/docs', '/health/x']) {
      expect(isForwarded(path), path).toBe(false);
    }
  });
});

describe('containerEnv', () => {
  it('points the API at the public bucket through R2 S3 credentials', () => {
    const vars = containerEnv(env);
    expect(vars).toMatchObject({
      ENVIRONMENT: 'dev',
      CORS_ORIGINS: 'https://a.example,https://b.example',
      PUBLIC_LEADS_ENABLED: 'true',
      PUBLIC_PDF_CHECK_ENABLED: 'false',
      PDF_TEMP_BUCKET: 'pdf-accessibility-dev-public',
      PUBLIC_PDF_CHECK_PREFIX: CHECKS_PREFIX,
      CRM_PROVIDER: 'store',
      PUBLIC_INTAKE_BUCKET: 'pdf-accessibility-dev-public',
      PUBLIC_INTAKE_PREFIX: INTAKE_PREFIX,
      AWS_ENDPOINT_URL: 'https://acct.r2.cloudflarestorage.com',
      AWS_REGION: 'auto',
      AWS_ACCESS_KEY_ID: 'key-id',
      AWS_SECRET_ACCESS_KEY: 'secret',
    });
  });

  it('keeps check uploads and intake records under different prefixes', () => {
    expect(CHECKS_PREFIX.endsWith('/')).toBe(true);
    expect(INTAKE_PREFIX.startsWith(CHECKS_PREFIX)).toBe(false);
  });
});

describe('forwardedRequest', () => {
  it('replaces a client-sent X-Forwarded-For with the IP Cloudflare saw', () => {
    const request = new Request('https://api.example/v1/public/leads', {
      method: 'POST',
      headers: {
        'cf-connecting-ip': '203.0.113.7',
        'x-forwarded-for': '1.2.3.4',
        'x-real-ip': '1.2.3.4',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    const forwarded = forwardedRequest(request);
    expect(forwarded.headers.get('x-forwarded-for')).toBe('203.0.113.7');
    expect(forwarded.headers.get('x-real-ip')).toBeNull();
    expect(forwarded.headers.get('content-type')).toBe('application/json');
    expect(forwarded.method).toBe('POST');
  });
});

describe('errorResponse', () => {
  it('uses the API error shape and allows listed origins only', async () => {
    const allowed = errorResponse(
      new Request('https://api.example/x', { headers: { origin: 'https://b.example' } }),
      env,
      503,
      'try again'
    );
    expect(allowed.status).toBe(503);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://b.example');
    expect(await allowed.json()).toEqual({ error: 'http_503', message: 'try again' });

    const other = errorResponse(
      new Request('https://api.example/x', { headers: { origin: 'https://evil.example' } }),
      env,
      404,
      'Not found'
    );
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });
});
