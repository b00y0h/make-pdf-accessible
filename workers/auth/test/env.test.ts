import { describe, expect, it } from 'vitest';
import { secretText } from '../src/env.ts';

describe('secretText', () => {
  it('reads a plain setting or a Secrets Store binding alike', async () => {
    expect(await secretText('pem')).toBe('pem');
    expect(await secretText({ get: async () => 'stored' })).toBe('stored');
  });

  it('treats an unset or empty value as missing', async () => {
    expect(await secretText(undefined)).toBeUndefined();
    expect(await secretText('')).toBeUndefined();
    expect(await secretText({ get: async () => '' })).toBeUndefined();
  });
});
