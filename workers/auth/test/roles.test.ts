import { describe, expect, it } from 'vitest';
import {
  ROLES,
  can,
  canChangeRole,
  isRole,
  permissionsOf,
} from '../src/roles.ts';

describe('roles', () => {
  it('gives every role read access except billing', () => {
    for (const role of ROLES) {
      expect(can(role, 'jobs:read')).toBe(role !== 'billing');
    }
  });

  it('lets only editors and up upload', () => {
    expect(ROLES.filter((r) => can(r, 'jobs:write'))).toEqual([
      'owner',
      'admin',
      'editor',
    ]);
  });

  it('keeps SSO, members and webhooks to owners and admins', () => {
    expect(ROLES.filter((r) => can(r, 'webhooks:manage'))).toEqual([
      'owner',
      'admin',
    ]);
    expect(ROLES.filter((r) => can(r, 'connectors:manage'))).toEqual([
      'owner',
      'admin',
    ]);
    expect(ROLES.filter((r) => can(r, 'sso:manage'))).toEqual([
      'owner',
      'admin',
    ]);
    expect(ROLES.filter((r) => can(r, 'members:manage'))).toEqual([
      'owner',
      'admin',
    ]);
  });

  it('uses API key scope words for job permissions', () => {
    expect(permissionsOf('viewer')).toEqual([
      'jobs:read',
      'documents:read',
      'evidence:read',
      'inventory:read',
    ]);
  });

  it('grants inventory scopes as the API service does', () => {
    expect(ROLES.filter((r) => can(r, 'inventory:write'))).toEqual([
      'owner',
      'admin',
      'editor',
    ]);
    expect(ROLES.filter((r) => can(r, 'triage:write'))).toEqual([
      'owner',
      'admin',
      'editor',
      'reviewer',
    ]);
    expect(can('billing', 'inventory:read')).toBe(false);
  });

  it('recognises only known roles', () => {
    expect(isRole('admin')).toBe(true);
    expect(isRole('superuser')).toBe(false);
    expect(isRole(undefined)).toBe(false);
  });
});

describe('canChangeRole', () => {
  it('lets an admin manage non-owners', () => {
    expect(
      canChangeRole({
        actor: 'admin',
        current: 'viewer',
        next: 'editor',
        ownerCount: 1,
      }).ok
    ).toBe(true);
  });

  it('stops an admin touching or creating owners', () => {
    expect(
      canChangeRole({
        actor: 'admin',
        current: 'owner',
        next: 'viewer',
        ownerCount: 2,
      }).ok
    ).toBe(false);
    expect(
      canChangeRole({
        actor: 'admin',
        current: 'viewer',
        next: 'owner',
        ownerCount: 1,
      }).ok
    ).toBe(false);
  });

  it('keeps at least one owner', () => {
    expect(
      canChangeRole({
        actor: 'owner',
        current: 'owner',
        next: 'admin',
        ownerCount: 1,
      }).ok
    ).toBe(false);
    expect(
      canChangeRole({
        actor: 'owner',
        current: 'owner',
        next: null,
        ownerCount: 1,
      }).ok
    ).toBe(false);
    expect(
      canChangeRole({
        actor: 'owner',
        current: 'owner',
        next: null,
        ownerCount: 2,
      }).ok
    ).toBe(true);
  });

  it('refuses people without members:manage', () => {
    expect(
      canChangeRole({
        actor: 'editor',
        current: 'viewer',
        next: 'editor',
        ownerCount: 1,
      }).ok
    ).toBe(false);
  });
});
