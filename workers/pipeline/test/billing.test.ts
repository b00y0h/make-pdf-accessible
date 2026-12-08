import { describe, expect, it } from 'vitest';
import {
  SELF_SERVE,
  checkoutParams,
  overageOf,
  planForLookupKey,
  slugFor,
  subscriptionSummary,
  tenantStateFor,
  welcomePage,
} from '../src/billing.ts';
import {
  formEncode,
  stripeSignature,
  verifyStripeSignature,
} from '../src/stripe.ts';

describe('Stripe form encoding', () => {
  it('nests objects and arrays the way Stripe reads them', () => {
    const body = formEncode({
      mode: 'subscription',
      line_items: [{ price: 'price_1', quantity: 1 }, { price: 'price_2' }],
      metadata: { plan: 'starter' },
      skipped: undefined,
    });
    expect(decodeURIComponent(body).split('&')).toEqual([
      'mode=subscription',
      'line_items[0][price]=price_1',
      'line_items[0][quantity]=1',
      'line_items[1][price]=price_2',
      'metadata[plan]=starter',
    ]);
  });

  it('escapes values', () => {
    expect(formEncode({ success_url: 'https://x/?a=1&b={ID}' })).toBe(
      'success_url=https%3A%2F%2Fx%2F%3Fa%3D1%26b%3D%7BID%7D'
    );
  });
});

describe('webhook signatures', () => {
  const secret = 'whsec_test_secret';
  const payload = '{"id":"evt_1"}';
  const now = 1_800_000_000;

  it('accepts a fresh, correct signature', async () => {
    const v1 = await stripeSignature(secret, now, payload);
    expect(
      await verifyStripeSignature(payload, `t=${now},v1=${v1}`, secret, now)
    ).toBe(true);
    // Stripe may list several v1 signatures while a secret rolls.
    expect(
      await verifyStripeSignature(
        payload,
        `t=${now},v1=${'0'.repeat(64)},v1=${v1}`,
        secret,
        now
      )
    ).toBe(true);
  });

  it('refuses a wrong secret, a changed body, an old timestamp or no header', async () => {
    const v1 = await stripeSignature(secret, now, payload);
    const header = `t=${now},v1=${v1}`;
    expect(
      await verifyStripeSignature(payload, header, 'whsec_other', now)
    ).toBe(false);
    expect(
      await verifyStripeSignature('{"id":"evt_2"}', header, secret, now)
    ).toBe(false);
    expect(
      await verifyStripeSignature(payload, header, secret, now + 301)
    ).toBe(false);
    expect(await verifyStripeSignature(payload, null, secret, now)).toBe(false);
    expect(await verifyStripeSignature(payload, `t=${now}`, secret, now)).toBe(
      false
    );
  });
});

describe('the Starter plan', () => {
  const starter = SELF_SERVE.starter!;

  it('matches the pricing review: 1,500 pages a year, monthly or yearly', () => {
    expect(starter.tier).toBe('starter');
    expect(starter.allowancePages).toBe(1500);
    expect(starter.base).toEqual({
      month: 'starter_monthly',
      year: 'starter_yearly',
    });
  });

  it('is found from any of its lookup keys', () => {
    for (const key of [
      'starter_monthly',
      'starter_yearly',
      'starter_overage',
      'starter_overage_yearly',
    ]) {
      expect(planForLookupKey(key)).toBe(starter);
    }
    expect(planForLookupKey('team_monthly')).toBeNull();
    expect(planForLookupKey(null)).toBeNull();
  });

  it('checks out the base price and its metered overage on one interval', () => {
    const params = checkoutParams(
      starter,
      'starter',
      'year',
      { starter_yearly: 'price_y', starter_overage_yearly: 'price_oy' },
      'https://pipeline.example',
      'https://makepdfaccessible.com/pricing/'
    );
    expect(params.mode).toBe('subscription');
    expect(params.line_items).toEqual([
      { price: 'price_y', quantity: 1 },
      { price: 'price_oy' },
    ]);
    expect(params.success_url).toBe(
      'https://pipeline.example/v1/billing/welcome?session_id={CHECKOUT_SESSION_ID}'
    );
    expect(params.custom_fields[0]!.key).toBe('organization');
    expect(params.subscription_data.metadata.plan).toBe('starter');
  });
});

describe('subscriptions', () => {
  it('reads the base price and the period end from the items', () => {
    expect(
      subscriptionSummary({
        id: 'sub_1',
        customer: 'cus_1',
        status: 'active',
        items: {
          data: [
            {
              price: {
                lookup_key: 'starter_overage',
                recurring: { usage_type: 'metered' },
              },
            },
            {
              current_period_end: 1_800_000_000,
              price: {
                lookup_key: 'starter_monthly',
                recurring: { usage_type: 'licensed' },
              },
            },
          ],
        },
      })
    ).toEqual({
      lookupKey: 'starter_monthly',
      periodEnd: new Date(1_800_000_000_000).toISOString(),
    });
  });

  it('maps Stripe statuses to our plan and tenant status', () => {
    const starter = SELF_SERVE.starter!;
    expect(tenantStateFor('active', starter)).toEqual({
      plan: 'starter',
      status: 'active',
    });
    expect(tenantStateFor('trialing', starter).plan).toBe('starter');
    expect(tenantStateFor('past_due', starter)).toEqual({
      plan: 'starter',
      status: 'past_due',
    });
    expect(tenantStateFor('canceled', starter).plan).toBe('free');
    expect(tenantStateFor('unpaid', starter).plan).toBe('free');
    expect(tenantStateFor('incomplete', starter)).toEqual({
      plan: 'free',
      status: 'trial',
    });
    expect(tenantStateFor('active', null).plan).toBe('free');
  });
});

describe('usage', () => {
  it('bills only the pages past the allowance', () => {
    expect(overageOf(1500, 0, 100)).toBe(0);
    expect(overageOf(1500, 1450, 100)).toBe(50);
    expect(overageOf(1500, 1600, 100)).toBe(100);
    expect(overageOf(1500, 1500, 1)).toBe(1);
    expect(overageOf(0, 0, 7)).toBe(7);
  });
});

describe('provisioning', () => {
  it('makes a valid tenant slug from any organization name', () => {
    const re = /^[a-z0-9][a-z0-9-]{1,62}$/;
    for (const name of [
      'Wilmington College',
      'École Normale Supérieure',
      '  --  ',
      '東京大学',
      'A'.repeat(200),
    ]) {
      const slug = slugFor(name, 'ab12cd34');
      expect(slug).toMatch(re);
      expect(slug.endsWith('-ab12cd34')).toBe(true);
    }
    expect(slugFor('Wilmington College', 'ab12cd34')).toBe(
      'wilmington-college-ab12cd34'
    );
  });

  it('sends a paying buyer to the auth Worker to claim their tenant', () => {
    const page = welcomePage('https://auth.example/', 'cs_test_abcdefghijkl');
    expect(page).toContain(
      'href="https://auth.example/billing/claim?session_id=cs_test_abcdefghijkl"'
    );
    expect(welcomePage('https://auth.example', null)).toContain(
      'No payment was taken'
    );
  });
});
