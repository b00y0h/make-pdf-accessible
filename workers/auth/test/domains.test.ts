import { describe, expect, it } from 'vitest';
import {
  emailDomain,
  hasVerificationRecord,
  isConsumerDomain,
  isTestDomain,
  newVerificationToken,
  normalizeDomain,
  parseTxtData,
} from '../src/domains.ts';

describe('domains', () => {
  it('normalises domains and e-mail domains', () => {
    expect(normalizeDomain(' Campus.EDU. ')).toBe('campus.edu');
    expect(normalizeDomain('localhost')).toBeNull();
    expect(normalizeDomain('bad_domain.edu')).toBeNull();
    expect(emailDomain('Ada@StateU.Test')).toBe('stateu.test');
    expect(emailDomain('not-an-address')).toBeNull();
  });

  it('refuses consumer mail domains', () => {
    expect(isConsumerDomain('gmail.com')).toBe(true);
    expect(isConsumerDomain('stateu.edu')).toBe(false);
  });

  it('knows reserved test domains', () => {
    expect(isTestDomain('stateu.test')).toBe(true);
    expect(isTestDomain('example.com')).toBe(true);
    expect(isTestDomain('stateu.edu')).toBe(false);
  });

  it('makes distinct tokens', () => {
    const a = newVerificationToken();
    expect(a).toMatch(/^mpa-verify=[A-Za-z0-9]{20,}$/);
    expect(newVerificationToken()).not.toBe(a);
  });

  it('joins split TXT strings', () => {
    expect(parseTxtData('"mpa-verify=abc" "def"')).toBe('mpa-verify=abcdef');
    expect(parseTxtData('"say \\"hi\\""')).toBe('say "hi"');
  });

  it('checks the TXT record over DNS over HTTPS', async () => {
    const asked: string[] = [];
    const fetcher = (async (url: string) => {
      asked.push(url);
      return new Response(
        JSON.stringify({
          Status: 0,
          Answer: [{ type: 16, data: '"mpa-verify=tok"' }],
        })
      );
    }) as unknown as typeof fetch;
    expect(
      await hasVerificationRecord('campus.edu', 'mpa-verify=tok', fetcher)
    ).toBe(true);
    expect(
      await hasVerificationRecord('campus.edu', 'mpa-verify=other', fetcher)
    ).toBe(false);
    expect(asked[0]).toContain('name=_mpa-verify.campus.edu');
  });
});
