import { describe, expect, it } from 'vitest';
import { presentedApiKey, requirePermission, sha256Hex } from '../src/auth.ts';

const req = (headers: Record<string, string>) =>
  new Request('https://x/v1/jobs', { headers });

describe('presentedApiKey', () => {
  it('reads a key from Authorization or X-API-Key', () => {
    expect(presentedApiKey(req({ authorization: 'Bearer mpa_abc' }))).toBe(
      'mpa_abc'
    );
    expect(
      presentedApiKey(req({ authorization: 'bearer accesspdf_xyz' }))
    ).toBe('accesspdf_xyz');
    expect(presentedApiKey(req({ 'x-api-key': ' mpa_k ' }))).toBe('mpa_k');
  });

  it('leaves session tokens to the auth Worker', () => {
    expect(
      presentedApiKey(req({ authorization: 'Bearer C6H3HCbno6soLtK4' }))
    ).toBeNull();
    expect(
      presentedApiKey(req({ cookie: 'better-auth.session_token=x' }))
    ).toBeNull();
  });
});

describe('sha256Hex', () => {
  it('is the lower-case hex SHA-256 that services/db stores for API keys', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });
});

describe('requirePermission', () => {
  const viewer = {
    kind: 'session' as const,
    tenantId: 't',
    userId: 'u',
    permissions: ['jobs:read'],
  };

  it('allows what the permissions list allows', () => {
    expect(() => requirePermission(viewer, 'jobs:read')).not.toThrow();
  });

  it('refuses the rest with 403', () => {
    expect(() => requirePermission(viewer, 'jobs:write')).toThrow(/jobs:write/);
  });
});
