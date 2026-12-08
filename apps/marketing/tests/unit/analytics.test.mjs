// Unit tests for src/lib/analytics.ts: Cloudflare Web Analytics and search-engine verification.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  bingVerificationFrom,
  cfAnalyticsTokenFrom,
  cfBeaconLoader,
  googleVerificationFrom,
  verificationMetadata,
} from '../../src/lib/analytics.ts';

const TOKEN = '0123456789abcdef0123456789abcdef';

describe('token parsing', () => {
  test('accepts well-formed tokens and normalizes case', () => {
    assert.equal(cfAnalyticsTokenFrom(` ${TOKEN.toUpperCase()} `), TOKEN);
    assert.equal(
      googleVerificationFrom('abcDEF123_-xyzXYZ7890abcd'),
      'abcDEF123_-xyzXYZ7890abcd'
    );
    assert.equal(
      bingVerificationFrom('0123456789abcdef0123456789abcdef'),
      '0123456789ABCDEF0123456789ABCDEF'
    );
  });

  test('rejects unset, short and unsafe values', () => {
    for (const value of [undefined, '', 'abc', `${TOKEN}'`, '"><script>'])
      assert.equal(cfAnalyticsTokenFrom(value), '', String(value));
    assert.equal(googleVerificationFrom('short'), '');
    assert.equal(googleVerificationFrom('a"b'.repeat(10)), '');
    assert.equal(bingVerificationFrom('not-hex'), '');
  });
});

describe('cfBeaconLoader', () => {
  test('loads the beacon only on the canonical host', () => {
    const js = cfBeaconLoader(TOKEN, 'https://makepdfaccessible.com');
    assert.match(js, /^if\(location\.hostname==="makepdfaccessible\.com"\)\{/);
    assert.match(js, /static\.cloudflareinsights\.com\/beacon\.min\.js/);
    assert.ok(js.includes(TOKEN));
  });

  test('runs and sets the beacon config as JSON', () => {
    const js = cfBeaconLoader(TOKEN, 'https://makepdfaccessible.com');
    const added = [];
    const el = {
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
    };
    const document = {
      createElement: () => el,
      body: { appendChild: (node) => added.push(node) },
    };
    new Function('location', 'document', js)(
      { hostname: 'makepdfaccessible.com' },
      document
    );
    assert.equal(added.length, 1);
    assert.deepEqual(JSON.parse(el.attrs['data-cf-beacon']), { token: TOKEN });
    new Function('location', 'document', js)(
      { hostname: 'localhost' },
      document
    );
    assert.equal(added.length, 1, 'no beacon off the canonical host');
  });

  test('renders nothing for a bad token or URL', () => {
    assert.equal(cfBeaconLoader('', 'https://makepdfaccessible.com'), '');
    assert.equal(cfBeaconLoader(TOKEN, 'not a url'), '');
  });
});

describe('verificationMetadata', () => {
  test('includes only the tokens that are set', () => {
    assert.equal(verificationMetadata('', ''), undefined);
    assert.deepEqual(verificationMetadata('g'.repeat(25), ''), {
      google: 'g'.repeat(25),
    });
    assert.deepEqual(verificationMetadata('', 'B'.repeat(32)), {
      other: { 'msvalidate.01': 'B'.repeat(32) },
    });
  });
});
