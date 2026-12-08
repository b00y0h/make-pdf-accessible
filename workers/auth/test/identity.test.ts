import { describe, expect, it } from 'vitest';
import { isSsoPath } from '../src/auth.ts';
import {
  type Membership,
  mfaRequired,
  pickActive,
  untilEnrolled,
} from '../src/identity.ts';

const m = (tenantId: string, role: Membership['role']): Membership => ({
  tenantId,
  slug: tenantId,
  name: tenantId,
  role,
  plan: 'team',
});

describe('pickActive', () => {
  const list = [
    m('aaaaaaaa-0000-4000-8000-000000000001', 'owner'),
    m('bbbbbbbb-0000-4000-8000-000000000002', 'viewer'),
  ];

  it('defaults to the first membership (owned first)', () => {
    expect(pickActive(list, null)).toMatchObject({
      tenantId: list[0]!.tenantId,
      role: 'owner',
    });
  });

  it('honours a requested tenant the person belongs to', () => {
    const active = pickActive(list, 'BBBBBBBB-0000-4000-8000-000000000002');
    expect(active).toMatchObject({ role: 'viewer' });
    expect(active !== 'forbidden' && active?.permissions).toContain(
      'jobs:read'
    );
  });

  it('refuses a tenant the person does not belong to', () => {
    expect(pickActive(list, 'cccccccc-0000-4000-8000-000000000003')).toBe(
      'forbidden'
    );
  });

  it('has nothing to pick for someone with no tenants', () => {
    expect(pickActive([], null)).toBeNull();
  });
});

describe('isSsoPath', () => {
  it('matches the OIDC callback and the SAML ACS only', () => {
    expect(isSsoPath('/sso/callback/northwind')).toBe(true);
    expect(isSsoPath('/sso/saml2/sp/acs/stateu')).toBe(true);
    expect(isSsoPath('/sign-up/email')).toBe(false);
    expect(isSsoPath('/callback/google')).toBe(false);
    expect(isSsoPath(undefined)).toBe(false);
  });
});

describe('two-step sign-in', () => {
  const owner = (plan: string) => ({ role: 'owner' as const, plan });

  it('is required of password owners, admins and billing staff on institutional plans', () => {
    for (const plan of ['team', 'campus', 'system'])
      expect(mfaRequired([owner(plan)], true)).toBe(true);
    expect(mfaRequired([{ role: 'admin', plan: 'team' }], true)).toBe(true);
    expect(mfaRequired([{ role: 'billing', plan: 'campus' }], true)).toBe(true);
  });

  it('is not required of editors, of SSO-only people, or on free and Starter', () => {
    expect(mfaRequired([{ role: 'editor', plan: 'team' }], true)).toBe(false);
    expect(mfaRequired([owner('team')], false)).toBe(false);
    expect(mfaRequired([owner('free'), owner('starter')], true)).toBe(false);
    expect(mfaRequired([], true)).toBe(false);
  });

  it('withholds every permission until it is on', () => {
    const active = {
      tenantId: 't',
      role: 'owner' as const,
      permissions: ['jobs:write' as const],
    };
    expect(untilEnrolled(active, { required: true, enabled: false })).toEqual({
      ...active,
      permissions: [],
      mfaEnrollmentRequired: true,
    });
    expect(untilEnrolled(active, { required: true, enabled: true })).toBe(
      active
    );
    expect(untilEnrolled(active, { required: false, enabled: false })).toBe(
      active
    );
    expect(untilEnrolled(null, { required: true, enabled: false })).toBeNull();
  });
});
