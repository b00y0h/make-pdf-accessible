// Postgres access through Hyperdrive (ADR-0006, ADR-0013). Every statement runs inside a
// transaction that first sets `app.tenant_id`, which the row-level security policies read
// (services/db): without it a query sees no rows and every insert fails.
import { Client } from 'pg';
import { currentActor } from './actor.ts';
import type { Env } from './env.ts';

export interface Tx {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<R[]>;
}

export async function withTenant<T>(
  env: Env,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>
): Promise<T> {
  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
  });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
    // The audit trigger's actor (actor.ts); unset outside a request.
    const actor = currentActor();
    if (actor) {
      await client.query("SELECT set_config('app.actor', $1, true)", [actor]);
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
    await client.end().catch(() => undefined);
  }
}

/**
 * A transaction for a lookup made before the tenant is known, such as finding an API key by
 * its hash. Only the named settings are set; the matching policies (services/db) show just
 * the rows those settings identify.
 */
export async function withLookup<T>(
  env: Env,
  settings: Record<string, string>,
  fn: (tx: Tx) => Promise<T>
): Promise<T> {
  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
  });
  await client.connect();
  try {
    await client.query('BEGIN');
    for (const [name, value] of Object.entries(settings)) {
      await client.query('SELECT set_config($1, $2, true)', [name, value]);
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
    await client.end().catch(() => undefined);
  }
}
