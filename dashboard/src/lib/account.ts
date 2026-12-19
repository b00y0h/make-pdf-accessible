/**
 * The organization's own settings: its members, verified domains and campus
 * sign-in (the auth Worker's tenant API, workers/auth/src/tenants.ts), its plan
 * and usage (workers/pipeline/src/billing.ts) and its API keys
 * (workers/pipeline/src/apikeys.ts). Every call goes through this app's
 * /api/pipeline proxy; the Workers check who is asking and what their role
 * allows, so a screen showing a button is never what grants it.
 */
import { call } from '@/lib/inventory';

export const ROLES = [
  'owner',
  'admin',
  'editor',
  'reviewer',
  'viewer',
  'billing',
] as const;
export type Role = (typeof ROLES)[number];

/** What each role may do, in a sentence (workers/auth/src/roles.ts). */
export const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, including billing and adding other owners.',
  admin: 'Everything except billing: members, sign-in, integrations.',
  editor: 'Upload documents, crawl sites and change triage decisions.',
  reviewer: 'Read everything and review flagged items.',
  viewer: 'Read documents, the inventory and the plan.',
  billing: 'The plan, invoices and payment details only.',
};

export interface Tenant {
  id: string;
  slug: string;
  name: string;
  kind: string;
  plan: string;
  status: string;
  ssoRequired: boolean;
  evidenceRetentionYears: number;
  yourRole: Role;
}

export interface Member {
  userId: string;
  email: string;
  name: string | null;
  role: Role;
  since: string;
  lastLoginAt: string | null;
}

export interface Invitation {
  id: string;
  email: string;
  role: Role;
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
}

/** PUT /members for someone who has never signed in: an invitation was made instead. */
export interface Invited {
  invited: true;
  email: string;
  role: Role;
  emailed: boolean;
  inviteUrl: string;
}

export const isInvited = (value: unknown): value is Invited =>
  !!value && (value as { invited?: unknown }).invited === true;

export interface Domain {
  domain: string;
  verified: boolean;
  verifiedAt: string | null;
  providerId: string | null;
  txtRecord: { name: string; value: string };
}

export interface SsoConnection {
  providerId: string;
  protocol: 'saml' | 'oidc';
  name: string;
  jitRole: Role;
  enabled: boolean;
  createdAt: string;
  serviceProvider?: {
    entityId: string;
    acsUrl: string;
    metadataUrl: string;
    nameIdFormat: string;
  };
  redirectUri?: string;
}

export type NewSsoConnection = {
  providerId: string;
  name: string;
  jitRole: Role;
  domains: string[];
} & (
  | { protocol: 'saml'; saml: { metadataUrl?: string; metadataXml?: string } }
  | {
      protocol: 'oidc';
      oidc: { issuer: string; clientId: string; clientSecret: string };
    }
);

export interface Billing {
  plan: string;
  subscription: {
    price: string | null;
    status: string | null;
    current_period_end: string | null;
    cancel_at_period_end: boolean | null;
  } | null;
  usage: {
    allowance_pages: number;
    pages_used: number;
    pages_left: number;
    year_started: string | null;
  } | null;
  included_pages?: number;
  included_per?: 'once' | 'year';
}

export const KEY_SCOPE_LABELS: Record<string, string> = {
  'jobs:read': 'See jobs and download results',
  'jobs:write': 'Upload documents and start jobs',
  'documents:read': 'Read documents',
  'evidence:read': 'Download evidence packs',
  'inventory:read': 'Read sites, the inventory and the plan',
  'inventory:write': 'Add sites, start crawls and import data',
};

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}

const json = (body: unknown): RequestInit => ({
  body: JSON.stringify(body),
});

const tenantPath = (tenantId: string, rest = '') =>
  `/v1/tenants/${tenantId}${rest}`;

export const accountApi = {
  tenant: (tenantId: string) => call<Tenant>(tenantPath(tenantId)),
  setSsoRequired: (tenantId: string, ssoRequired: boolean) =>
    call<{ ssoRequired: boolean }>(tenantPath(tenantId), {
      method: 'PATCH',
      ...json({ ssoRequired }),
    }),

  /** Owners only, and only upward: stored evidence stays locked for the period. */
  raiseRetention: (tenantId: string, years: number) =>
    call<{ evidenceRetentionYears: number }>(tenantPath(tenantId), {
      method: 'PATCH',
      ...json({ evidenceRetentionYears: years }),
    }),

  members: (tenantId: string) =>
    call<{ members: Member[] }>(tenantPath(tenantId, '/members')).then(
      (b) => b.members
    ),
  /** Adds or changes a member; someone who has never signed in is invited instead. */
  putMember: (tenantId: string, email: string, role: Role) =>
    call<unknown>(tenantPath(tenantId, '/members'), {
      method: 'PUT',
      ...json({ email, role }),
    }),
  removeMember: (tenantId: string, userId: string) =>
    call<unknown>(tenantPath(tenantId, `/members/${userId}`), {
      method: 'DELETE',
    }),

  invitations: (tenantId: string) =>
    call<{ invitations: Invitation[] }>(
      tenantPath(tenantId, '/invitations')
    ).then((b) => b.invitations),
  revokeInvitation: (tenantId: string, invitationId: string) =>
    call<unknown>(tenantPath(tenantId, `/invitations/${invitationId}`), {
      method: 'DELETE',
    }),

  domains: (tenantId: string) =>
    call<{ domains: Domain[] }>(tenantPath(tenantId, '/domains')).then(
      (b) => b.domains
    ),
  claimDomain: (tenantId: string, domain: string) =>
    call<Domain>(tenantPath(tenantId, '/domains'), {
      method: 'POST',
      ...json({ domain }),
    }),
  verifyDomain: (tenantId: string, domain: string) =>
    call<{ domain: string; verified: boolean }>(
      tenantPath(tenantId, `/domains/${encodeURIComponent(domain)}/verify`),
      { method: 'POST' }
    ),
  routeDomain: (tenantId: string, domain: string, providerId: string | null) =>
    call<unknown>(
      tenantPath(tenantId, `/domains/${encodeURIComponent(domain)}`),
      {
        method: 'PATCH',
        ...json({ providerId }),
      }
    ),
  removeDomain: (tenantId: string, domain: string) =>
    call<unknown>(
      tenantPath(tenantId, `/domains/${encodeURIComponent(domain)}`),
      {
        method: 'DELETE',
      }
    ),

  connections: (tenantId: string) =>
    call<{ connections: SsoConnection[] }>(tenantPath(tenantId, '/sso')).then(
      (b) => b.connections
    ),
  addConnection: (tenantId: string, input: NewSsoConnection) =>
    call<SsoConnection>(tenantPath(tenantId, '/sso'), {
      method: 'POST',
      ...json(input),
    }),
  setConnectionEnabled: (
    tenantId: string,
    providerId: string,
    enabled: boolean
  ) =>
    call<unknown>(tenantPath(tenantId, `/sso/${providerId}`), {
      method: 'PATCH',
      ...json({ enabled }),
    }),
  removeConnection: (tenantId: string, providerId: string) =>
    call<unknown>(tenantPath(tenantId, `/sso/${providerId}`), {
      method: 'DELETE',
    }),

  billing: () => call<Billing>('/v1/billing'),
  billingPortal: () =>
    call<{ url: string }>('/v1/billing/portal', { method: 'POST' }),
  /** A Stripe Checkout link that puts this organization on a self-serve plan. */
  upgrade: (plan = 'starter', interval: 'month' | 'year' = 'month') =>
    call<{ url: string }>('/v1/billing/upgrade', {
      method: 'POST',
      ...json({ plan, interval }),
    }),

  apiKeys: () => call<{ keys: ApiKey[]; scopes: string[] }>('/v1/api-keys'),
  createApiKey: (input: {
    name: string;
    scopes: string[];
    expires_in_days?: number;
  }) =>
    call<{ key: string; api_key: ApiKey }>('/v1/api-keys', {
      method: 'POST',
      ...json(input),
    }),
  revokeApiKey: (id: string) =>
    call<{ api_key: ApiKey }>(`/v1/api-keys/${id}/revoke`, { method: 'POST' }),
};

/** Plan names as the pricing page writes them. */
export function planName(plan: string): string {
  const names: Record<string, string> = {
    free: 'Free',
    pilot: 'Pilot',
    starter: 'Starter',
    team: 'Team',
    campus: 'Campus',
    system: 'System',
    enterprise: 'Enterprise',
  };
  return names[plan] ?? plan.charAt(0).toUpperCase() + plan.slice(1);
}
