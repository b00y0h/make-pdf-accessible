import { NextRequest, NextResponse } from 'next/server';

/**
 * Server-only: forwards the signed-in person's request to the pipeline Worker
 * (workers/pipeline), which serves jobs (uploads and their files), sites,
 * crawls, the inventory and the triage plan. The Worker decides who is calling from the session cookie (checked by
 * the auth Worker) or an API key, and which tenant from its own tables, so
 * this proxy adds no credentials of its own: it passes on the caller's cookie,
 * Authorization and X-Tenant-Id headers and nothing else.
 */
const PIPELINE_URL = (
  process.env.PIPELINE_URL ||
  process.env.NEXT_PUBLIC_PIPELINE_URL ||
  'http://localhost:8787'
).replace(/\/+$/, '');

const UUID =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
/** A tenant's admin API on the auth Worker, which the pipeline Worker forwards. */
const TENANT = `v1/tenants/${UUID}`;
const DOMAIN =
  '[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+';
const PROVIDER = '[a-z0-9][a-z0-9-]{1,39}';

/** The Worker paths the dashboard may reach, by method. */
const ALLOWED: Record<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', RegExp[]> = {
  GET: [
    /^v1\/api-keys$/,
    /^v1\/billing$/,
    new RegExp(`^${TENANT}$`),
    new RegExp(`^${TENANT}/(members|domains|sso|invitations)$`),
    new RegExp(`^${TENANT}/sso/${PROVIDER}/sp$`),
    /^v1\/jobs$/,
    new RegExp(`^v1/jobs/${UUID}$`),
    new RegExp(`^v1/jobs/${UUID}/(pages|output|original|validation|evidence)$`),
    new RegExp(`^v1/jobs/${UUID}/pages/[1-9][0-9]{0,4}/(tagged|described)$`),
    /^v1\/review(\/summary)?$/,
    /^v1\/reports\/conformance(\.csv)?$/,
    /^v1\/audit$/,
    /^v1\/usage$/,
    /^v1\/sites$/,
    new RegExp(`^v1/sites/${UUID}$`),
    new RegExp(
      `^v1/sites/${UUID}/(inventory|triage|plan\\.csv|plan\\.pdf|crawls)$`
    ),
    new RegExp(`^v1/crawls/${UUID}$`),
    new RegExp(`^v1/inventory/items/${UUID}(/decisions)?$`),
    /^v1\/webhooks\/(endpoints|deliveries)$/,
    /^v1\/connectors$/,
    /^v1\/admin\/users$/,
    /^v1\/admin\/overview$/,
    new RegExp(`^v1/admin/users/${UUID}$`),
    /^v1\/prospects$/,
  ],
  POST: [
    new RegExp(`^v1/admin/users/${UUID}/sign-out$`),
    /^v1\/prospects$/,
    new RegExp(`^v1/review/${UUID}$`),
    /^v1\/api-keys$/,
    new RegExp(`^v1/api-keys/${UUID}/revoke$`),
    /^v1\/billing\/(portal|upgrade)$/,
    new RegExp(`^${TENANT}/(domains|sso)$`),
    new RegExp(`^${TENANT}/domains/${DOMAIN}/verify$`),
    /^v1\/jobs$/,
    new RegExp(`^v1/jobs/${UUID}/run-now$`),
    /^v1\/sites$/,
    new RegExp(`^v1/sites/${UUID}/(crawls|imports)$`),
    new RegExp(`^v1/crawls/${UUID}/cancel$`),
    new RegExp(`^v1/inventory/items/${UUID}/decisions$`),
    /^v1\/webhooks\/endpoints$/,
    new RegExp(`^v1/webhooks/endpoints/${UUID}/(rotate|test)$`),
    new RegExp(`^v1/webhooks/deliveries/${UUID}/replay$`),
    /^v1\/connectors$/,
    new RegExp(`^v1/connectors/${UUID}/revoke$`),
  ],
  PUT: [new RegExp(`^${TENANT}/members$`)],
  PATCH: [
    new RegExp(`^${TENANT}$`),
    new RegExp(`^${TENANT}/domains/${DOMAIN}$`),
    new RegExp(`^${TENANT}/sso/${PROVIDER}$`),
    new RegExp(`^v1/sites/${UUID}$`),
    new RegExp(`^v1/webhooks/endpoints/${UUID}$`),
  ],
  DELETE: [
    new RegExp(`^v1/webhooks/endpoints/${UUID}$`),
    new RegExp(`^${TENANT}/members/${UUID}$`),
    new RegExp(`^${TENANT}/invitations/${UUID}$`),
    new RegExp(`^${TENANT}/domains/${DOMAIN}$`),
    new RegExp(`^${TENANT}/sso/${PROVIDER}$`),
  ],
};

export function isAllowedPipelinePath(method: string, path: string): boolean {
  const rules = ALLOWED[method as keyof typeof ALLOWED];
  return !!rules && rules.some((rule) => rule.test(path));
}

const FORWARDED_REQUEST_HEADERS = ['cookie', 'authorization', 'x-tenant-id'];
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'content-disposition',
  'location',
];

export async function forwardToPipeline(
  request: NextRequest,
  segments: string[]
): Promise<NextResponse> {
  const path = segments.join('/');
  if (!isAllowedPipelinePath(request.method, path)) {
    return NextResponse.json(
      { error_code: 'NOT_FOUND', message: 'no such route' },
      { status: 404 }
    );
  }
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Bytes, not text: POST /v1/jobs carries a PDF (raw or multipart).
  let body: ArrayBuffer | undefined;
  if (['POST', 'PUT', 'PATCH'].includes(request.method)) {
    body = await request.arrayBuffer();
    headers.set(
      'content-type',
      request.headers.get('content-type') || 'application/json'
    );
  }
  let upstream: Response;
  try {
    upstream = await fetch(`${PIPELINE_URL}/${path}${request.nextUrl.search}`, {
      method: request.method,
      headers,
      body,
      cache: 'no-store',
      redirect: 'manual',
    });
  } catch (error) {
    console.error('pipeline Worker unreachable', error);
    return NextResponse.json(
      {
        error_code: 'PIPELINE_UNAVAILABLE',
        message: 'the pipeline service is not reachable',
      },
      { status: 502 }
    );
  }
  const out = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  return new NextResponse(upstream.body, {
    status: upstream.status,
    headers: out,
  });
}
