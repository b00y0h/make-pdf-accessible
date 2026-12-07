// The bridge between BetterAuth's users (schema `auth`) and ours (schema `public`).
//
// A BetterAuth user is linked to a `users` row through `user_identities` (provider
// `betterauth`, subject = BetterAuth user id), the convention the API already uses
// (services/api/app/tenancy.py), so both sides find the same person. Who belongs to which
// tenant, and with which role, is only ever read from `memberships`.
import type pg from 'pg';
import { type Tx, withContext } from './db.ts';
import { emailDomain } from './domains.ts';
import { type Permission, type Role, isRole, permissionsOf } from './roles.ts';

export const PROVIDER = 'betterauth';

export interface BaUser {
  id: string;
  email: string;
  name?: string | null;
}

const UNIQUE_VIOLATION = '23505';
const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: string })?.code === UNIQUE_VIOLATION;

export async function appUserId(
  pool: pg.Pool,
  baUserId: string
): Promise<string | null> {
  const rows = await withContext(
    pool,
    { identityProvider: PROVIDER, identitySubject: baUserId },
    (tx) =>
      tx.query<{ user_id: string }>(
        'SELECT user_id FROM user_identities WHERE provider = $1 AND subject = $2',
        [PROVIDER, baUserId]
      )
  );
  return rows[0]?.user_id ?? null;
}

/** Our user id for a BetterAuth user, creating the `users` row and link on first sight. */
export async function ensureAppUser(
  pool: pg.Pool,
  user: BaUser
): Promise<string> {
  const existing = await appUserId(pool, user.id);
  if (existing) return existing;
  const userId = crypto.randomUUID();
  try {
    await withContext(pool, { userId }, async (tx) => {
      await tx.query('SAVEPOINT email');
      try {
        await tx.query(
          'INSERT INTO users (id, email, name) VALUES ($1, $2, $3)',
          [userId, user.email, user.name || null]
        );
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // The address belongs to a user this caller cannot see (created by another path).
        // Keep the accounts apart rather than merge on an unverified match.
        await tx.query('ROLLBACK TO SAVEPOINT email');
        await tx.query(
          'INSERT INTO users (id, email, name) VALUES ($1, $2, $3)',
          [userId, `${user.id}@${PROVIDER}.invalid`, user.name || null]
        );
      }
      await tx.query(
        'INSERT INTO user_identities (user_id, provider, subject) VALUES ($1, $2, $3)',
        [userId, PROVIDER, user.id]
      );
    });
    return userId;
  } catch (error) {
    // A concurrent request linked this BetterAuth user first.
    if (!isUniqueViolation(error)) throw error;
    const raced = await appUserId(pool, user.id);
    if (!raced) throw error;
    return raced;
  }
}

function slugFor(email: string): string {
  const local = (email.split('@')[0] ?? '').toLowerCase();
  const base =
    local
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'user';
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
  return `${base.length < 2 ? `${base}x` : base}-${suffix}`;
}

/** A workspace of one's own: what a person who signs up without SSO starts with. */
export async function createPersonalTenant(
  pool: pg.Pool,
  userId: string,
  user: BaUser
): Promise<string> {
  const tenantId = crypto.randomUUID();
  await withContext(pool, { tenantId, userId }, async (tx) => {
    await tx.query(
      "INSERT INTO tenants (id, slug, name, plan, status) VALUES ($1, $2, $3, 'free', 'trial')",
      [tenantId, slugFor(user.email), user.name || user.email || 'My workspace']
    );
    await tx.query(
      "INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, 'owner')",
      [userId, tenantId]
    );
  });
  return tenantId;
}

export async function createTenant(
  pool: pg.Pool,
  userId: string,
  input: { slug: string; name: string; kind: string }
): Promise<string> {
  const tenantId = crypto.randomUUID();
  await withContext(pool, { tenantId, userId }, async (tx) => {
    await tx.query(
      "INSERT INTO tenants (id, slug, name, kind, plan, status) VALUES ($1, $2, $3, $4, 'free', 'trial')",
      [tenantId, input.slug, input.name, input.kind]
    );
    await tx.query(
      "INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, 'owner')",
      [userId, tenantId]
    );
  });
  return tenantId;
}

export async function hasMemberships(
  pool: pg.Pool,
  userId: string
): Promise<boolean> {
  const rows = await withContext(pool, { userId }, (tx) =>
    tx.query('SELECT 1 FROM memberships WHERE user_id = $1 LIMIT 1', [userId])
  );
  return rows.length > 0;
}

export interface Connection {
  id: string;
  tenantId: string;
  providerId: string;
  protocol: 'saml' | 'oidc';
  enabled: boolean;
  jitRole: Role;
}

export async function connectionFor(
  pool: pg.Pool,
  providerId: string
): Promise<Connection | null> {
  const rows = await withContext(pool, { ssoProviderId: providerId }, (tx) =>
    tx.query<{
      id: string;
      tenant_id: string;
      provider_id: string;
      protocol: 'saml' | 'oidc';
      enabled: boolean;
      jit_role: string;
    }>(
      'SELECT id, tenant_id, provider_id, protocol, enabled, jit_role FROM sso_connections WHERE provider_id = $1',
      [providerId]
    )
  );
  const row = rows[0];
  if (!row || !isRole(row.jit_role)) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    providerId: row.provider_id,
    protocol: row.protocol,
    enabled: row.enabled,
    jitRole: row.jit_role,
  };
}

/**
 * Whether an identity provider may vouch for this address: the provider's tenant must have
 * verified the address's domain. Without this, any tenant's IdP could assert anyone's e-mail.
 */
export async function providerMayAssert(
  pool: pg.Pool,
  providerId: string,
  email: string
): Promise<boolean> {
  const domain = emailDomain(email);
  if (!domain) return false;
  const rows = await withContext(
    pool,
    { ssoProviderId: providerId, lookupDomain: domain },
    (tx) =>
      tx.query(
        `SELECT 1 FROM sso_connections c
           JOIN tenant_domains d ON d.tenant_id = c.tenant_id
          WHERE c.provider_id = $1 AND c.enabled
            AND d.domain = $2 AND d.verified_at IS NOT NULL`,
        [providerId, domain]
      )
  );
  return rows.length > 0;
}

/** First SSO sign-in joins the provider's tenant with the connection's role. */
export async function joinThroughSso(
  pool: pg.Pool,
  userId: string,
  connection: Connection
): Promise<void> {
  await withContext(pool, { tenantId: connection.tenantId, userId }, (tx) =>
    tx.query(
      'INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [userId, connection.tenantId, connection.jitRole]
    )
  );
}

export interface DomainRoute {
  domain: string;
  tenantId: string;
  tenantName: string;
  ssoRequired: boolean;
  /** The SSO connection this domain signs in through, when one is set and enabled. */
  providerId: string | null;
}

/** Identifier-first sign-in: where an address at this domain should sign in. */
export async function routeForDomain(
  pool: pg.Pool,
  domain: string
): Promise<DomainRoute | null> {
  const rows = await withContext(pool, { lookupDomain: domain }, (tx) =>
    tx.query<{
      tenant_id: string;
      name: string;
      sso_required: boolean;
      provider_id: string | null;
      enabled: boolean | null;
    }>(
      `SELECT d.tenant_id, t.name, t.sso_required, c.provider_id, c.enabled
         FROM tenant_domains d
         JOIN tenants t ON t.id = d.tenant_id
         LEFT JOIN sso_connections c ON c.id = d.sso_connection_id
        WHERE d.domain = $1 AND d.verified_at IS NOT NULL`,
      [domain]
    )
  );
  const row = rows[0];
  if (!row) return null;
  return {
    domain,
    tenantId: row.tenant_id,
    tenantName: row.name,
    ssoRequired: row.sso_required,
    providerId: row.enabled ? row.provider_id : null,
  };
}

export interface Membership {
  tenantId: string;
  slug: string;
  name: string;
  role: Role;
}

export async function membershipsOf(
  pool: pg.Pool,
  userId: string
): Promise<Membership[]> {
  const rows = await withContext(pool, { userId }, (tx) =>
    tx.query<{ tenant_id: string; slug: string; name: string; role: string }>(
      `SELECT m.tenant_id, t.slug, t.name, m.role
         FROM memberships m JOIN tenants t ON t.id = m.tenant_id
        WHERE m.user_id = $1 AND t.status <> 'deleted'
        ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, m.created_at`,
      [userId]
    )
  );
  return rows
    .filter((r) => isRole(r.role))
    .map((r) => ({
      tenantId: r.tenant_id,
      slug: r.slug,
      name: r.name,
      role: r.role as Role,
    }));
}

export interface SessionContext {
  user: { id: string; authUserId: string; email: string; name: string | null };
  memberships: Membership[];
  /** The tenant this request acts for: the one asked for, else the first (owned first). */
  active: { tenantId: string; role: Role; permissions: Permission[] } | null;
}

export function pickActive(
  memberships: Membership[],
  requested: string | null
): SessionContext['active'] | 'forbidden' {
  const chosen = requested
    ? memberships.find((m) => m.tenantId === requested.toLowerCase())
    : memberships[0];
  if (!chosen) return requested ? 'forbidden' : null;
  return {
    tenantId: chosen.tenantId,
    role: chosen.role,
    permissions: permissionsOf(chosen.role),
  };
}

export async function withTenant<T>(
  pool: pg.Pool,
  tenantId: string,
  userId: string,
  fn: (tx: Tx) => Promise<T>
): Promise<T> {
  return withContext(pool, { tenantId, userId }, fn);
}
