// Sign-in on the app's own origin. The auth Worker (workers/auth) serves the sign-in pages and
// BetterAuth's API; this Worker forwards those paths to it over the AUTH service binding, so
// the session cookie is set on this origin and the connect page (connect.ts), the billing
// claim and the console see it.
//
// Two Workers on workers.dev cannot share a cookie (workers.dev is a public suffix), so in
// nonprod sign-in has to live under the pipeline Worker's host. On a custom domain the same
// forwarding keeps one origin for the whole app.
//
// Forwarded: BetterAuth (/api/auth/*), the sign-in, account and claim pages (billing and
// free crawl), the e-mailed sign-in link's page, the invitation page, the session and
// discovery calls those pages make, both claims, the invitation accept call, the tenant and
// SSO admin API, and the platform operators' user admin (/v1/admin/*).
import type { Env } from './env.ts';

const EXACT = new Set([
  '/sign-in',
  '/sign-in/link',
  '/account',
  '/billing/claim',
  '/invite',
  '/free-crawl/claim',
  '/v1/session',
  '/v1/sign-in/discover',
  '/v1/billing/claim',
  '/v1/free-crawl/claim',
  '/v1/invitations/accept',
  '/v1/tenants',
]);
const PREFIXES = ['/api/auth/', '/v1/tenants/', '/v1/admin/'];

/** True for a path the auth Worker serves (and only when it is bound). */
export const isAuthPath = (pathname: string): boolean =>
  EXACT.has(pathname) ||
  pathname === '/api/auth' ||
  PREFIXES.some((prefix) => pathname.startsWith(prefix));

/** Forward the request unchanged: same URL, method, headers and body. */
export async function forwardToAuth(
  request: Request,
  env: Env
): Promise<Response> {
  if (!env.AUTH) {
    return new Response(
      JSON.stringify({
        error_code: 'AUTH_UNAVAILABLE',
        message: 'sign-in is not set up here',
      }),
      { status: 503, headers: { 'content-type': 'application/json' } }
    );
  }
  return env.AUTH.fetch(new Request(request.url, request));
}
