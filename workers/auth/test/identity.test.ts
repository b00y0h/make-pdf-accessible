import { describe, expect, it } from 'vitest';
import { isSsoPath } from '../src/auth.ts';
import { type Membership, pickActive } from '../src/identity.ts';

const m = (tenantId: string, role: Membership['role']): Membership => ({
  tenantId,
  slug: tenantId,
  name: tenantId,
  role,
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
