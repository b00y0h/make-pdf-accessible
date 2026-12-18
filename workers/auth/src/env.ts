// Bindings and settings of the auth Worker (wrangler.jsonc locally; Alchemy in deployed stages).

export interface Env {
  /** Postgres as `auth_rw` (search_path auth, public). */
  HYPERDRIVE: Hyperdrive;
  /** `local`, `dev`, `staging` or `prod`. */
  ENVIRONMENT: string;
  /** Public URL of this Worker, e.g. https://auth.makepdfaccessible.com. */
  AUTH_BASE_URL: string;
  /** Comma-separated origins of our own apps (console, dashboard). */
  TRUSTED_ORIGINS?: string;
  /** Comma-separated identity provider origins on private addresses (local Keycloak). */
  TRUSTED_IDP_ORIGINS?: string;
  /** Local only: comma-separated test domains treated as verified without DNS. */
  LOCAL_VERIFIED_DOMAINS?: string;
  /** Parent domain for the session cookie in deployed stages, e.g. makepdfaccessible.com. */
  COOKIE_DOMAIN?: string;
  BETTER_AUTH_SECRET: string;
  /**
   * Comma-separated addresses of the platform's operators: the admin routes (admin.ts) and
   * the dashboard's admin screens. Set per stage at deploy time, not in the repository.
   */
  PLATFORM_ADMIN_EMAILS?: string;
  /** The dashboard's address, where the invitation page sends people once they join. */
  DASHBOARD_URL?: string;
  /** Prefix of the KMS data key aliases; a System tenant's own key is `<prefix>tenant-<id>`. */
  DATA_KEY_ALIAS_PREFIX?: string;
  /**
   * Our SAML service provider's signing key and certificate (PEM), one pair per stage. We
   * sign every AuthnRequest with it and publish the certificate in our SP metadata. Locally
   * scripts/local/start.sh generates a pair into .dev.vars; deployed stages bind them from
   * the Secrets Store (infra/alchemy/scripts/saml-sp-key.sh creates them).
   */
  /**
   * Sign-in links by e-mail (emaillink.ts), through Cloudflare Email Sending, from EMAIL_FROM
   * (infra config `customerEmail`). Where it is not bound, a link is only logged, and only
   * locally with its address.
   */
  EMAIL?: SendEmail;
  EMAIL_FROM?: string;
  SAML_SP_PRIVATE_KEY?: string | SecretsStoreSecret;
  SAML_SP_CERTIFICATE?: string | SecretsStoreSecret;
}

/** A setting's text, whether a plain var or secret (local) or a Secrets Store binding. */
export async function secretText(
  value: string | SecretsStoreSecret | undefined
): Promise<string | undefined> {
  if (value === undefined || typeof value === 'string')
    return value || undefined;
  return (await value.get()) || undefined;
}

export const isLocal = (env: Env): boolean => env.ENVIRONMENT === 'local';

export const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

export function secretOf(env: Env): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be set to at least 32 characters');
  }
  if (!isLocal(env) && secret.startsWith('local-only-')) {
    throw new Error('BETTER_AUTH_SECRET is the local development value');
  }
  return secret;
}
