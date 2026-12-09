import { describe, expect, it } from 'vitest';
import { accountPage, signInPage, totpQrResponse } from '../src/pages.ts';

const qr = (body: unknown) =>
  totpQrResponse(
    new Request('http://x/account', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );

describe('hosted pages', () => {
  it('draws the authenticator QR code as SVG', async () => {
    const res = await qr({
      totpURI:
        'otpauth://totp/Make%20PDF%20Accessible:a%40b.c?secret=JBSWY3DPEHPK3PXP',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    expect(await res.text()).toMatch(/^<svg/);
  });

  it.each([
    {},
    { totpURI: 'https://evil.example' },
    { totpURI: `otpauth://totp/${'a'.repeat(600)}` },
  ])('refuses anything but an otpauth TOTP URI: %j', async (body) => {
    expect((await qr(body)).status).toBe(400);
  });

  it('keeps redirects to trusted origins only, and escapes them into the script', () => {
    const page = accountPage({
      trustedOrigins: ['https://dash.example</script>'],
    });
    expect(page).toContain('https://dash.example\\u003c/script>');
    expect(page).not.toContain('dash.example</script>');
  });

  it('puts both pages on the shared theme', () => {
    for (const page of [
      accountPage(),
      signInPage({ local: false, trustedOrigins: [] }),
    ]) {
      expect(page).toContain('class="brand"');
      expect(page).toContain('--accent: #1f6457');
    }
  });
});
