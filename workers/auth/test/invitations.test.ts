import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.ts';
import {
  inviteMail,
  inviteUrl,
  isInviteToken,
  newInviteToken,
  usable,
  invitePage,
} from '../src/invitations.ts';

const env = (extra: Partial<Env> = {}): Env =>
  ({
    ENVIRONMENT: 'staging',
    AUTH_BASE_URL: 'https://app.example',
    ...extra,
  }) as Env;

describe('invitation tokens', () => {
  it('are 32 random bytes in base64url', () => {
    const a = newInviteToken();
    expect(isInviteToken(a)).toBe(true);
    expect(a).not.toBe(newInviteToken());
    expect(isInviteToken('short')).toBe(false);
    expect(isInviteToken(`${a.slice(0, 42)}+`)).toBe(false);
  });
});

describe('inviteUrl', () => {
  it('opens the invite page on the app host', () => {
    expect(
      inviteUrl(env({ AUTH_BASE_URL: 'https://app.example/' }), 'tok')
    ).toBe('https://app.example/invite?token=tok');
    expect(inviteUrl(env(), 'a b')).toBe(
      'https://app.example/invite?token=a%20b'
    );
  });
});

describe('inviteMail', () => {
  it('names the organization, inviter and role, and escapes HTML', () => {
    const mail = inviteMail(
      env(),
      'new@example.edu',
      'Acme <College>',
      'boss@example.edu',
      'admin',
      'https://app.example/invite?token=x'
    );
    expect(mail.subject).toBe(
      '[staging] Join Acme <College> on Make PDF Accessible'
    );
    expect(mail.text).toContain('as an admin');
    expect(mail.text).toContain('https://app.example/invite?token=x');
    expect(mail.html).toContain('Acme &#60;College&#62;');
    expect(mail.html).not.toContain('<College>');
  });
});

describe('usable', () => {
  const base = {
    id: 'i',
    tenant_id: 't',
    role: 'editor',
    expires_at: '2030-01-01T00:00:00Z',
    accepted_at: null,
    revoked_at: null,
  };
  const now = new Date('2026-12-17T00:00:00Z');
  it('accepts an open invitation', () => {
    expect(usable(base, now)).toBeNull();
  });
  it.each([
    [undefined, 404],
    [{ ...base, revoked_at: '2026-12-01' }, 404],
    [{ ...base, accepted_at: '2026-12-01' }, 409],
    [{ ...base, expires_at: '2026-12-16T00:00:00Z' }, 410],
  ])('refuses %o with %i', (row, status) => {
    expect(usable(row, now)?.status).toBe(status);
  });
});

describe('invitePage', () => {
  it('sends people to the dashboard it is given, safely quoted', () => {
    expect(invitePage()).toContain('const dashboard = "/dashboard";');
    const page = invitePage('https://dash.example/</script>');
    expect(page).not.toContain('dash.example/</script>');
  });
});

describe('looksLikeEmail', () => {
  it('takes one @ and a dotted domain, quickly on hostile input', async () => {
    const { looksLikeEmail } = await import('../src/tenants.ts');
    expect(looksLikeEmail('a@b.co')).toBe(true);
    for (const bad of ['a@b', '@b.co', 'a@.co', 'a@b.', 'a b@c.co', 'a@b@c.co'])
      expect(looksLikeEmail(bad)).toBe(false);
    const start = Date.now();
    expect(looksLikeEmail('a@' + '!.'.repeat(100_000))).toBe(false);
    expect(Date.now() - start).toBeLessThan(100);
  });
});
