// The auth Worker (ADR-0007): sign-in, sessions, per-tenant SSO and tenant administration.
//
//   /api/auth/*                     BetterAuth: email and password, SSO sign-in, SAML ACS and
//                                   SP metadata, OIDC callbacks, sessions, sign-out
//   GET  /v1/session                who is calling, their tenants and roles, and the active
//                                   tenant (?tenant= or X-Tenant-Id); what other Workers ask
//                                   through a service binding
//   POST /v1/sign-in/discover       {email}: SSO or password for this address
//   /v1/tenants/...                 tenant administration (tenants.ts)
//   POST /v1/invitations/accept     {token}: join the tenant an invitation link names
//   POST /v1/billing/claim          {sessionId}: own the tenant a Stripe checkout bought
//   /v1/admin/users...              platform operators: every user and their tenants (admin.ts)
//   GET  /billing/claim             the page a buyer lands on after paying (billing.ts)
//   GET  /invite                    the page an invitation link opens (invitations.ts)
//   POST /v1/free-crawl/claim       {token}: own the tenant of a free crawl (freecrawl.ts)
//   GET  /free-crawl/claim          the page the free crawl's link opens (freecrawl.ts)
//   GET  /sign-in/link              the page an e-mailed sign-in link opens (emaillink.ts)
//   GET  /                          the sign-in page; GET /account shows who is signed in
import { handleAdminRoutes, isAdminPath } from './admin.ts';
import { BASE_PATH, createAuth, type Auth } from './auth.ts';
import { claimPage, claimTenant } from './billing.ts';
import { claimFreeCrawl, claimFreeCrawlPage } from './freecrawl.ts';
import { SIGN_IN_LINK_PATH, signInLinkPage } from './emaillink.ts';
import { makePool } from './db.ts';
import { emailDomain } from './domains.ts';
import { acceptInvitation, invitePage } from './invitations.ts';
import { type Env, isLocal, list } from './env.ts';
import { HttpError, errorResponse, json, readJson, str } from './http.ts';
import {
  ensureAppUser,
  membershipsOf,
  mfaStateOf,
  pickActive,
  routeForDomain,
  untilEnrolled,
} from './identity.ts';
import { accountPage, signInPage, totpQrResponse } from './pages.ts';
import { type Caller, handleTenantRoutes } from './tenants.ts';

function corsHeaders(env: Env, request: Request): Record<string, string> {
  const origin = request.headers.get('origin');
  if (!origin || !list(env.TRUSTED_ORIGINS).includes(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, x-tenant-id',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

function withHeaders(
  response: Response,
  headers: Record<string, string>
): Response {
  if (!Object.keys(headers).length) return response;
  const copy = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) copy.headers.set(k, v);
  return copy;
}

/**
 * Cookie-authenticated changes must come from our own pages: a browser on another site could
 * otherwise send them with the user's cookie.
 */
function checkOrigin(env: Env, request: Request) {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  if (!request.headers.get('cookie')) return;
  const origin = request.headers.get('origin');
  if (!origin) return;
  const self = new URL(env.AUTH_BASE_URL).origin;
  if (origin !== self && !list(env.TRUSTED_ORIGINS).includes(origin)) {
    throw new HttpError(
      403,
      'ORIGIN_NOT_ALLOWED',
      'request from an untrusted origin'
    );
  }
}

async function caller(
  auth: Auth,
  request: Request,
  pool: ReturnType<typeof makePool>
) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) throw new HttpError(401, 'SIGN_IN_REQUIRED', 'sign in first');
  const userId = await ensureAppUser(pool, session.user);
  return {
    session,
    caller: {
      authUserId: session.user.id,
      userId,
      email: session.user.email,
    } satisfies Caller,
  };
}

async function route(
  request: Request,
  env: Env,
  pool: ReturnType<typeof makePool>
): Promise<Response> {
  const url = new URL(request.url);
  const auth = createAuth(env, pool);

  if (url.pathname === BASE_PATH || url.pathname.startsWith(`${BASE_PATH}/`)) {
    return auth.handler(request);
  }
  if (
    request.method === 'GET' &&
    (url.pathname === '/' || url.pathname === '/sign-in')
  ) {
    return new Response(
      signInPage({
        local: isLocal(env),
        trustedOrigins: list(env.TRUSTED_ORIGINS),
      }),
      {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }
    );
  }
  // The account page's QR code for an authenticator app: an SVG of the otpauth URI the page
  // got from two-factor/enable, drawn here so the page needs no script from elsewhere.
  if (request.method === 'POST' && url.pathname === '/account') {
    return totpQrResponse(request);
  }
  if (request.method === 'GET' && url.pathname === '/account') {
    return new Response(
      accountPage({ trustedOrigins: list(env.TRUSTED_ORIGINS) }),
      {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }
    );
  }
  if (request.method === 'GET' && url.pathname === '/billing/claim') {
    return new Response(claimPage(), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  if (request.method === 'GET' && url.pathname === '/invite') {
    return new Response(invitePage(env.DASHBOARD_URL || undefined), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'referrer-policy': 'no-referrer',
      },
    });
  }
  if (request.method === 'GET' && url.pathname === '/free-crawl/claim') {
    return new Response(claimFreeCrawlPage(), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }
  if (request.method === 'GET' && url.pathname === SIGN_IN_LINK_PATH) {
    return new Response(signInLinkPage(), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }
  if (url.pathname === '/health') return json({ ok: true });

  checkOrigin(env, request);

  if (url.pathname === '/v1/session' && request.method === 'GET') {
    const { session, caller: who } = await caller(auth, request, pool);
    const memberships = await membershipsOf(pool, who.userId);
    const requested =
      url.searchParams.get('tenant') ?? request.headers.get('x-tenant-id');
    const active = pickActive(memberships, requested);
    if (active === 'forbidden') {
      throw new HttpError(
        403,
        'NOT_A_MEMBER',
        'you are not a member of that tenant'
      );
    }
    const mfa = await mfaStateOf(pool, who.authUserId, memberships);
    return json({
      user: {
        id: who.userId,
        authUserId: who.authUserId,
        email: session.user.email,
        name: session.user.name || null,
      },
      memberships,
      active: untilEnrolled(active, mfa),
      mfa,
      expiresAt: session.session.expiresAt,
    });
  }

  if (url.pathname === '/v1/sign-in/discover' && request.method === 'POST') {
    const body = await readJson(request);
    const domain = emailDomain(str(body, 'email', true));
    if (!domain)
      throw new HttpError(400, 'INVALID_EMAIL', 'not an e-mail address');
    const route = await routeForDomain(pool, domain);
    if (route?.providerId) {
      return json({
        method: 'sso',
        providerId: route.providerId,
        organization: route.tenantName,
        ssoRequired: route.ssoRequired,
      });
    }
    return json({
      method: 'password',
      ssoRequired: Boolean(route?.ssoRequired),
    });
  }

  if (url.pathname === '/v1/billing/claim' && request.method === 'POST') {
    const { caller: who } = await caller(auth, request, pool);
    const body = await readJson(request);
    return json(
      await claimTenant(pool, who.userId, str(body, 'sessionId', true))
    );
  }

  if (url.pathname === '/v1/free-crawl/claim' && request.method === 'POST') {
    const { caller: who } = await caller(auth, request, pool);
    const body = await readJson(request);
    return json(
      await claimFreeCrawl(pool, who.userId, str(body, 'token', true))
    );
  }

  if (isAdminPath(url.pathname)) {
    const { session } = await caller(auth, request, pool);
    // Read from the table, not the session object: both checks must be current.
    const { rows } = await pool.query<{ verified: boolean; mfa: boolean }>(
      `SELECT "emailVerified" AS verified, coalesce("twoFactorEnabled", false) AS mfa
         FROM auth."user" WHERE id = $1`,
      [session.user.id]
    );
    return handleAdminRoutes(
      {
        env,
        pool,
        request,
        caller: {
          email: session.user.email,
          emailVerified: Boolean(rows[0]?.verified),
          twoFactorEnabled: Boolean(rows[0]?.mfa),
        },
      },
      url.pathname.split('/').slice(3).filter(Boolean)
    );
  }

  if (url.pathname === '/v1/invitations/accept') {
    if (request.method !== 'POST')
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use POST');
    const { caller: who } = await caller(auth, request, pool);
    const body = await readJson(request);
    return json(
      await acceptInvitation(pool, who.userId, String(body.token ?? ''))
    );
  }

  if (
    url.pathname === '/v1/tenants' ||
    url.pathname.startsWith('/v1/tenants/')
  ) {
    const { caller: who } = await caller(auth, request, pool);
    const segments = url.pathname.split('/').slice(3).filter(Boolean);
    return handleTenantRoutes(
      { env, pool, auth, caller: who, request },
      segments
    );
  }

  throw new HttpError(404, 'NOT_FOUND', 'no such route');
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const cors = corsHeaders(env, request);
    if (request.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: cors });
    const pool = makePool(env.HYPERDRIVE.connectionString);
    try {
      return withHeaders(await route(request, env, pool), cors);
    } catch (error) {
      if (error instanceof HttpError)
        return withHeaders(errorResponse(error), cors);
      console.error('auth worker error', error);
      return withHeaders(
        errorResponse(new HttpError(500, 'INTERNAL', 'something went wrong')),
        cors
      );
    } finally {
      ctx.waitUntil(pool.end());
    }
  },
} satisfies ExportedHandler<Env>;
