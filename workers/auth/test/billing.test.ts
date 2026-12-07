import { describe, expect, it } from 'vitest';
import { claimPage, isCheckoutSessionId } from '../src/billing.ts';

describe('checkout session ids', () => {
  it('accepts test and live Checkout Session ids', () => {
    expect(isCheckoutSessionId('cs_test_a1B2c3D4e5F6g7H8')).toBe(true);
    expect(isCheckoutSessionId('cs_live_a1B2c3D4e5F6g7H8')).toBe(true);
  });

  it('refuses anything else', () => {
    for (const value of [
      '',
      'cs_test_',
      'pi_test_a1B2c3D4e5F6g7H8',
      "cs_test_abcdefghijk' OR 1=1",
      'cs_test_' + 'a'.repeat(300),
      42,
      null,
    ]) {
      expect(isCheckoutSessionId(value)).toBe(false);
    }
  });
});

describe('the claim page', () => {
  it('sends a signed-out buyer to sign in and back', () => {
    const page = claimPage();
    expect(page).toContain("'/sign-in?redirect='");
    expect(page).toContain('/v1/billing/claim');
  });
});
