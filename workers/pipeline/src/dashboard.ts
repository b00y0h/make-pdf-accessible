// The customer dashboard on this Worker's origin. The dashboard (dashboard/, Next.js on
// OpenNext) is a Worker of its own, bound here as DASHBOARD outside production
// (infra/alchemy src/platform/dashboard.ts). Every path this Worker does not serve goes to it
// unchanged, so the dashboard's pages, its /_next assets and its /api routes share the origin
// where people sign in and its host-only session cookie (authproxy.ts).
import type { Env } from './env.ts';

/** True when the dashboard is bound and the path is not part of the API. */
export const isDashboardPath = (pathname: string, env: Env): boolean =>
  Boolean(env.DASHBOARD) && pathname !== '/v1' && !pathname.startsWith('/v1/');

/** Forward the request unchanged: same URL, method, headers and body. */
export const forwardToDashboard = (
  request: Request,
  env: Env
): Promise<Response> =>
  (env.DASHBOARD as Fetcher).fetch(new Request(request.url, request));
