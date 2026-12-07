import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.ts';
import {
  BACKOFF_SECONDS,
  MAX_ATTEMPTS,
  checkEndpointUrl,
  decryptSecret,
  encryptSecret,
  isWebhookPath,
  newSecret,
  retryDelay,
  signatureHeader,
  verifySignature,
} from '../src/webhooks.ts';

const env = { WEBHOOK_KEK: 'ab'.repeat(32) } as unknown as Env;
const ENDPOINT = '00000000-0000-4000-8000-0000000000aa';

describe('signatures', () => {
  it('uses the t=, v1= format over "<t>.<body>"', async () => {
    const header = await signatureHeader(
      'whsec_test',
      '{"a":1}',
      1_700_000_000
    );
    // Known answer: openssl dgst -sha256 -hmac whsec_test over '1700000000.{"a":1}'.
    expect(header).toBe(
      't=1700000000, v1=38877139021993b830af32feea6e18a8da83eb2f6e49ee50bd9e4cf4ca4d3789'
    );
  });

  it('verifies its own signatures and refuses tampering or old ones', async () => {
    const now = 1_700_000_000;
    const header = await signatureHeader('s3cret', 'body', now);
    expect(await verifySignature('s3cret', 'body', header, now + 60)).toBe(
      true
    );
    expect(await verifySignature('s3cret', 'body!', header, now)).toBe(false);
    expect(await verifySignature('other', 'body', header, now)).toBe(false);
    expect(await verifySignature('s3cret', 'body', header, now + 301)).toBe(
      false
    );
    expect(await verifySignature('s3cret', 'body', 'v1=abc', now)).toBe(false);
  });
});

describe('secrets at rest', () => {
  it('round-trips and binds the ciphertext to its endpoint', async () => {
    const secret = newSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const sealed = await encryptSecret(env, ENDPOINT, secret);
    expect(await decryptSecret(env, ENDPOINT, sealed)).toBe(secret);
    await expect(
      decryptSecret(env, '00000000-0000-4000-8000-0000000000bb', sealed)
    ).rejects.toThrow();
  });

  it('refuses to work without a key', async () => {
    await expect(encryptSecret({} as Env, ENDPOINT, 'x')).rejects.toThrow(
      /WEBHOOK_KEK/
    );
  });
});

describe('retries', () => {
  it('backs off for most of a day, each delay within a Queue limit', () => {
    const total = BACKOFF_SECONDS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(20 * 3600);
    expect(total).toBeLessThanOrEqual(24 * 3600);
    expect(Math.max(...BACKOFF_SECONDS)).toBeLessThanOrEqual(43_200);
    expect(retryDelay(1)).toBe(BACKOFF_SECONDS[0]);
    expect(retryDelay(MAX_ATTEMPTS - 1)).toBe(43_200);
    expect(retryDelay(MAX_ATTEMPTS)).toBeNull();
  });
});

describe('endpoint URLs', () => {
  it('wants https on a public host, except locally', () => {
    expect(checkEndpointUrl('https://hooks.example.edu/mpa#x', false)).toBe(
      'https://hooks.example.edu/mpa'
    );
    for (const bad of [
      'http://hooks.example.edu/',
      'https://localhost/x',
      'https://10.0.0.5/x',
      'https://192.168.1.2/x',
      'https://[::1]/x',
      'https://user:pw@hooks.example.edu/',
      'ftp://hooks.example.edu/',
      'not a url',
      42,
    ])
      expect(() => checkEndpointUrl(bad, false)).toThrow();
    expect(checkEndpointUrl('http://127.0.0.1:9999/hook', true)).toBe(
      'http://127.0.0.1:9999/hook'
    );
  });

  it('routes /v1/webhooks only', () => {
    expect(isWebhookPath('/v1/webhooks/endpoints')).toBe(true);
    expect(isWebhookPath('/v1/webhooksx')).toBe(false);
  });
});
