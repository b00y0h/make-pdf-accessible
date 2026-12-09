// Roles and what they allow (ADR-0007, ADR-0008). A role is held per tenant in `memberships`;
// a token or an assertion never carries one. Permissions use the same words as API key
// scopes, so the pipeline API checks one list whether the caller is a person or a key.

export const ROLES = [
  'owner',
  'admin',
  'editor',
  'reviewer',
  'viewer',
  'billing',
] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'jobs:read',
  'jobs:write',
  'documents:read',
  'documents:delete',
  'evidence:read',
  'review:write',
  'inventory:read',
  'inventory:write',
  'triage:write',
  'members:manage',
  'sso:manage',
  'billing:manage',
  'webhooks:manage',
  'connectors:manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ: Permission[] = [
  'jobs:read',
  'documents:read',
  'evidence:read',
  'inventory:read',
];
// The same grants as services/api/app/permissions.py ROLE_SCOPES.
const INVENTORY_EDIT: Permission[] = ['inventory:write', 'triage:write'];

const GRANTS: Record<Role, readonly Permission[]> = {
  owner: PERMISSIONS,
  admin: [
    ...READ,
    ...INVENTORY_EDIT,
    'jobs:write',
    'documents:delete',
    'review:write',
    'members:manage',
    'sso:manage',
    'webhooks:manage',
    'connectors:manage',
  ],
  editor: [...READ, ...INVENTORY_EDIT, 'jobs:write', 'review:write'],
  reviewer: [...READ, 'triage:write', 'review:write'],
  viewer: READ,
  billing: ['billing:manage'],
};

export const isRole = (value: unknown): value is Role =>
  typeof value === 'string' && (ROLES as readonly string[]).includes(value);

export const permissionsOf = (role: Role): Permission[] => [...GRANTS[role]];

export const can = (role: Role, permission: Permission): boolean =>
  GRANTS[role].includes(permission);

/**
 * Whether `actor` may give `target` the role `next` (or remove them, when `next` is null).
 * Owners manage everyone. Admins manage everyone except owners, and cannot make owners.
 * The last owner cannot be demoted or removed, so a tenant always has one.
 */
export function canChangeRole(input: {
  actor: Role;
  current: Role;
  next: Role | null;
  ownerCount: number;
}): { ok: true } | { ok: false; reason: string } {
  const { actor, current, next, ownerCount } = input;
  if (!can(actor, 'members:manage')) {
    return { ok: false, reason: 'you cannot manage members' };
  }
  if (actor !== 'owner' && (current === 'owner' || next === 'owner')) {
    return { ok: false, reason: 'only an owner can change an owner' };
  }
  if (current === 'owner' && next !== 'owner' && ownerCount <= 1) {
    return { ok: false, reason: 'a tenant must keep at least one owner' };
  }
  return { ok: true };
}
