// The auth Worker (workers/auth; ADR-0007), once per environment: sign-in, sessions and
// per-tenant SSO (SAML 2.0 and OIDC) with BetterAuth, beside the pipeline Worker, which reaches
// it over the AUTH service binding to check a session.
//
//   Worker      <prefix>-auth, on workers.dev in nonprod (no custom domain yet)
//   Hyperdrive  the environment's Neon branch as auth_rw (the `auth` schema; RLS on the rest)
//   Random      BETTER_AUTH_SECRET, which signs session cookies; minted once and kept in
//               Alchemy's state, so redeploys keep everyone signed in
//
// DATABASE_AUTH_URL comes from `mpa-db app-env` (services/db), which derives the auth_rw
// password from DATABASE_MIGRATOR_URL; `mpa-db deploy` sets it on the role.
//
// Not yet here: the SAML service provider's signing key (SAML_SP_PRIVATE_KEY and
// SAML_SP_CERTIFICATE). Without it the Worker sends unsigned AuthnRequests, which identity
// providers that don't ask for signed requests (Entra's default) accept.
import { fileURLToPath } from 'node:url';
import * as Cloudflare from '@alchemy.run/cloudflare';
import { Random } from 'alchemy/Random';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import {
  awsSliceNames,
  domainsFor,
  type EnvironmentConfig,
  namePrefix,
  ROOT_DOMAIN,
  samlSpSecrets,
} from '../config.ts';
import { COMPATIBILITY_DATE } from './marketing.ts';
import { hyperdriveOrigin, pipelinePublicUrl } from './pipeline.ts';

const repoPath = (relative: string) =>
  fileURLToPath(new URL(`../../../../${relative}`, import.meta.url));

const OFFLINE_AUTH_URL =
  'postgresql://auth_rw:offline-plan@db.invalid:5432/mpa';

/** DATABASE_AUTH_URL from the environment (see the header). */
export const authDatabaseUrlFromEnv = (
  environment: Record<string, string | undefined> = process.env
): string => {
  const url = environment.DATABASE_AUTH_URL?.trim();
  if (url) return url;
  if (environment.MPA_AWS_ENDPOINT) return OFFLINE_AUTH_URL;
  throw new Error(
    'DATABASE_AUTH_URL is not set: run `mpa-db app-env` first (services/db; the ' +
      'infrastructure workflow does) or export it'
  );
};

/**
 * The public origin of sign-in: the pipeline Worker's, which forwards the auth paths to this
 * Worker (workers/pipeline/src/authproxy.ts). Two workers.dev hosts cannot share a cookie
 * (workers.dev is a public suffix), and the connect page and billing claim need the session
 * on the app's origin. None yet on prod, which has no workers.dev URL.
 */
export const authPublicUrl = (env: EnvironmentConfig): string =>
  pipelinePublicUrl(env);

/**
 * Where the session cookie is shared: in prod, every host under the root domain, so the
 * dashboard (dashboard.makepdfaccessible.com) sees the session made on the app host. Nonprod
 * hosts are on workers.dev, a public suffix, where no cookie can be shared.
 */
export const cookieDomain = (env: EnvironmentConfig): string | undefined =>
  env.account === 'prod' ? ROOT_DOMAIN : undefined;

/** Origins sign-in may return to: the app host, and in prod the dashboard. */
export const authTrustedOrigins = (env: EnvironmentConfig): string[] => [
  pipelinePublicUrl(env),
  ...(env.account === 'prod' ? [`https://${domainsFor(env).dashboard}`] : []),
];

/** Plain settings of the Worker (workers/auth/src/env.ts). */
export const authVars = (env: EnvironmentConfig, trustedOrigins: string[]) => ({
  ENVIRONMENT: env.name,
  AUTH_BASE_URL: authPublicUrl(env),
  TRUSTED_ORIGINS: trustedOrigins.filter(Boolean).join(','),
  ...(cookieDomain(env) ? { COOKIE_DOMAIN: cookieDomain(env) } : {}),
  // Where the invitation page sends people once they join: in nonprod the dashboard is
  // served under the app host at /dashboard, the page's default.
  ...(env.account === 'prod'
    ? { DASHBOARD_URL: `https://${domainsFor(env).dashboard}` }
    : {}),
  // Deployed stages fetch identity providers on public addresses only, and verify every
  // domain through DNS.
  TRUSTED_IDP_ORIGINS: '',
  LOCAL_VERIFIED_DOMAINS: '',
  ...platformAdminVars(),
  // System tenants' own keys are named under this prefix (platform/kms.ts).
  DATA_KEY_ALIAS_PREFIX: awsSliceNames(env).dataKeyAliasPrefix,
});

/**
 * The platform's operators (workers/auth admin.ts): PLATFORM_ADMIN_EMAILS is a GitHub
 * environment variable on <env>-infrastructure, read at deploy time so no address is kept in
 * the repository. Unset, nobody can use the admin routes.
 */
export const platformAdminVars = (
  environment: Record<string, string | undefined> = process.env
): { PLATFORM_ADMIN_EMAILS?: string } => {
  const emails = (environment.PLATFORM_ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes('@'));
  return emails.length ? { PLATFORM_ADMIN_EMAILS: emails.join(',') } : {};
};

/** The SAML SP key and certificate, bound from the Secrets Store (workers/auth env.ts). */
export const samlSpBindings = (env: EnvironmentConfig) => {
  const { storeId, keySecret, certSecret } = samlSpSecrets(env);
  return {
    SAML_SP_PRIVATE_KEY: Cloudflare.SecretsStore.Secret.lookup({
      storeId,
      name: keySecret,
    }),
    SAML_SP_CERTIFICATE: Cloudflare.SecretsStore.Secret.lookup({
      storeId,
      name: certSecret,
    }),
  };
};

export const AuthWorker = (
  env: EnvironmentConfig,
  databaseUrl: string,
  trustedOrigins: string[]
) =>
  Effect.gen(function* () {
    const prefix = namePrefix(env);
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connection('AuthDatabase', {
      name: `${prefix}-auth-db`,
      // No query cache: Hyperdrive caches reads for 60 s by default, so a row read just before
      // it was written (a TOTP secret, a job's status, a session) would read as missing.
      caching: { disabled: true },
      origin: (() => {
        const origin = hyperdriveOrigin(databaseUrl);
        return { ...origin, password: Redacted.make(origin.password) };
      })(),
    });
    const secret = yield* Random('BetterAuthSecret', { bytes: 32 });
    const worker = yield* Cloudflare.Worker('Auth', {
      name: `${prefix}-auth`,
      main: repoPath('workers/auth/src/index.ts'),
      compatibility: { date: COMPATIBILITY_DATE, flags: ['nodejs_compat'] },
      env: {
        HYPERDRIVE: hyperdrive,
        BETTER_AUTH_SECRET: secret.text,
        ...authVars(env, trustedOrigins),
        ...samlSpBindings(env),
        // Sign-in links (workers/auth emaillink.ts) and team invitations (invitations.ts) by
        // e-mail: only where a sending domain exists. Elsewhere a sign-in link is only logged,
        // and the members page shows an invitation's link to pass on by hand.
        ...(env.customerEmail
          ? {
              EMAIL: yield* Cloudflare.Email.SendEmail('AuthEmail'),
              EMAIL_FROM: env.customerEmail.from,
            }
          : {}),
      },
      workersDev: env.account !== 'prod',
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true },
      },
    });
    return { worker, hyperdrive };
  });
