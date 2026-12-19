// Postgres through Hyperdrive, as `auth_rw`. BetterAuth reads and writes the `auth` schema
// through the same pool. Everything in `public` is under row-level security, so each of our
// own queries runs in a transaction that first sets the context its policies read
// (services/db 0001 and 0005): without it a query sees no rows and every insert fails.
import pg from 'pg';

export interface Context {
  tenantId?: string;
  userId?: string;
  /** user_identities sign-in lookup. */
  identityProvider?: string;
  identitySubject?: string;
  /** tenant_domains lookup by an e-mail's domain, before any tenant is known. */
  lookupDomain?: string;
  /** sso_connections lookup from an SSO callback. */
  ssoProviderId?: string;
  /** billing_accounts lookup by the Checkout Session a buyer paid in (services/db 0012). */
  claimToken?: string;
  inviteToken?: string;
  /** 'on' for a checked platform operator (admin.ts; services/db 0026). */
  platformAdmin?: 'on';
  /** free_crawls lookup by the address someone proved with a sign-in link (services/db 0029). */
  claimEmail?: string;
}

const SETTINGS: Record<keyof Context, string> = {
  tenantId: 'app.tenant_id',
  userId: 'app.user_id',
  identityProvider: 'app.identity_provider',
  identitySubject: 'app.identity_subject',
  lookupDomain: 'app.lookup_domain',
  ssoProviderId: 'app.sso_provider_id',
  claimToken: 'app.claim_token',
  inviteToken: 'app.invite_token',
  platformAdmin: 'app.platform_admin',
  claimEmail: 'app.claim_email',
};

export interface Tx {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<R[]>;
}

/** One pool per request: Hyperdrive pools the real connections. */
export function makePool(connectionString: string): pg.Pool {
  // Several clients at once: BetterAuth holds one for its own transaction while a hook
  // (provisioning, policy checks) uses another.
  return new pg.Pool({ connectionString, max: 4 });
}

export async function withContext<T>(
  pool: pg.Pool,
  context: Context,
  fn: (tx: Tx) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [key, name] of Object.entries(SETTINGS) as [
      keyof Context,
      string,
    ][]) {
      const value = context[key];
      if (value !== undefined) {
        await client.query('SELECT set_config($1, $2, true)', [name, value]);
      }
    }
    const tx: Tx = {
      async query<R extends Record<string, unknown>>(
        text: string,
        values?: unknown[]
      ) {
        const result = await client.query(text, values);
        return result.rows as R[];
      },
    };
    const value = await fn(tx);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
