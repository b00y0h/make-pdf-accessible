import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEY_SCOPES,
  KEY_SCOPES,
  checkExpiry,
  checkName,
  checkScopes,
  isApiKeyPath,
  newApiKey,
} from '../src/apikeys.ts';
import { presentedApiKey } from '../src/auth.ts';

const ADMIN = [
  'jobs:read',
  'jobs:write',
  'documents:read',
  'evidence:read',
  'inventory:read',
  'inventory:write',
  'connectors:manage',
];

describe('API key scopes', () => {
  it('defaults to running jobs and reading results', () => {
    expect(checkScopes(undefined, ADMIN)).toEqual(DEFAULT_KEY_SCOPES);
  });

  it('never offers a management scope', () => {
    expect(KEY_SCOPES.some((s) => s.endsWith(':manage'))).toBe(false);
    expect(() => checkScopes(['connectors:manage'], ADMIN)).toThrow(
      /scopes are/
    );
    expect(() => checkScopes(['admin'], ADMIN)).toThrow();
  });

  it('never gives a key more than its maker holds', () => {
    const viewer = ['jobs:read', 'documents:read', 'inventory:read'];
    expect(() => checkScopes(['jobs:write'], viewer)).toThrow(/do not have/);
    expect(checkScopes(undefined, viewer)).toEqual([
      'jobs:read',
      'documents:read',
      'evidence:read',
    ]);
  });

  it('refuses an empty or malformed list and drops repeats', () => {
    expect(() => checkScopes([], ADMIN)).toThrow();
    expect(() => checkScopes('jobs:read', ADMIN)).toThrow();
    expect(checkScopes(['jobs:read', 'jobs:read'], ADMIN)).toEqual([
      'jobs:read',
    ]);
  });
});

describe('API key fields', () => {
  it('wants a short name', () => {
    expect(checkName('  CI uploads ')).toBe('CI uploads');
    expect(() => checkName('')).toThrow();
    expect(() => checkName('x'.repeat(101))).toThrow();
  });

  it('takes an optional expiry in whole days', () => {
    expect(checkExpiry(undefined)).toBeNull();
    expect(checkExpiry(90)).toBe(90);
    expect(() => checkExpiry(0)).toThrow();
    expect(() => checkExpiry(1.5)).toThrow();
    expect(() => checkExpiry(10_000)).toThrow();
  });

  it('makes keys the jobs API recognises', () => {
    const key = newApiKey();
    expect(key).toMatch(/^mpa_[0-9a-f]{48}$/);
    const request = new Request('https://x/v1/jobs', {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(presentedApiKey(request)).toBe(key);
  });

  it('routes only its own paths', () => {
    expect(isApiKeyPath('/v1/api-keys')).toBe(true);
    expect(isApiKeyPath('/v1/api-keys/abc/revoke')).toBe(true);
    expect(isApiKeyPath('/v1/api-keysx')).toBe(false);
  });
});
