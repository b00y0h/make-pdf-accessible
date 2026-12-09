// One-click connect for the WordPress plugin: the site sends its admin here, the person signs
// in or signs up, approves the site, and goes back to WordPress with a short-lived code. The
// plugin trades that code (with its PKCE verifier) for a connector key and a webhook secret,
// so nobody copies a key by hand.
//
//   GET  /connect/wordpress   the approve page (sign-in first when there is no session)
//   POST /connect/wordpress   approve or cancel; redirects back to the site
//   POST /v1/connect/token    {code, code_verifier} -> the key, the secret and who connected
//
// The code is stateless: the key and secret sealed with WEBHOOK_KEK (AES-GCM), bound to the
// site's PKCE challenge, valid for CODE_TTL_SECONDS. Only the site that holds the verifier
// can open it.
import { trimTrailingSlashes } from './strings.ts';
import { HttpError, json } from './api.ts';
import {
  CONNECTOR_COLUMNS,
  CONNECTOR_SCOPES,
  randomKey,
  sha256Text,
} from './connectors.ts';
import { withTenant } from './db.ts';
import { type Env, isLocal } from './env.ts';
import {
  checkEndpointUrl,
  decryptSecret,
  encryptSecret,
  newSecret,
  publicBase,
} from './webhooks.ts';

export const CODE_TTL_SECONDS = 300;
const CODE_AAD = 'mpa-connect-code-v1';
const CONNECTOR_EVENTS = ['job.completed', 'job.failed', 'job.partial'];

export const ORG_KINDS: Record<string, string> = {
  university: 'College or university',
  k12_district: 'K–12 school or district',
  local_government: 'State or local government',
  other: 'Other',
};

export const isConnectPath = (pathname: string): boolean =>
  pathname === '/connect/wordpress' || pathname === '/v1/connect/token';

// --- the request a site makes ----------------------------------------------------------------

export interface ConnectRequest {
  siteUrl: string;
  siteName: string;
  returnUrl: string;
  webhookUrl: string | null;
  state: string;
  challenge: string;
  mode: 'signup' | 'signin';
  email: string;
}

const STATE = /^[A-Za-z0-9_-]{16,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

function siteAddress(value: string | null, what: string): URL {
  let url: URL;
  try {
    url = new URL(value ?? '');
  } catch {
    throw new HttpError(400, 'INVALID_REQUEST', `${what} is not a URL`);
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.href.length > 1000
  )
    throw new HttpError(400, 'INVALID_REQUEST', `${what} is not a site URL`);
  url.hash = '';
  return url;
}

/** The site's request, from the query string or the approve form. */
export function readConnectRequest(params: URLSearchParams): ConnectRequest {
  const site = siteAddress(params.get('site_url'), 'site_url');
  const back = siteAddress(params.get('return_url'), 'return_url');
  if (back.host !== site.host)
    throw new HttpError(
      400,
      'INVALID_REQUEST',
      'return_url must be on the site being connected'
    );
  const hook = params.get('webhook_url');
  let webhookUrl: string | null = null;
  if (hook) {
    const url = siteAddress(hook, 'webhook_url');
    if (url.host !== site.host)
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        'webhook_url must be on the site being connected'
      );
    webhookUrl = url.toString();
  }
  const state = params.get('state') ?? '';
  if (!STATE.test(state))
    throw new HttpError(400, 'INVALID_REQUEST', 'state is missing');
  const challenge = params.get('code_challenge') ?? '';
  if (
    !CHALLENGE.test(challenge) ||
    params.get('code_challenge_method') !== 'S256'
  )
    throw new HttpError(
      400,
      'INVALID_REQUEST',
      'code_challenge must be an S256 challenge'
    );
  const email = (params.get('email') ?? '').trim().slice(0, 254);
  return {
    siteUrl: trimTrailingSlashes(site.toString()),
    siteName: (params.get('site_name') ?? '').trim().slice(0, 200) || site.host,
    returnUrl: back.toString(),
    webhookUrl,
    state,
    challenge,
    mode: params.get('mode') === 'signin' ? 'signin' : 'signup',
    email: /^[^\s@]+@[^\s@]+$/.test(email) ? email : '',
  };
}

/** The query string that carries a request through sign-in and the approve form. */
function requestParams(req: ConnectRequest): URLSearchParams {
  const params = new URLSearchParams({
    site_url: req.siteUrl,
    site_name: req.siteName,
    return_url: req.returnUrl,
    state: req.state,
    code_challenge: req.challenge,
    code_challenge_method: 'S256',
    mode: req.mode,
  });
  if (req.webhookUrl) params.set('webhook_url', req.webhookUrl);
  if (req.email) params.set('email', req.email);
  return params;
}

export function backToSite(
  req: ConnectRequest,
  values: Record<string, string>
): string {
  const url = new URL(req.returnUrl);
  for (const [k, v] of Object.entries(values)) url.searchParams.set(k, v);
  url.searchParams.set('state', req.state);
  return url.toString();
}

// --- the code ----------------------------------------------------------------------------------

export interface CodeContents {
  v: 1;
  /** connector key */
  k: string;
  /** webhook signing secret, or null when no webhook was set up */
  w: string | null;
  connector: { id: string; external_id: string; name: string };
  account: { email: string };
  tenant: { id: string; name: string; plan: string };
  challenge: string;
  /** unix seconds */
  exp: number;
}

const toBase64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const fromBase64url = (value: string): Uint8Array => {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(
    atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)),
    (c) => c.charCodeAt(0)
  );
};

export async function sealCode(
  env: Env,
  contents: CodeContents
): Promise<string> {
  return toBase64url(
    await encryptSecret(env, CODE_AAD, JSON.stringify(contents))
  );
}

export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier)
  );
  return toBase64url(new Uint8Array(digest));
}

/** Opens a code; throws INVALID_CODE for anything forged, expired or for another verifier. */
export async function openCode(
  env: Env,
  code: unknown,
  verifier: unknown,
  now = Date.now()
): Promise<CodeContents> {
  const bad = (why: string) => new HttpError(400, 'INVALID_CODE', why);
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{20,8000}$/.test(code))
    throw bad('code is missing');
  if (typeof verifier !== 'string' || !VERIFIER.test(verifier))
    throw bad('code_verifier is missing');
  let contents: CodeContents;
  try {
    contents = JSON.parse(
      await decryptSecret(env, CODE_AAD, fromBase64url(code))
    ) as CodeContents;
  } catch (error) {
    if (error instanceof HttpError) throw error; // no WEBHOOK_KEK here
    throw bad('this code is not valid');
  }
  if (contents.v !== 1 || contents.exp * 1000 < now)
    throw bad('this code has expired; connect again');
  if ((await s256(verifier)) !== contents.challenge)
    throw bad('code_verifier does not match');
  return contents;
}

// --- who is signed in ------------------------------------------------------------------------

interface Session {
  userId: string;
  email: string;
  tenantId: string | null;
  permissions: string[];
}

async function sessionOf(env: Env, request: Request): Promise<Session | null> {
  const cookie = request.headers.get('cookie');
  if (!cookie || !env.AUTH) return null;
  const response = await env.AUTH.fetch('https://auth.internal/v1/session', {
    headers: { cookie },
  });
  if (response.status === 401) return null;
  if (!response.ok)
    throw new HttpError(
      503,
      'AUTH_UNAVAILABLE',
      `sign-in check failed (${response.status})`
    );
  const body = (await response.json()) as {
    user: { id: string; email?: string };
    active: { tenantId: string; permissions: string[] } | null;
  };
  return {
    userId: body.user.id,
    email: body.user.email ?? '',
    tenantId: body.active?.tenantId ?? null,
    permissions: body.active?.permissions ?? [],
  };
}

const authBase = (env: Env): string =>
  trimTrailingSlashes(env.AUTH_URL ?? 'http://localhost:8788');

function signInUrl(env: Env, request: Request, req: ConnectRequest): string {
  const here = new URL('/connect/wordpress', request.url);
  here.search = requestParams(req).toString();
  const url = new URL('/sign-in', authBase(env));
  url.searchParams.set('redirect', here.toString());
  url.searchParams.set('mode', req.mode);
  if (req.email) url.searchParams.set('email', req.email);
  url.searchParams.set('for', req.siteName);
  return url.toString();
}

// --- routes --------------------------------------------------------------------------------

export async function handleConnect(
  request: Request,
  env: Env
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/v1/connect/token') {
    if (request.method !== 'POST')
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use POST');
    return exchange(request, env);
  }
  if (request.method === 'GET') return approvePage(request, env, url);
  if (request.method === 'POST') return approve(request, env);
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET or POST');
}

async function approvePage(
  request: Request,
  env: Env,
  url: URL
): Promise<Response> {
  let req: ConnectRequest;
  try {
    req = readConnectRequest(url.searchParams);
  } catch (error) {
    if (error instanceof HttpError) return page(errorPage(error.message), 400);
    throw error;
  }
  const session = await sessionOf(env, request);
  if (!session) return Response.redirect(signInUrl(env, request, req), 302);
  if (!session.tenantId)
    return page(
      errorPage('Your account does not belong to an organization yet.'),
      403
    );
  const tenantId = session.tenantId;
  const [tenant, existing] = await withTenant(env, tenantId, async (tx) => [
    (
      await tx.query<{ name: string; kind: string; plan: string }>(
        'SELECT name, kind, plan FROM tenants WHERE id = $1',
        [tenantId]
      )
    )[0],
    (
      await tx.query<{ status: string }>(
        "SELECT status FROM connectors WHERE kind = 'wordpress' AND external_id = $1",
        [req.siteUrl]
      )
    )[0],
  ]);
  return page(
    approveHtml({
      req,
      email: session.email,
      tenant: tenant ?? { name: '', kind: 'other', plan: 'free' },
      reconnect: Boolean(existing),
      canManage: session.permissions.includes('connectors:manage'),
      signIn: signInUrl(env, request, { ...req, mode: 'signin', email: '' }),
    }),
    200,
    new URL(req.returnUrl).origin
  );
}

async function approve(request: Request, env: Env): Promise<Response> {
  // The form posts from our own page; a page on another site cannot approve for someone.
  const self = new URL(request.url).origin;
  if (request.headers.get('origin') !== self)
    throw new HttpError(403, 'BAD_ORIGIN', 'approve from the connect page');
  const form = new URLSearchParams(
    [...(await request.formData()).entries()].filter(
      (e): e is [string, string] => typeof e[1] === 'string'
    )
  );
  let req: ConnectRequest;
  try {
    req = readConnectRequest(form);
  } catch (error) {
    if (error instanceof HttpError) return page(errorPage(error.message), 400);
    throw error;
  }
  if (form.get('action') === 'cancel')
    return seeOther(backToSite(req, { error: 'access_denied' }));
  const session = await sessionOf(env, request);
  if (!session) return seeOther(signInUrl(env, request, req));
  if (!session.tenantId || !session.permissions.includes('connectors:manage'))
    return page(
      errorPage(
        'Your role cannot connect sites. Ask an owner or admin of your organization.'
      ),
      403
    );
  const tenantId = session.tenantId;
  const orgName = (form.get('org_name') ?? '').trim().slice(0, 200);
  const orgKind = form.get('org_kind') ?? '';

  const key = randomKey();
  const keyHash = await sha256Text(key);
  const done = await withTenant(env, tenantId, async (tx) => {
    // The organization's name and type, as the person confirmed them.
    if (orgName || orgKind in ORG_KINDS) {
      await tx.query(
        `UPDATE tenants SET name = coalesce(nullif($2, ''), name),
                            kind = CASE WHEN $3 = '' THEN kind ELSE $3 END
          WHERE id = $1`,
        [tenantId, orgName, orgKind in ORG_KINDS ? orgKind : '']
      );
    }
    const tenant = (
      await tx.query<{ name: string; plan: string }>(
        'SELECT name, plan FROM tenants WHERE id = $1',
        [tenantId]
      )
    )[0]!;
    // Reconnecting the same site replaces its key; the old one stops working.
    const existing = (
      await tx.query<{ id: string; api_key_id: string | null }>(
        `SELECT id, api_key_id FROM connectors
          WHERE kind = 'wordpress' AND external_id = $1 FOR UPDATE`,
        [req.siteUrl]
      )
    )[0];
    if (existing?.api_key_id)
      await tx.query(
        'UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1',
        [existing.api_key_id]
      );
    const keyId = (
      await tx.query<{ id: string }>(
        `INSERT INTO api_keys (tenant_id, name, key_hash, prefix, scopes, kind, created_by)
         VALUES ($1, $2, $3, $4, $5, 'connector', $6) RETURNING id`,
        [
          tenantId,
          `Connector: ${req.siteName}`.slice(0, 200),
          keyHash,
          key.slice(0, 16),
          CONNECTOR_SCOPES,
          session.userId,
        ]
      )
    )[0]!.id;
    let connectorId: string;
    if (existing) {
      await tx.query(
        `UPDATE connectors SET api_key_id = $2, status = 'active', name = $3 WHERE id = $1`,
        [existing.id, keyId, req.siteName]
      );
      connectorId = existing.id;
    } else {
      connectorId = (
        await tx.query<{ id: string }>(
          `INSERT INTO connectors (tenant_id, kind, external_id, name, api_key_id, created_by)
           VALUES ($1, 'wordpress', $2, $3, $4, $5) RETURNING id`,
          [tenantId, req.siteUrl, req.siteName, keyId, session.userId]
        )
      )[0]!.id;
    }
    const connector = (
      await tx.query<{ id: string; external_id: string; name: string }>(
        `SELECT ${CONNECTOR_COLUMNS} FROM connectors c
           LEFT JOIN api_keys k ON k.id = c.api_key_id WHERE c.id = $1`,
        [connectorId]
      )
    )[0]!;
    return { tenant, connector };
  });

  const webhookSecret =
    req.webhookUrl && session.permissions.includes('webhooks:manage')
      ? await connectWebhook(env, tenantId, session.userId, req).catch(
          (error) => {
            console.warn('connect: no webhook for', req.siteUrl, error);
            return null;
          }
        )
      : null;

  const code = await sealCode(env, {
    v: 1,
    k: key,
    w: webhookSecret,
    connector: {
      id: done.connector.id,
      external_id: done.connector.external_id,
      name: done.connector.name,
    },
    account: { email: session.email },
    tenant: { id: tenantId, name: done.tenant.name, plan: done.tenant.plan },
    challenge: req.challenge,
    exp: Math.floor(Date.now() / 1000) + CODE_TTL_SECONDS,
  });
  return seeOther(backToSite(req, { code }));
}

/**
 * Points a signed webhook at the site: the endpoint already there for that URL gets a new
 * secret, otherwise one is made. Deployed stages accept only https on a public host, so a
 * plain-http site connects without one and falls back to polling.
 */
async function connectWebhook(
  env: Env,
  tenantId: string,
  userId: string,
  req: ConnectRequest
): Promise<string | null> {
  if (!req.webhookUrl || !env.WEBHOOK_KEK) return null;
  const target = checkEndpointUrl(req.webhookUrl, isLocal(env));
  const secret = newSecret();
  return withTenant(env, tenantId, async (tx) => {
    const found = (
      await tx.query<{ id: string }>(
        'SELECT id FROM webhook_endpoints WHERE url = $1 ORDER BY created_at LIMIT 1',
        [target]
      )
    )[0];
    const id = found?.id ?? crypto.randomUUID();
    const sealed = await encryptSecret(env, id, secret);
    if (found) {
      await tx.query(
        `UPDATE webhook_endpoints SET secret_encrypted = $2, secret_hint = $3,
                active = true, events = $4, updated_at = now() WHERE id = $1`,
        [id, sealed, secret.slice(0, 10), CONNECTOR_EVENTS]
      );
    } else {
      await tx.query(
        `INSERT INTO webhook_endpoints (id, tenant_id, url, description, events,
                                        secret_encrypted, secret_hint, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          tenantId,
          target,
          `WordPress: ${req.siteName}`.slice(0, 200),
          CONNECTOR_EVENTS,
          sealed,
          secret.slice(0, 10),
          userId,
        ]
      );
    }
    return secret;
  });
}

async function exchange(request: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown> = {};
  try {
    const value: unknown = await request.json();
    if (value && typeof value === 'object')
      body = value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'INVALID_BODY', 'send a JSON object');
  }
  const contents = await openCode(env, body.code, body.code_verifier);
  return json(
    {
      api_key: contents.k,
      webhook_secret: contents.w,
      connector: contents.connector,
      account: contents.account,
      tenant: contents.tenant,
      dashboard_url: dashboardUrl(env),
    },
    200,
    { 'cache-control': 'no-store' }
  );
}

/** Where people manage their account; the local console on a local stack. */
const dashboardUrl = (env: Env): string | null =>
  env.DASHBOARD_URL || (isLocal(env) ? `${publicBase(env)}/` : null);

// --- pages ---------------------------------------------------------------------------------

const seeOther = (location: string): Response =>
  new Response(null, { status: 303, headers: { location } });

/** `formTarget`: the site the approve form's redirect goes back to, which form-action covers. */
const page = (body: string, status = 200, formTarget = ''): Response =>
  new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${
        formTarget ? ` ${formTarget}` : ''
      }; frame-ancestors 'none'; base-uri 'none'`,
      // same-origin, not no-referrer: the approve form's POST must carry our Origin.
      'referrer-policy': 'same-origin',
    },
  });

export const esc = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!
  );

const PLAN_LINE: Record<string, [string, string]> = {
  free: ['Free plan', '50 pages with evidence packs · no card needed'],
  starter: ['Starter plan', '1,500 pages a year · 1 domain · 3 users'],
  team: ['Team plan', '7,500 pages a year'],
  campus: ['Campus plan', '50,000 pages a year · unlimited domains'],
  system: ['System plan', 'Contract pages'],
};

// The design system's colours and type (makepdfaccessible): ink on white, one green accent.
const STYLE = `
:root{--bg:#fff;--surface:#f2f5f4;--ink:#14202c;--muted:#4a5661;--line:#c6d0cd;--field:#727f7c;
--accent:#1f6457;--accent-strong:#17503f;--tint:#e3eeea;--warn:#8a3b0e;color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:var(--surface);color:var(--ink);font:16px/1.55 "Public Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.card{max-width:640px;margin:48px auto;background:var(--bg);border:1px solid var(--line);border-radius:.25rem}
header{border-bottom:1px solid var(--line);padding:18px 40px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.mark{font:600 1.1rem/1 Besley,Georgia,"Times New Roman",serif;color:var(--ink);text-decoration:none}
.mark span{color:var(--accent)}
main{padding:32px 40px 36px;display:flex;flex-direction:column;gap:26px}
h1{font:500 2rem/1.2 Besley,Georgia,"Times New Roman",serif;margin:0}
h2{font-size:1.1rem;margin:0 0 10px}
p{margin:0}.muted{color:var(--muted)}.sm{font-size:.875rem}
a{color:var(--accent)}a:hover{color:var(--accent-strong)}
ol.steps{margin:0;padding:0;list-style:none;display:grid;grid-template-columns:repeat(3,1fr);gap:8px;font-size:.875rem}
ol.steps li{border-top:3px solid var(--line);padding-top:8px;color:var(--muted)}
ol.steps li.done{border-color:var(--accent);color:var(--accent);font-weight:600}
ol.steps li[aria-current]{border-color:var(--ink);color:var(--ink);font-weight:600}
.box{border:1px solid var(--line);border-radius:.25rem;padding:16px 18px;display:flex;flex-direction:column;gap:2px}
.surface{background:var(--surface);border-radius:.25rem;padding:16px 18px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.tint{background:var(--tint);border-radius:.25rem;padding:16px 18px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:16px}
label{display:block;font-weight:600;margin-bottom:6px}
input,select{display:block;width:100%;min-height:48px;border:1px solid var(--field);border-radius:.25rem;padding:8px 14px;font:inherit;color:var(--ink);background:var(--bg)}
input:hover,select:hover{border-color:var(--ink)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
ul.perms{margin:0;padding:0;list-style:none;border-top:1px solid var(--ink)}
ul.perms li{display:flex;gap:10px;padding:10px 0;border-bottom:1px solid var(--line)}
ul.perms svg{flex:none;margin-top:5px}
.actions{display:flex;gap:12px;flex-wrap:wrap}
button{min-height:48px;padding:10px 22px;border-radius:.25rem;font-family:inherit;font-weight:600;font-size:1rem;line-height:1.2;cursor:pointer;border:2px solid var(--accent)}
button.primary{background:var(--accent);color:#fff}button.primary:hover{background:var(--accent-strong);border-color:var(--accent-strong)}
button.secondary{background:var(--bg);color:var(--accent)}
.warn{color:var(--warn);font-weight:600}
`;

const shell = (
  title: string,
  header: string,
  body: string
): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Make PDF Accessible</title><style>${STYLE}</style></head>
<body><div class="card">
<header><a class="mark" href="https://makepdfaccessible.com/">Make PDF <span>Accessible</span></a>${header}</header>
<main>${body}</main></div></body></html>`;

function errorPage(message: string): string {
  return shell(
    'Cannot connect',
    '',
    `<h1>This site can't be connected</h1><p role="alert">${esc(message)}</p>
     <p class="muted">Go back to WordPress and choose Connect again.</p>`
  );
}

const CHECK =
  '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="#1f6457" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export function approveHtml(opts: {
  req: ConnectRequest;
  email: string;
  tenant: { name: string; kind: string; plan: string };
  reconnect: boolean;
  canManage: boolean;
  signIn: string;
}): string {
  const { req, tenant } = opts;
  // A new personal workspace is named after its owner; offer the site's name instead.
  const local = opts.email.split('@')[0] ?? '';
  const orgName =
    !tenant.name || tenant.name === local || tenant.name === opts.email
      ? req.siteName
      : tenant.name;
  const [planName, planLine] = PLAN_LINE[tenant.plan] ?? [
    `${tenant.plan} plan`,
    '',
  ];
  const hidden = [...requestParams(req)]
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('');
  const kinds = Object.entries(ORG_KINDS)
    .map(
      ([value, label]) =>
        `<option value="${value}"${value === tenant.kind ? ' selected' : ''}>${esc(label)}</option>`
    )
    .join('');
  const perms = [
    'See the list of PDFs on this site and which pages link to them',
    'Send PDFs you choose for remediation or conversion',
    'Publish accessible versions back, following your rules',
    'Receive updates when a job finishes or fails',
  ]
    .map((p) => `<li>${CHECK}${esc(p)}</li>`)
    .join('');
  const body = opts.canManage
    ? `
<form method="post" action="/connect/wordpress">${hidden}
  <div style="display:flex;flex-direction:column;gap:26px">
  <div class="grid">
    <div><label for="org_name">Organization</label>
      <input id="org_name" name="org_name" value="${esc(orgName)}" maxlength="200" autocomplete="organization"></div>
    <div><label for="org_kind">Type</label><select id="org_kind" name="org_kind">${kinds}</select></div>
  </div>
  <div class="surface"><div style="display:flex;flex-direction:column;gap:2px">
    <span style="font-weight:600">${esc(planName)}</span><span class="sm muted">${esc(planLine)}</span></div>
    <a class="sm" style="font-weight:600" href="https://makepdfaccessible.com/pricing/" target="_blank" rel="noopener">Change plan</a></div>
  <section aria-labelledby="perms-h"><h2 id="perms-h">This site will be able to</h2><ul class="perms">${perms}</ul></section>
  <div class="tint"><p><strong>We'll set up the rest.</strong> A connector key for this site and a signed webhook for job updates are created and saved in WordPress for you.${
    opts.reconnect
      ? ' This site was connected before: its old key stops working.'
      : ''
  }</p></div>
  <div class="actions">
    <button class="primary" type="submit" name="action" value="approve">Approve and connect</button>
    <button class="secondary" type="submit" name="action" value="cancel">Cancel</button>
  </div>
  </div>
</form>`
    : `<p class="warn" role="alert">Your role in ${esc(tenant.name)} cannot connect sites. Ask an owner or admin, or <a href="${esc(opts.signIn)}">sign in with another account</a>.</p>`;
  return shell(
    `Connect ${req.siteName}`,
    `<span class="sm muted">${esc(opts.email)} · <a href="${esc(opts.signIn)}">Not you?</a></span>`,
    `
<ol class="steps" aria-label="Steps">
  <li class="done">1 · Account ready</li>
  <li aria-current="step">2 · Approve this site</li>
  <li>3 · Back to WordPress</li>
</ol>
<div style="display:flex;flex-direction:column;gap:8px">
  <h1>Connect ${esc(req.siteName)}</h1>
  <p class="muted">A WordPress site is asking to use your account. Check the details, then approve.</p>
</div>
<div class="box"><span style="font-weight:600">${esc(req.siteName)}</span>
  <span class="sm muted">WordPress site · ${esc(req.siteUrl)}</span></div>
${body}
<p class="sm muted">You can disconnect this site at any time from WordPress or your dashboard.
  <a href="https://makepdfaccessible.com/terms/">Terms</a> · <a href="https://makepdfaccessible.com/privacy/">Privacy</a></p>`
  );
}
