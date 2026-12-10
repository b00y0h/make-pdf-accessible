/**
 * Who is signed in to the dashboard, as the auth Worker (workers/auth) says.
 *
 * The dashboard keeps no accounts or sessions of its own. People sign in on
 * the auth Worker's /sign-in page, which sets the session cookie; the
 * dashboard passes that cookie to the Worker's GET /v1/session and trusts the
 * answer. Tenants and roles come from our own tables through that answer,
 * never from anything the browser sends.
 *
 * Locally every service runs on localhost, and cookies ignore the port, so
 * the cookie the auth Worker sets on localhost:8788 reaches localhost:3001.
 * Deployed, the dashboard and the sign-in origin must share a parent domain
 * and the auth Worker must set COOKIE_DOMAIN to it.
 *
 * Works in the Edge runtime (middleware) and in Node route handlers.
 */

export type TenantRole = 'owner' | 'admin' | 'member' | 'billing' | string;

export interface Membership {
  tenantId: string;
  slug: string;
  name: string;
  role: TenantRole;
}

export interface DashboardSession {
  user: {
    /** Our own users.id, not the auth library's id. */
    id: string;
    email: string;
    name: string | null;
    /**
     * 'admin' for the operators named in DASHBOARD_ADMIN_EMAILS (the
     * platform admin screens: costs, all users). Tenant roles are in
     * `active.role`, and an owner of a tenant is not a platform admin.
     */
    role: 'admin' | 'user';
  };
  memberships: Membership[];
  active: { tenantId: string; role: TenantRole; permissions: string[] } | null;
  expiresAt: string | null;
}

const trimSlash = (url: string) => url.replace(/\/+$/, '');

/** Where the dashboard's server asks who is signed in. */
export function authServiceUrl(): string {
  return trimSlash(process.env.AUTH_URL || 'http://localhost:8788');
}

/** The origin people's browsers sign in on. */
export function signInOrigin(): string {
  return trimSlash(
    process.env.NEXT_PUBLIC_SIGN_IN_URL ||
      process.env.AUTH_URL ||
      'http://localhost:8788'
  );
}

/** The dashboard's own public origin, for return addresses. */
export function dashboardOrigin(): string {
  if (typeof window !== 'undefined') return window.location.origin;
  return trimSlash(process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3001');
}

/**
 * The sign-in page, coming back to `returnTo` afterwards. The auth Worker
 * only returns to origins in its TRUSTED_ORIGINS, so the dashboard's origin
 * must be listed there.
 */
export function signInPageUrl(
  returnTo: string,
  opts: { signUp?: boolean } = {}
): string {
  const url = new URL('/sign-in', signInOrigin());
  url.searchParams.set('redirect', new URL(returnTo, dashboardOrigin()).href);
  if (opts.signUp) url.searchParams.set('mode', 'signup');
  return url.href;
}

/**
 * The auth Worker's account page: name, password, two-step sign-in and where
 * the person is signed in. The dashboard has no copy of those settings.
 */
export function accountPageUrl(): string {
  return new URL('/account', signInOrigin()).href;
}

/** Lower-cased e-mail addresses of the platform's operators. */
export function platformAdminEmails(
  value = process.env.DASHBOARD_ADMIN_EMAILS
): string[] {
  return (value || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

interface SessionAnswer {
  user?: { id?: string; email?: string; name?: string | null };
  memberships?: Membership[];
  active?: DashboardSession['active'];
  expiresAt?: string | null;
}

/** Turns the auth Worker's answer into the dashboard's session. */
export function toDashboardSession(
  answer: SessionAnswer,
  admins: string[] = platformAdminEmails()
): DashboardSession | null {
  const user = answer.user;
  if (!user?.id || !user.email) return null;
  return {
    user: {
      id: user.id,
      email: user.email,
      name: user.name ?? null,
      role: admins.includes(user.email.toLowerCase()) ? 'admin' : 'user',
    },
    memberships: answer.memberships ?? [],
    active: answer.active ?? null,
    expiresAt: answer.expiresAt ?? null,
  };
}

/**
 * The signed-in person behind these request headers, or null when nobody is
 * signed in. Only the cookie is passed on, so the active tenant is the
 * person's first one (owned first); routes that act for a chosen tenant go
 * through the pipeline Worker, which checks X-Tenant-Id itself. Throws when
 * the auth Worker can't be reached or fails, so callers don't mistake an
 * outage for a signed-out visitor.
 */
export async function sessionFromHeaders(
  headers: Pick<Headers, 'get'>,
  fetcher: typeof fetch = fetch
): Promise<DashboardSession | null> {
  const cookie = headers.get('cookie');
  if (!cookie) return null;
  const response = await fetcher(`${authServiceUrl()}/v1/session`, {
    headers: { cookie, accept: 'application/json' },
    cache: 'no-store',
  });
  if (response.status === 401) return null;
  if (!response.ok) {
    throw new Error(`auth service answered ${response.status}`);
  }
  return toDashboardSession((await response.json()) as SessionAnswer);
}
