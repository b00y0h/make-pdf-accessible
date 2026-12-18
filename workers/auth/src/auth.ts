// BetterAuth, configured per request (ADR-0007): email and password, per-tenant SAML 2.0 and
// OIDC through the SSO plugin, and bearer session tokens for API clients. Tenants, roles,
// domains and SSO policy are ours (identity.ts); BetterAuth only proves who someone is.
import { sso } from '@better-auth/sso';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { bearer, magicLink, twoFactor } from 'better-auth/plugins';
import type pg from 'pg';
import { emailDomain } from './domains.ts';
import { LINK_MINUTES, claimByEmail, sendLink } from './emaillink.ts';
import { type Env, isLocal, list, secretOf } from './env.ts';
import {
  connectionFor,
  createPersonalTenant,
  ensureAppUser,
  hasMemberships,
  joinThroughSso,
  providerMayAssert,
  routeForDomain,
} from './identity.ts';

export const BASE_PATH = '/api/auth';

/**
 * SSO provider management goes through our own routes (tenants.ts), which check the caller's
 * role in `memberships` and keep `sso_connections` in step. The plugin's own management
 * endpoints know nothing of our tenants, so they are switched off; our routes call them
 * server-side through `auth.api`.
 */
export const DISABLED_PATHS = [
  '/sso/register',
  '/sso/update-provider',
  '/sso/delete-provider',
  '/sso/providers',
  '/sso/get-provider',
  '/sso/request-domain-verification',
  '/sso/verify-domain',
];

const SSO_PATH = /^\/sso\/(callback|saml2\/sp\/acs)\b/;

/** True when this request is an SSO sign-in (OIDC callback or SAML ACS). */
export const isSsoPath = (path: string | undefined): boolean =>
  Boolean(path && SSO_PATH.test(path));

/** Paths where a password or social login creates a session for an existing user. */
const PASSWORD_PATHS = new Set(['/sign-in/email', '/sign-up/email']);

/** Where an e-mailed sign-in link creates the session (emaillink.ts). */
export const LINK_VERIFY_PATH = '/magic-link/verify';

/** Paths that create a session without SSO, which an SSO-only organization refuses. */
const NON_SSO_SESSION_PATHS = new Set([...PASSWORD_PATHS, LINK_VERIFY_PATH]);

async function ssoRequiredFor(pool: pg.Pool, email: string): Promise<boolean> {
  const domain = emailDomain(email);
  if (!domain) return false;
  const route = await routeForDomain(pool, domain);
  return Boolean(route?.ssoRequired);
}

const ssoRequired = () =>
  new APIError('FORBIDDEN', {
    code: 'SSO_REQUIRED',
    message:
      'Your organization requires single sign-on. Sign in with your organization.',
  });

export function createAuth(env: Env, pool: pg.Pool) {
  const local = isLocal(env);
  return betterAuth({
    appName: 'Make PDF Accessible',
    baseURL: env.AUTH_BASE_URL,
    basePath: BASE_PATH,
    secret: secretOf(env),
    database: pool,
    telemetry: { enabled: false },
    trustedOrigins: [
      ...list(env.TRUSTED_ORIGINS),
      ...(local ? list(env.TRUSTED_IDP_ORIGINS) : []),
    ],
    disabledPaths: DISABLED_PATHS,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      // No mail is sent yet; deployed stages need it before self-service sign-up opens.
      requireEmailVerification: false,
    },
    session: {
      // Short enough that removing someone's membership, or their account at the campus,
      // takes effect within a day even without SCIM (research item 7).
      expiresIn: 60 * 60 * 24,
      updateAge: 60 * 60,
    },
    advanced: {
      database: { generateId: () => crypto.randomUUID() },
      useSecureCookies: !local,
      ...(env.COOKIE_DOMAIN
        ? {
            crossSubDomainCookies: { enabled: true, domain: env.COOKIE_DOMAIN },
          }
        : {}),
    },
    user: {
      // Password and social sign-up for an address at a domain whose tenant requires SSO is
      // refused; SSO sign-in is checked against the provider's verified domains instead.
      async validateUserInfo({ user, source }) {
        const email = typeof user.email === 'string' ? user.email : '';
        if (source.method === 'sso-saml' || source.method === 'sso-oidc') {
          const providerId = source.sso?.providerId;
          if (
            !providerId ||
            !(await providerMayAssert(pool, providerId, email))
          ) {
            return {
              error: 'email_domain_not_verified',
              message:
                "This address is not at one of your organization's verified domains.",
            };
          }
          return;
        }
        if (email && (await ssoRequiredFor(pool, email))) {
          return {
            error: 'sso_required',
            message: 'Your organization requires single sign-on.',
          };
        }
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Everyone gets a `users` row and link. Someone who signs up on their own also gets
          // a workspace; someone who arrives through SSO joins their campus instead.
          async after(user, context) {
            const userId = await ensureAppUser(pool, user);
            // A sign-in link proved the address: the crawls waiting for it become theirs,
            // and they need no empty workspace of their own.
            if (context?.path === LINK_VERIFY_PATH) {
              const claimed = await claimByEmail(pool, userId, user.email);
              if (claimed.length) return;
            }
            if (!isSsoPath(context?.path)) {
              if (!(await hasMemberships(pool, userId))) {
                await createPersonalTenant(pool, userId, user);
              }
            }
          },
        },
      },
      session: {
        create: {
          // Returning password sign-ins are not re-validated by validateUserInfo.
          async before(session, context) {
            if (!context?.path || !NON_SSO_SESSION_PATHS.has(context.path))
              return;
            const user = await context.context.internalAdapter.findUserById(
              session.userId
            );
            if (user && (await ssoRequiredFor(pool, user.email)))
              throw ssoRequired();
          },
          // Someone who already had an account and signs in with a link: crawls recorded
          // for their address since (an operator's prospect crawl) become theirs too.
          async after(session, context) {
            if (context?.path !== LINK_VERIFY_PATH) return;
            const user = await context.context.internalAdapter.findUserById(
              session.userId
            );
            if (!user?.emailVerified) return;
            const userId = await ensureAppUser(pool, user);
            await claimByEmail(pool, userId, user.email);
          },
        },
      },
    },
    hooks: {
      // Fail fast with a clear error before checking a password, for addresses that must use
      // SSO.
      before: createAuthMiddleware(async (ctx) => {
        if (!PASSWORD_PATHS.has(ctx.path)) return;
        const email = (ctx.body as { email?: unknown } | undefined)?.email;
        if (typeof email === 'string' && (await ssoRequiredFor(pool, email))) {
          throw ssoRequired();
        }
      }),
    },
    plugins: [
      bearer(),
      // Two-step sign-in with an authenticator app (TOTP) and one-time backup codes. Owners,
      // admins and billing staff who sign in with a password must turn it on (identity.ts
      // mfaState); the account page enrols them.
      twoFactor({ issuer: 'Make PDF Accessible' }),
      // A sign-in link by e-mail, for the people whose site we crawled before they had an
      // account (emaillink.ts decides who gets one; it answers the same either way).
      magicLink({
        expiresIn: LINK_MINUTES * 60,
        storeToken: 'hashed',
        async sendMagicLink({ email, url }) {
          await sendLink(env, pool, email, url);
        },
      }),
      sso({
        // Limited per tenant by our routes; the plugin counts per registering user.
        providersLimit: 1000,
        organizationProvisioning: { disabled: true },
        // Runs inside BetterAuth's sign-in transaction, after the assertion or ID token has
        // been verified. The provider's tenant must own the address's domain; then an
        // existing person with that address is the same person (the campus controls the
        // mailbox), so their account is linked rather than refused.
        async resolveUser(input, { database }) {
          const email = input.providerUser.email.toLowerCase();
          if (!(await providerMayAssert(pool, input.providerId, email))) {
            return {
              action: 'reject',
              code: 'EMAIL_DOMAIN_NOT_VERIFIED',
              message:
                "This address is not at one of your organization's verified domains.",
            };
          }
          const account = await database.findOne<{ userId: string }>({
            model: 'account',
            where: [
              { field: 'providerId', value: input.providerId },
              { field: 'accountId', value: input.accountKey.accountId },
            ],
          });
          if (account) return { action: 'continue' };
          const existing = await database.findOne<{ id: string }>({
            model: 'user',
            where: [{ field: 'email', value: email }],
          });
          if (existing)
            return { action: 'link', userId: existing.id, profile: 'preserve' };
          return { action: 'continue' };
        },
        provisionUserOnEveryLogin: true,
        async provisionUser({ user, provider }) {
          const connection = await connectionFor(pool, provider.providerId);
          if (!connection?.enabled) return;
          const userId = await ensureAppUser(pool, user);
          await joinThroughSso(pool, userId, connection);
        },
        saml: {
          enableInResponseToValidation: true,
          // Unsolicited responses are a known attack vector (SAML2Int); campuses start
          // sign-in from our page, which sends an AuthnRequest.
          allowIdpInitiated: false,
          requireTimestamps: true,
          clockSkew: 2 * 60 * 1000,
          algorithms: { onDeprecated: 'reject' },
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
