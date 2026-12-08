import { describe, expect, it } from 'vitest';
import {
  type CodeContents,
  approveHtml,
  backToSite,
  isConnectPath,
  openCode,
  readConnectRequest,
  s256,
  sealCode,
} from '../src/connect.ts';
import type { Env } from '../src/env.ts';

const env = { WEBHOOK_KEK: '11'.repeat(32) } as unknown as Env;
const verifier = 'v'.repeat(43) + '-verifier_0123';

async function request(extra: Record<string, string> = {}) {
  return new URLSearchParams({
    site_url: 'https://www.example.edu/',
    site_name: 'Example College',
    return_url:
      'https://www.example.edu/wp-admin/admin-post.php?action=make_pdf_accessible_connect_return',
    webhook_url:
      'https://www.example.edu/wp-json/make-pdf-accessible/v1/webhook',
    state: 's'.repeat(32),
    code_challenge: await s256(verifier),
    code_challenge_method: 'S256',
    ...extra,
  });
}

const contents = async (exp: number): Promise<CodeContents> => ({
  v: 1,
  k: 'mpa_conn_abc',
  w: 'whsec_abc',
  connector: {
    id: 'c1',
    external_id: 'https://www.example.edu',
    name: 'Example',
  },
  account: { email: 'webmaster@example.edu' },
  tenant: { id: 't1', name: 'Example College', plan: 'free' },
  challenge: await s256(verifier),
  exp,
});

describe('connect request', () => {
  it('routes only the connect paths', () => {
    expect(isConnectPath('/connect/wordpress')).toBe(true);
    expect(isConnectPath('/v1/connect/token')).toBe(true);
    expect(isConnectPath('/v1/connectors')).toBe(false);
  });

  it('reads the site, the way back and PKCE', async () => {
    const req = readConnectRequest(await request());
    expect(req.siteUrl).toBe('https://www.example.edu');
    expect(req.mode).toBe('signup');
    expect(req.webhookUrl).toContain('/wp-json/');
    const back = new URL(backToSite(req, { code: 'abc' }));
    expect(back.searchParams.get('action')).toBe(
      'make_pdf_accessible_connect_return'
    );
    expect(back.searchParams.get('code')).toBe('abc');
    expect(back.searchParams.get('state')).toBe('s'.repeat(32));
  });

  it('sends people back only to the site being connected', async () => {
    expect(() => readConnectRequest(new URLSearchParams())).toThrow();
    const params = await request({ return_url: 'https://evil.example/' });
    expect(() => readConnectRequest(params)).toThrow(/return_url/);
    const hook = await request({ webhook_url: 'https://evil.example/hook' });
    expect(() => readConnectRequest(hook)).toThrow(/webhook_url/);
    const plain = await request({ code_challenge_method: 'plain' });
    expect(() => readConnectRequest(plain)).toThrow(/S256/);
    const js = await request({ site_url: 'javascript:alert(1)' });
    expect(() => readConnectRequest(js)).toThrow();
  });
});

describe('connect code', () => {
  it('computes the S256 challenge as the plugin does (RFC 7636 appendix B)', async () => {
    expect(await s256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    );
  });

  it('opens only with the right verifier, before it expires', async () => {
    const now = Date.now();
    const code = await sealCode(
      env,
      await contents(Math.floor(now / 1000) + 300)
    );
    expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(code).not.toContain('mpa_conn');
    const opened = await openCode(env, code, verifier, now);
    expect(opened.k).toBe('mpa_conn_abc');
    await expect(openCode(env, code, 'x'.repeat(43), now)).rejects.toThrow(
      /does not match/
    );
    await expect(openCode(env, code, verifier, now + 301_000)).rejects.toThrow(
      /expired/
    );
    const forged =
      code.slice(0, -4) + (code.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect(openCode(env, forged, verifier, now)).rejects.toThrow(
      /not valid/
    );
  });
});

describe('approve page', () => {
  it('escapes what the site sent', async () => {
    const req = readConnectRequest(
      await request({ site_name: '<script>alert(1)</script>' })
    );
    const html = approveHtml({
      req,
      email: 'ada@example.edu',
      tenant: { name: 'ada', kind: 'other', plan: 'free' },
      reconnect: false,
      canManage: true,
      signIn: 'http://localhost:8788/sign-in',
    });
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Approve and connect');
    expect(html).toContain('Free plan');
  });
});
