// Tenant administration: members and roles, verified domains, SSO connections and the SSO
// requirement. Every route acts for one tenant named in the path, and checks the caller's
// role there in `memberships` (roles.ts) before doing anything.
//
//   POST   /v1/tenants                                  create a tenant (caller becomes owner)
//   GET    /v1/tenants/:t                               the tenant and its sign-in settings
//   PATCH  /v1/tenants/:t                               {ssoRequired} and/or
//                                                       {evidenceRetentionYears} (owner, 1-7,
//                                                       increase-only)
//   GET    /v1/tenants/:t/members                       members and roles
//   PUT    /v1/tenants/:t/members                       {email, role}: add someone who has signed in, or change a
//                                                       role; someone who hasn't is invited (202, invitations.ts)
//   GET    /v1/tenants/:t/invitations                   open invitations
//   DELETE /v1/tenants/:t/invitations/:id               revoke one
//   DELETE /v1/tenants/:t/members/:userId               remove, and end their sessions
//   GET    /v1/tenants/:t/domains                       claimed domains and their TXT records
//   POST   /v1/tenants/:t/domains                       {domain}: claim; returns the TXT record to publish
//   POST   /v1/tenants/:t/domains/:domain/verify        check the TXT record
//   PATCH  /v1/tenants/:t/domains/:domain               {providerId|null}: route sign-in to a connection
//   DELETE /v1/tenants/:t/domains/:domain
//   GET    /v1/tenants/:t/sso                           connections
//   POST   /v1/tenants/:t/sso                           add a SAML or OIDC connection
//   PATCH  /v1/tenants/:t/sso/:providerId               {name, jitRole, enabled, saml: {metadataXml|metadataUrl}}
//   DELETE /v1/tenants/:t/sso/:providerId
//   GET    /v1/tenants/:t/sso/:providerId/sp            what the campus needs: entity ID, ACS URL, metadata URL
import type pg from 'pg';
import type { Auth } from './auth.ts';
import { withContext, type Tx } from './db.ts';
import {
  hasVerificationRecord,
  isConsumerDomain,
  isTestDomain,
  newVerificationToken,
  normalizeDomain,
  VERIFY_LABEL,
} from './domains.ts';
import { type Env, isLocal, list, secretText } from './env.ts';
import { HttpError, isUuid, json, readJson, str } from './http.ts';
import { discoverOidc, type OidcEndpoints } from './oidc.ts';
import {
  INVITE_DAYS,
  inviteMail,
  inviteUrl,
  newInviteToken,
  sendInvite,
} from './invitations.ts';
import {
  createTenant,
  ensureAppUser,
  membershipsOf,
  mfaStateOf,
} from './identity.ts';
import {
  type Permission,
  type Role,
  can,
  canChangeRole,
  isRole,
} from './roles.ts';
import {
  MAPPING_PRESETS,
  NAMEID_PERSISTENT,
  acsUrl,
  idpMetadata,
  idpWantsSignedRequests,
  isMappingPreset,
  spEntityId,
  spMetadataXml,
} from './saml.ts';

export interface Caller {
  authUserId: string;
  userId: string;
  email: string;
}

interface Deps {
  env: Env;
  pool: pg.Pool;
  auth: Auth;
  caller: Caller;
  request: Request;
}

const KINDS = [
  'university',
  'community_college',
  'k12_district',
  'local_government',
  'healthcare',
  'publisher',
  'other',
];

async function roleIn(deps: Deps, tenantId: string): Promise<Role | null> {
  const memberships = await membershipsOf(deps.pool, deps.caller.userId);
  return memberships.find((m) => m.tenantId === tenantId)?.role ?? null;
}

async function requirePermission(
  deps: Deps,
  tenantId: string,
  permission: Permission
) {
  const memberships = await membershipsOf(deps.pool, deps.caller.userId);
  const role = memberships.find((m) => m.tenantId === tenantId)?.role ?? null;
  // Not a member: answer as if the tenant did not exist.
  if (!role) throw new HttpError(404, 'TENANT_NOT_FOUND', 'no such tenant');
  if (!can(role, permission)) {
    throw new HttpError(403, 'FORBIDDEN', `your role (${role}) cannot do this`);
  }
  const mfa = await mfaStateOf(deps.pool, deps.caller.authUserId, memberships);
  if (mfa.required && !mfa.enabled) {
    throw new HttpError(
      403,
      'MFA_ENROLLMENT_REQUIRED',
      'turn on two-step sign-in on your account page first'
    );
  }
  return role;
}

const tx = <T>(deps: Deps, tenantId: string, fn: (tx: Tx) => Promise<T>) =>
  withContext(deps.pool, { tenantId, userId: deps.caller.userId }, fn);

export async function handleTenantRoutes(
  deps: Deps,
  segments: string[]
): Promise<Response> {
  const method = deps.request.method;
  if (segments.length === 0) {
    if (method === 'POST') return createTenantRoute(deps);
    if (method === 'GET') {
      return json({
        tenants: await membershipsOf(deps.pool, deps.caller.userId),
      });
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'use GET or POST');
  }
  const [tenantId, area, item, action] = segments;
  if (!tenantId || !isUuid(tenantId))
    throw new HttpError(404, 'TENANT_NOT_FOUND', 'no such tenant');
  const t = tenantId.toLowerCase();

  if (!area) {
    if (method === 'GET') return getTenant(deps, t);
    if (method === 'PATCH') return patchTenant(deps, t);
  }
  if (area === 'members') {
    if (!item && method === 'GET') return listMembers(deps, t);
    if (!item && method === 'PUT') return putMember(deps, t);
    if (item && method === 'DELETE') return removeMember(deps, t, item);
  }
  if (area === 'invitations') {
    if (!item && method === 'GET') return listInvitations(deps, t);
    if (item && !action && method === 'DELETE')
      return revokeInvitation(deps, t, item);
  }
  if (area === 'domains') {
    if (!item && method === 'GET') return listDomains(deps, t);
    if (!item && method === 'POST') return claimDomain(deps, t);
    if (item && action === 'verify' && method === 'POST')
      return verifyDomain(deps, t, item);
    if (item && !action && method === 'PATCH')
      return routeDomain(deps, t, item);
    if (item && !action && method === 'DELETE')
      return deleteDomain(deps, t, item);
  }
  if (area === 'sso') {
    if (!item && method === 'GET') return listConnections(deps, t);
    if (!item && method === 'POST') return addConnection(deps, t);
    if (item && action === 'sp' && method === 'GET')
      return serviceProvider(deps, t, item);
    if (item && !action && method === 'PATCH')
      return patchConnection(deps, t, item);
    if (item && !action && method === 'DELETE')
      return deleteConnection(deps, t, item);
  }
  throw new HttpError(404, 'NOT_FOUND', 'no such route');
}

// --- tenants ---------------------------------------------------------------------------------

async function createTenantRoute(deps: Deps): Promise<Response> {
  const body = await readJson(deps.request);
  const name = str(body, 'name', true);
  const slug = str(body, 'slug', true).toLowerCase();
  const kind = str(body, 'kind') ?? 'other';
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) {
    throw new HttpError(
      400,
      'INVALID_SLUG',
      'slug: 2-63 lower-case letters, digits or hyphens'
    );
  }
  if (!KINDS.includes(kind))
    throw new HttpError(400, 'INVALID_KIND', `kind: ${KINDS.join(', ')}`);
  try {
    const tenantId = await createTenant(deps.pool, deps.caller.userId, {
      slug,
      name,
      kind,
    });
    return json({ tenantId, slug, name, kind, role: 'owner' }, 201);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new HttpError(409, 'SLUG_TAKEN', 'that slug is taken');
    }
    throw error;
  }
}

async function getTenant(deps: Deps, tenantId: string): Promise<Response> {
  const role = await roleIn(deps, tenantId);
  if (!role) throw new HttpError(404, 'TENANT_NOT_FOUND', 'no such tenant');
  const [tenant] = await tx(deps, tenantId, (q) =>
    q.query(
      `SELECT id, slug, name, kind, plan, status, sso_required AS "ssoRequired",
              evidence_retention_years AS "evidenceRetentionYears"
         FROM tenants WHERE id = $1`,
      [tenantId]
    )
  );
  return json({ ...tenant, yourRole: role });
}

async function patchTenant(deps: Deps, tenantId: string): Promise<Response> {
  const body = await readJson(deps.request);
  const hasSso = 'ssoRequired' in body;
  const hasRetention = 'evidenceRetentionYears' in body;
  if (!hasSso && !hasRetention) {
    throw new HttpError(
      400,
      'FIELD_REQUIRED',
      'send {"ssoRequired": true|false} or {"evidenceRetentionYears": 1-7}'
    );
  }
  const result: Record<string, unknown> = { tenantId };
  // SSO first: a refused SSO change must not leave a retention raise behind, which cannot
  // be taken back.
  if (hasSso) result.ssoRequired = await setSsoRequired(deps, tenantId, body);
  if (hasRetention) {
    result.evidenceRetentionYears = await raiseRetention(
      deps,
      tenantId,
      body.evidenceRetentionYears
    );
  }
  return json(result);
}

async function setSsoRequired(
  deps: Deps,
  tenantId: string,
  body: Record<string, unknown>
): Promise<boolean> {
  await requirePermission(deps, tenantId, 'sso:manage');
  if (typeof body.ssoRequired !== 'boolean') {
    throw new HttpError(
      400,
      'FIELD_REQUIRED',
      'send {"ssoRequired": true|false}'
    );
  }
  if (body.ssoRequired) {
    // Requiring SSO with nowhere to sign in would lock everyone out.
    const [ready] = await tx(deps, tenantId, (q) =>
      q.query(
        `SELECT 1 FROM tenant_domains d JOIN sso_connections c ON c.id = d.sso_connection_id
          WHERE d.tenant_id = $1 AND d.verified_at IS NOT NULL AND c.enabled LIMIT 1`,
        [tenantId]
      )
    );
    if (!ready) {
      throw new HttpError(
        409,
        'SSO_NOT_READY',
        'verify a domain and route it to an enabled SSO connection first'
      );
    }
  }
  await tx(deps, tenantId, (q) =>
    q.query('UPDATE tenants SET sso_required = $2 WHERE id = $1', [
      tenantId,
      body.ssoRequired,
    ])
  );
  return body.ssoRequired;
}

/**
 * Raise how long evidence packs are kept (ADR-0004). Only an owner may, because it cannot be
 * undone: a stored pack's Object Lock can be extended but never shortened, and the database
 * refuses a lower value. New packs take the period when written; the pipeline Worker's hourly
 * sweep extends the packs already stored (migration 0020, workers/pipeline retention.ts).
 */
export async function raiseRetention(
  deps: Deps,
  tenantId: string,
  value: unknown
): Promise<number> {
  const role = await requirePermission(deps, tenantId, 'members:manage');
  if (role !== 'owner') {
    throw new HttpError(
      403,
      'FORBIDDEN',
      'only an owner can change evidence retention'
    );
  }
  const years = validRetentionYears(value);
  return tx(deps, tenantId, async (q) => {
    const [current] = await q.query<{ years: number }>(
      'SELECT evidence_retention_years AS years FROM tenants WHERE id = $1 FOR UPDATE',
      [tenantId]
    );
    if (!current)
      throw new HttpError(404, 'TENANT_NOT_FOUND', 'no such tenant');
    if (years < current.years) {
      throw new HttpError(
        409,
        'RETENTION_DECREASE',
        `evidence retention can only increase (now ${current.years} years)`
      );
    }
    if (years === current.years) return years;
    await q.query(
      'UPDATE tenants SET evidence_retention_years = $2 WHERE id = $1',
      [tenantId, years]
    );
    await q.query(
      `INSERT INTO retention_extensions (tenant_id, years, requested_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id) WHERE status = 'pending'
       DO UPDATE SET years = GREATEST(retention_extensions.years, EXCLUDED.years)`,
      [tenantId, years, deps.caller.userId]
    );
    return years;
  });
}

export function validRetentionYears(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 7
  ) {
    throw new HttpError(
      400,
      'INVALID_RETENTION',
      'evidenceRetentionYears must be a whole number of years from 1 to 7'
    );
  }
  return value;
}

// --- members ---------------------------------------------------------------------------------

async function listMembers(deps: Deps, tenantId: string): Promise<Response> {
  await requirePermission(deps, tenantId, 'members:manage');
  const members = await tx(deps, tenantId, (q) =>
    q.query(
      `SELECT u.id AS "userId", u.email, u.name, m.role, m.created_at AS "since", u.last_login_at AS "lastLoginAt"
         FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = $1 ORDER BY m.created_at`,
      [tenantId]
    )
  );
  return json({ members });
}

async function ownerCount(deps: Deps, tenantId: string): Promise<number> {
  const [row] = await tx(deps, tenantId, (q) =>
    q.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND role = 'owner'",
      [tenantId]
    )
  );
  return row?.n ?? 0;
}

async function putMember(deps: Deps, tenantId: string): Promise<Response> {
  const actor = await requirePermission(deps, tenantId, 'members:manage');
  const body = await readJson(deps.request);
  const email = str(body, 'email', true).toLowerCase();
  const role = str(body, 'role', true);
  if (!isRole(role)) throw new HttpError(400, 'INVALID_ROLE', 'unknown role');

  // Find the person by the address they signed in with (BetterAuth's user table holds every
  // signed-in account), then their `users` row through the link.
  const people = await deps.pool.query<{ id: string }>(
    'SELECT id FROM "user" WHERE email = $1',
    [email]
  );
  const authUserId = people.rows[0]?.id;
  if (!authUserId) {
    if (actor !== 'owner' && role === 'owner')
      throw new HttpError(403, 'FORBIDDEN', 'only an owner can add an owner');
    return invite(deps, tenantId, email, role);
  }
  const userId = await ensureAppUser(deps.pool, { id: authUserId, email });
  const [current] = await tx(deps, tenantId, (q) =>
    q.query<{ role: string }>(
      'SELECT role FROM memberships WHERE tenant_id = $1 AND user_id = $2',
      [tenantId, userId]
    )
  );
  const currentRole = current && isRole(current.role) ? current.role : null;
  if (currentRole) {
    const check = canChangeRole({
      actor,
      current: currentRole,
      next: role,
      ownerCount: await ownerCount(deps, tenantId),
    });
    if (!check.ok) throw new HttpError(403, 'FORBIDDEN', check.reason);
  } else if (actor !== 'owner' && role === 'owner') {
    throw new HttpError(403, 'FORBIDDEN', 'only an owner can add an owner');
  }
  await tx(deps, tenantId, (q) =>
    q.query(
      `INSERT INTO memberships (user_id, tenant_id, role, invited_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, tenant_id) DO UPDATE SET role = EXCLUDED.role`,
      [userId, tenantId, role, deps.caller.userId]
    )
  );
  return json({ userId, email, role }, currentRole ? 200 : 201);
}

/** One @, no spaces, a dot inside the domain. Split rather than one regex, which backtracks. */
export function looksLikeEmail(email: string): boolean {
  if (email.length > 254 || /\s/.test(email)) return false;
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  const dot = domain.indexOf('.');
  return local.length > 0 && dot > 0 && dot < domain.length - 1;
}

/** Invite someone who has not signed in yet: store the token's hash, e-mail the link. */
async function invite(
  deps: Deps,
  tenantId: string,
  email: string,
  role: Role
): Promise<Response> {
  if (!looksLikeEmail(email))
    throw new HttpError(400, 'INVALID_EMAIL', 'not an e-mail address');
  const token = newInviteToken();
  const tenantName = await tx(deps, tenantId, async (q) => {
    // Inviting the same address again replaces the open invitation (and its link).
    await q.query(
      `UPDATE tenant_invitations SET revoked_at = now()
        WHERE tenant_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [tenantId, email]
    );
    const rows = await q.query<{ id: string; name: string }>(
      `INSERT INTO tenant_invitations (tenant_id, email, role, token_sha256, invited_by, expires_at)
       VALUES ($1, $2, $3, sha256(convert_to($4, 'UTF8')), $5,
               now() + make_interval(days => $6))
       RETURNING id, (SELECT name FROM tenants WHERE id = $1) AS name`,
      [tenantId, email, role, token, deps.caller.userId, INVITE_DAYS]
    );
    return rows[0]?.name ?? 'your organization';
  });
  const url = inviteUrl(deps.env, token);
  const sent = await sendInvite(
    deps.env,
    inviteMail(deps.env, email, tenantName, deps.caller.email, role, url)
  ).catch((error) => {
    console.error('invitation e-mail failed', error);
    return false;
  });
  // The link goes back to the inviter too, so it can be shared another way (and where no
  // sender is bound, as in nonprod).
  return json(
    { invited: true, email, role, emailed: sent, inviteUrl: url },
    202
  );
}

async function listInvitations(
  deps: Deps,
  tenantId: string
): Promise<Response> {
  await requirePermission(deps, tenantId, 'members:manage');
  const invitations = await tx(deps, tenantId, (q) =>
    q.query(
      `SELECT i.id, i.email, i.role, i.created_at AS "createdAt", i.expires_at AS "expiresAt",
              u.email AS "invitedBy"
         FROM tenant_invitations i LEFT JOIN users u ON u.id = i.invited_by
        WHERE i.tenant_id = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL
          AND i.expires_at > now()
        ORDER BY i.created_at DESC`,
      [tenantId]
    )
  );
  return json({ invitations });
}

async function revokeInvitation(
  deps: Deps,
  tenantId: string,
  id: string
): Promise<Response> {
  await requirePermission(deps, tenantId, 'members:manage');
  if (!isUuid(id))
    throw new HttpError(404, 'INVITATION_NOT_FOUND', 'no such invitation');
  const rows = await tx(deps, tenantId, (q) =>
    q.query(
      `UPDATE tenant_invitations SET revoked_at = now()
        WHERE id = $1 AND tenant_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL
        RETURNING id`,
      [id, tenantId]
    )
  );
  if (!rows.length)
    throw new HttpError(404, 'INVITATION_NOT_FOUND', 'no such invitation');
  return new Response(null, { status: 204 });
}

async function removeMember(
  deps: Deps,
  tenantId: string,
  userId: string
): Promise<Response> {
  const actor = await requirePermission(deps, tenantId, 'members:manage');
  if (!isUuid(userId))
    throw new HttpError(404, 'MEMBER_NOT_FOUND', 'no such member');
  const [current] = await tx(deps, tenantId, (q) =>
    q.query<{ role: string }>(
      'SELECT role FROM memberships WHERE tenant_id = $1 AND user_id = $2',
      [tenantId, userId]
    )
  );
  if (!current || !isRole(current.role)) {
    throw new HttpError(404, 'MEMBER_NOT_FOUND', 'no such member');
  }
  const check = canChangeRole({
    actor,
    current: current.role,
    next: null,
    ownerCount: await ownerCount(deps, tenantId),
  });
  if (!check.ok) throw new HttpError(403, 'FORBIDDEN', check.reason);
  const subjects = await tx(deps, tenantId, async (q) => {
    await q.query(
      'DELETE FROM memberships WHERE tenant_id = $1 AND user_id = $2',
      [tenantId, userId]
    );
    return q.query<{ subject: string }>(
      "SELECT subject FROM user_identities WHERE user_id = $1 AND provider = 'betterauth'",
      [userId]
    );
  });
  // Without SCIM, removal is how access ends: their sessions go now, not at expiry. Sessions
  // are per person, not per tenant, so they sign in again for their other tenants.
  for (const { subject } of subjects) {
    await deps.pool.query('DELETE FROM session WHERE "userId" = $1', [subject]);
  }
  return new Response(null, { status: 204 });
}

// --- domains ---------------------------------------------------------------------------------

function domainParam(value: string): string {
  const domain = normalizeDomain(decodeURIComponent(value));
  if (!domain) throw new HttpError(400, 'INVALID_DOMAIN', 'not a domain name');
  return domain;
}

async function listDomains(deps: Deps, tenantId: string): Promise<Response> {
  await requirePermission(deps, tenantId, 'sso:manage');
  const rows = await tx(deps, tenantId, (q) =>
    q.query<{
      domain: string;
      verification_token: string;
      verified_at: string | null;
      provider_id: string | null;
    }>(
      `SELECT d.domain, d.verification_token, d.verified_at, c.provider_id
         FROM tenant_domains d LEFT JOIN sso_connections c ON c.id = d.sso_connection_id
        WHERE d.tenant_id = $1 ORDER BY d.domain`,
      [tenantId]
    )
  );
  return json({
    domains: rows.map((r) => ({
      domain: r.domain,
      verified: Boolean(r.verified_at),
      verifiedAt: r.verified_at,
      providerId: r.provider_id,
      txtRecord: {
        name: `${VERIFY_LABEL}.${r.domain}`,
        value: r.verification_token,
      },
    })),
  });
}

async function claimDomain(deps: Deps, tenantId: string): Promise<Response> {
  await requirePermission(deps, tenantId, 'sso:manage');
  const body = await readJson(deps.request);
  const domain = normalizeDomain(str(body, 'domain', true));
  if (!domain) throw new HttpError(400, 'INVALID_DOMAIN', 'not a domain name');
  if (isConsumerDomain(domain)) {
    throw new HttpError(
      400,
      'CONSUMER_DOMAIN',
      'public mail domains cannot be claimed'
    );
  }
  const token = newVerificationToken();
  await tx(deps, tenantId, (q) =>
    q.query(
      `INSERT INTO tenant_domains (tenant_id, domain, verification_token, created_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, domain) DO NOTHING`,
      [tenantId, domain, token, deps.caller.userId]
    )
  );
  const [row] = await tx(deps, tenantId, (q) =>
    q.query<{ verification_token: string; verified_at: string | null }>(
      'SELECT verification_token, verified_at FROM tenant_domains WHERE tenant_id = $1 AND domain = $2',
      [tenantId, domain]
    )
  );
  return json(
    {
      domain,
      verified: Boolean(row?.verified_at),
      txtRecord: {
        name: `${VERIFY_LABEL}.${domain}`,
        value: row?.verification_token ?? token,
      },
    },
    201
  );
}

/**
 * Local only: domains listed in LOCAL_VERIFIED_DOMAINS need no DNS. Only reserved test domains
 * and Entra test tenants' *.onmicrosoft.com domains qualify, since no one can publish a TXT
 * record under onmicrosoft.com.
 */
export function locallyVerified(env: Env, domain: string): boolean {
  return (
    isLocal(env) &&
    (isTestDomain(domain) || domain.endsWith('.onmicrosoft.com')) &&
    list(env.LOCAL_VERIFIED_DOMAINS).includes(domain)
  );
}

async function verifyDomain(
  deps: Deps,
  tenantId: string,
  raw: string
): Promise<Response> {
  await requirePermission(deps, tenantId, 'sso:manage');
  const domain = domainParam(raw);
  const [row] = await tx(deps, tenantId, (q) =>
    q.query<{ verification_token: string; verified_at: string | null }>(
      'SELECT verification_token, verified_at FROM tenant_domains WHERE tenant_id = $1 AND domain = $2',
      [tenantId, domain]
    )
  );
  if (!row)
    throw new HttpError(404, 'DOMAIN_NOT_FOUND', 'claim the domain first');
  if (row.verified_at)
    return json({ domain, verified: true, verifiedAt: row.verified_at });
  const ok =
    locallyVerified(deps.env, domain) ||
    (await hasVerificationRecord(domain, row.verification_token).catch(
      () => false
    ));
  if (!ok) {
    throw new HttpError(
      409,
      'TXT_RECORD_NOT_FOUND',
      `publish TXT ${VERIFY_LABEL}.${domain} = ${row.verification_token} and try again (DNS can take a few minutes)`
    );
  }
  try {
    const [done] = await tx(deps, tenantId, (q) =>
      q.query<{ verified_at: string }>(
        'UPDATE tenant_domains SET verified_at = now() WHERE tenant_id = $1 AND domain = $2 RETURNING verified_at',
        [tenantId, domain]
      )
    );
    return json({ domain, verified: true, verifiedAt: done?.verified_at });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new HttpError(
        409,
        'DOMAIN_TAKEN',
        'another organization has verified this domain'
      );
    }
    throw error;
  }
}

async function routeDomain(
  deps: Deps,
  tenantId: string,
  raw: string
): Promise<Response> {
  await requirePermission(deps, tenantId, 'sso:manage');
  const domain = domainParam(raw);
  const body = await readJson(deps.request);
  const providerId =
    body.providerId === null ? null : str(body, 'providerId', true);
  const updated = await tx(deps, tenantId, async (q) => {
    let connectionId: string | null = null;
    if (providerId) {
      const [c] = await q.query<{ id: string }>(
        'SELECT id FROM sso_connections WHERE tenant_id = $1 AND provider_id = $2',
        [tenantId, providerId]
      );
      if (!c)
        throw new HttpError(
          404,
          'CONNECTION_NOT_FOUND',
          'no such SSO connection'
        );
      connectionId = c.id;
    }
    return q.query(
      'UPDATE tenant_domains SET sso_connection_id = $3 WHERE tenant_id = $1 AND domain = $2 RETURNING domain',
      [tenantId, domain, connectionId]
    );
  });
  if (!updated.length)
    throw new HttpError(404, 'DOMAIN_NOT_FOUND', 'claim the domain first');
  return json({ domain, providerId });
}

async function deleteDomain(
  deps: Deps,
  tenantId: string,
  raw: string
): Promise<Response> {
  await requirePermission(deps, tenantId, 'sso:manage');
  const domain = domainParam(raw);
  await tx(deps, tenantId, (q) =>
    q.query('DELETE FROM tenant_domains WHERE tenant_id = $1 AND domain = $2', [
      tenantId,
      domain,
    ])
  );
  return new Response(null, { status: 204 });
}

// --- SSO connections ---------------------------------------------------------------------------

type ConnectionRow = {
  id: string;
  provider_id: string;
  protocol: 'saml' | 'oidc';
  name: string;
  jit_role: string;
  enabled: boolean;
  created_at: string;
};

const describe = (env: Env, r: ConnectionRow) => ({
  providerId: r.provider_id,
  protocol: r.protocol,
  name: r.name,
  jitRole: r.jit_role,
  enabled: r.enabled,
  createdAt: r.created_at,
  ...(r.protocol === 'saml'
    ? {
        serviceProvider: {
          entityId: spEntityId(env.AUTH_BASE_URL, r.provider_id),
          acsUrl: acsUrl(env.AUTH_BASE_URL, r.provider_id),
          metadataUrl: spEntityId(env.AUTH_BASE_URL, r.provider_id),
          nameIdFormat: NAMEID_PERSISTENT,
        },
      }
    : {
        redirectUri: `${env.AUTH_BASE_URL}/api/auth/sso/callback/${r.provider_id}`,
      }),
});

async function listConnections(
  deps: Deps,
  tenantId: string
): Promise<Response> {
  await requirePermission(deps, tenantId, 'sso:manage');
  const rows = await tx(deps, tenantId, (q) =>
    q.query<ConnectionRow>(
      'SELECT id, provider_id, protocol, name, jit_role, enabled, created_at FROM sso_connections WHERE tenant_id = $1 ORDER BY created_at',
      [tenantId]
    )
  );
  return json({ connections: rows.map((r) => describe(deps.env, r)) });
}

async function connectionRow(deps: Deps, tenantId: string, providerId: string) {
  const [row] = await tx(deps, tenantId, (q) =>
    q.query<ConnectionRow>(
      'SELECT id, provider_id, protocol, name, jit_role, enabled, created_at FROM sso_connections WHERE tenant_id = $1 AND provider_id = $2',
      [tenantId, providerId]
    )
  );
  if (!row)
    throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'no such SSO connection');
  return row;
}

async function serviceProvider(
  deps: Deps,
  tenantId: string,
  providerId: string
) {
  await requirePermission(deps, tenantId, 'sso:manage');
  return json(
    describe(deps.env, await connectionRow(deps, tenantId, providerId))
  );
}

/** Whether a private-address URL may be fetched (local Keycloak); never in deployed stages. */
const allowPrivate = (env: Env) => (url: URL) =>
  isLocal(env) && list(env.TRUSTED_IDP_ORIGINS).includes(url.origin);

/**
 * BetterAuth lets only a provider's registering user change it. Our role check has already
 * run, so make the acting admin that user before delegating the change to the plugin.
 */
async function adoptProvider(deps: Deps, providerId: string) {
  await deps.pool.query(
    'UPDATE "ssoProvider" SET "userId" = $2 WHERE "providerId" = $1',
    [providerId, deps.caller.authUserId]
  );
}

async function verifiedDomains(
  deps: Deps,
  tenantId: string
): Promise<string[]> {
  const rows = await tx(deps, tenantId, (q) =>
    q.query<{ domain: string }>(
      'SELECT domain FROM tenant_domains WHERE tenant_id = $1 AND verified_at IS NOT NULL ORDER BY domain',
      [tenantId]
    )
  );
  return rows.map((r) => r.domain);
}

function apiErrorMessage(error: unknown): string {
  const e = error as {
    body?: { message?: string; code?: string };
    message?: string;
  };
  return (
    e.body?.message ??
    e.message ??
    'the identity provider configuration was rejected'
  );
}

async function addConnection(deps: Deps, tenantId: string): Promise<Response> {
  await requirePermission(deps, tenantId, 'sso:manage');
  const body = await readJson(deps.request);
  const protocol = str(body, 'protocol', true);
  if (protocol !== 'saml' && protocol !== 'oidc') {
    throw new HttpError(400, 'INVALID_PROTOCOL', 'protocol is saml or oidc');
  }
  const providerId = str(body, 'providerId', true).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(providerId)) {
    throw new HttpError(
      400,
      'INVALID_PROVIDER_ID',
      'providerId: 2-40 lower-case letters, digits or hyphens'
    );
  }
  const name = str(body, 'name') ?? providerId;
  const jitRole = str(body, 'jitRole') ?? 'viewer';
  if (!['admin', 'editor', 'reviewer', 'viewer'].includes(jitRole)) {
    throw new HttpError(
      400,
      'INVALID_ROLE',
      'jitRole is admin, editor, reviewer or viewer'
    );
  }
  const routeDomains = Array.isArray(body.domains)
    ? body.domains.map(String)
    : [];

  const domains = await verifiedDomains(deps, tenantId);
  if (!domains.length) {
    throw new HttpError(
      409,
      'NO_VERIFIED_DOMAIN',
      'verify a domain before adding SSO'
    );
  }
  for (const d of routeDomains) {
    if (!domains.includes(d)) {
      throw new HttpError(
        409,
        'DOMAIN_NOT_VERIFIED',
        `${d} is not a verified domain of this tenant`
      );
    }
  }

  let registration: Record<string, unknown>;
  if (protocol === 'saml') {
    const saml = (body.saml ?? {}) as Record<string, unknown>;
    const preset = saml.mapping ?? 'incommon';
    if (!isMappingPreset(preset)) {
      throw new HttpError(
        400,
        'INVALID_MAPPING',
        `saml.mapping: ${Object.keys(MAPPING_PRESETS).join(', ')}`
      );
    }
    let metadata: string;
    try {
      metadata = await idpMetadata(
        {
          metadataXml: str(saml, 'metadataXml'),
          metadataUrl: str(saml, 'metadataUrl'),
        },
        allowPrivate(deps.env)
      );
    } catch (error) {
      throw new HttpError(400, 'INVALID_METADATA', (error as Error).message);
    }
    const privateKey = await secretText(deps.env.SAML_SP_PRIVATE_KEY);
    const certificatePem = await secretText(deps.env.SAML_SP_CERTIFICATE);
    if (!privateKey || !certificatePem) {
      throw new HttpError(
        503,
        'SAML_NOT_CONFIGURED',
        'the SAML service provider key is not set'
      );
    }
    const entityId = spEntityId(deps.env.AUTH_BASE_URL, providerId);
    const signRequests = idpWantsSignedRequests(metadata);
    registration = {
      providerId,
      issuer: entityId,
      domain: domains.join(','),
      samlConfig: {
        // The SSO URL comes from the metadata; entryPoint is required by the schema.
        entryPoint: 'https://idp.invalid/sso',
        idpMetadata: { metadata },
        spMetadata: {
          metadata: spMetadataXml({
            entityId,
            acsUrl: acsUrl(deps.env.AUTH_BASE_URL, providerId),
            certificatePem,
            authnRequestsSigned: signRequests,
          }),
          privateKey,
        },
        privateKey,
        authnRequestsSigned: signRequests,
        wantAssertionsSigned: true,
        signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
        digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
        identifierFormat: NAMEID_PERSISTENT,
        mapping: MAPPING_PRESETS[preset],
      },
    };
  } else {
    const oidc = (body.oidc ?? {}) as Record<string, unknown>;
    const issuer = str(oidc, 'issuer', true);
    const clientId = str(oidc, 'clientId', true);
    const clientSecret = str(oidc, 'clientSecret', true);
    let endpoints: OidcEndpoints;
    try {
      endpoints = await discoverOidc(
        { issuer, discoveryEndpoint: str(oidc, 'discoveryEndpoint') },
        allowPrivate(deps.env)
      );
    } catch (error) {
      throw new HttpError(400, 'INVALID_DISCOVERY', (error as Error).message);
    }
    registration = {
      providerId,
      issuer,
      domain: domains.join(','),
      oidcConfig: {
        clientId,
        clientSecret,
        pkce: true,
        scopes: ['openid', 'email', 'profile'],
        // Discovered above: see src/oidc.ts for why BetterAuth doesn't do it.
        skipDiscovery: true,
        ...endpoints,
      },
    };
  }

  const [taken] = await withContext(
    deps.pool,
    { ssoProviderId: providerId },
    (q) =>
      q.query('SELECT 1 FROM sso_connections WHERE provider_id = $1', [
        providerId,
      ])
  );
  if (taken)
    throw new HttpError(409, 'PROVIDER_ID_TAKEN', 'that providerId is taken');

  try {
    await deps.auth.api.registerSSOProvider({
      body: registration as never,
      headers: deps.request.headers,
    });
  } catch (error) {
    throw new HttpError(400, 'SSO_CONFIG_REJECTED', apiErrorMessage(error));
  }
  const [row] = await tx(deps, tenantId, async (q) => {
    const inserted = await q.query<ConnectionRow>(
      `INSERT INTO sso_connections (tenant_id, provider_id, protocol, name, jit_role, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, provider_id, protocol, name, jit_role, enabled, created_at`,
      [tenantId, providerId, protocol, name, jitRole, deps.caller.userId]
    );
    if (routeDomains.length) {
      await q.query(
        'UPDATE tenant_domains SET sso_connection_id = $3 WHERE tenant_id = $1 AND domain = ANY($2)',
        [tenantId, routeDomains, inserted[0]?.id]
      );
    }
    return inserted;
  });
  if (!row) throw new Error('the connection was not saved');
  return json(describe(deps.env, row), 201);
}

async function patchConnection(
  deps: Deps,
  tenantId: string,
  providerId: string
) {
  await requirePermission(deps, tenantId, 'sso:manage');
  const current = await connectionRow(deps, tenantId, providerId);
  const body = await readJson(deps.request);
  const name = str(body, 'name');
  const jitRole = str(body, 'jitRole');
  if (jitRole && !['admin', 'editor', 'reviewer', 'viewer'].includes(jitRole)) {
    throw new HttpError(
      400,
      'INVALID_ROLE',
      'jitRole is admin, editor, reviewer or viewer'
    );
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    throw new HttpError(400, 'INVALID_FIELD', 'enabled must be true or false');
  }
  const saml = body.saml as Record<string, unknown> | undefined;
  if (saml) {
    if (current.protocol !== 'saml') {
      throw new HttpError(400, 'NOT_SAML', 'this connection is not SAML');
    }
    // New IdP metadata: a certificate rollover or a moved endpoint.
    let metadata: string;
    try {
      metadata = await idpMetadata(
        {
          metadataXml: str(saml, 'metadataXml'),
          metadataUrl: str(saml, 'metadataUrl'),
        },
        allowPrivate(deps.env)
      );
    } catch (error) {
      throw new HttpError(400, 'INVALID_METADATA', (error as Error).message);
    }
    await adoptProvider(deps, providerId);
    try {
      await deps.auth.api.updateSSOProvider({
        body: {
          providerId,
          samlConfig: { idpMetadata: { metadata } },
        } as never,
        headers: deps.request.headers,
      });
    } catch (error) {
      throw new HttpError(400, 'SSO_CONFIG_REJECTED', apiErrorMessage(error));
    }
  }
  const [row] = await tx(deps, tenantId, (q) =>
    q.query<ConnectionRow>(
      `UPDATE sso_connections
          SET name = COALESCE($3, name), jit_role = COALESCE($4, jit_role),
              enabled = COALESCE($5, enabled)
        WHERE tenant_id = $1 AND provider_id = $2
        RETURNING id, provider_id, protocol, name, jit_role, enabled, created_at`,
      [
        tenantId,
        providerId,
        name ?? null,
        jitRole ?? null,
        body.enabled ?? null,
      ]
    )
  );
  if (!row)
    throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'no such SSO connection');
  return json(describe(deps.env, row));
}

async function deleteConnection(
  deps: Deps,
  tenantId: string,
  providerId: string
) {
  await requirePermission(deps, tenantId, 'sso:manage');
  await connectionRow(deps, tenantId, providerId);
  const [required] = await tx(deps, tenantId, (q) =>
    q.query<{ sso_required: boolean }>(
      'SELECT sso_required FROM tenants WHERE id = $1',
      [tenantId]
    )
  );
  if (required?.sso_required) {
    throw new HttpError(
      409,
      'SSO_REQUIRED',
      'turn off the SSO requirement before removing a connection'
    );
  }
  await adoptProvider(deps, providerId);
  try {
    // Removes the provider and the accounts linked through it.
    await deps.auth.api.deleteSSOProvider({
      body: { providerId } as never,
      headers: deps.request.headers,
    });
  } catch (error) {
    throw new HttpError(400, 'SSO_DELETE_FAILED', apiErrorMessage(error));
  }
  await tx(deps, tenantId, (q) =>
    q.query(
      'DELETE FROM sso_connections WHERE tenant_id = $1 AND provider_id = $2',
      [tenantId, providerId]
    )
  );
  return new Response(null, { status: 204 });
}
