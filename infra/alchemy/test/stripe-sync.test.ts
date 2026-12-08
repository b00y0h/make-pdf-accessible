import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script, no types
import * as sync from '../scripts/stripe-sync.mjs';

interface Product {
  id: string;
  name: string;
  prices: [string, number, { interval: string; metered?: boolean } | null][];
}
const CATALOGUE = sync.CATALOGUE as Product[];
const keys = CATALOGUE.flatMap((p) => p.prices.map(([key]) => key));

describe('the Stripe catalogue', () => {
  it('has each lookup key once', () => {
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('prices Starter as the pricing review agreed', () => {
    const price = (key: string) =>
      CATALOGUE.flatMap((p) => p.prices).find(([k]) => k === key);
    expect(price('starter_monthly')?.slice(1)).toEqual([
      14_900,
      { interval: 'month' },
    ]);
    expect(price('starter_yearly')?.slice(1)).toEqual([
      149_000,
      { interval: 'year' },
    ]);
    expect(price('starter_overage')?.slice(1)).toEqual([
      95,
      { interval: 'month', metered: true },
    ]);
    expect(price('starter_overage_yearly')?.slice(1)).toEqual([
      95,
      { interval: 'year', metered: true },
    ]);
  });

  it('holds every lookup key the pipeline Worker checks out with', () => {
    const billing = readFileSync(
      new URL('../../../workers/pipeline/src/billing.ts', import.meta.url),
      'utf8'
    );
    const used = [
      ...billing.matchAll(/'((?:starter|team|campus)_[a-z_]+)'/g),
    ].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const key of used) expect(keys).toContain(key);
  });

  it('subscribes the webhook to what the Worker handles', () => {
    expect(sync.WEBHOOK_EVENTS).toEqual([
      'checkout.session.completed',
      'customer.subscription.created',
      'customer.subscription.updated',
      'customer.subscription.deleted',
    ]);
    expect(sync.METER_EVENT).toBe('pages_processed');
  });
});

describe('stripe-sync helpers', () => {
  it('form-encodes nested values', () => {
    expect(
      decodeURIComponent(
        sync.formEncode({
          recurring: { interval: 'month', usage_type: 'metered' },
          lookup_keys: ['a', 'b'],
          enabled_events: ['x'],
        })
      ).split('&')
    ).toEqual([
      'recurring[interval]=month',
      'recurring[usage_type]=metered',
      'lookup_keys[0]=a',
      'lookup_keys[1]=b',
      'enabled_events[0]=x',
    ]);
  });

  it('keeps a matching price and replaces a changed one', () => {
    const metered = {
      unit_amount: 95,
      currency: 'usd',
      type: 'recurring',
      recurring: { interval: 'month', usage_type: 'metered' },
    };
    expect(
      sync.priceMatches(metered, 95, { interval: 'month', metered: true })
    ).toBe(true);
    expect(
      sync.priceMatches(metered, 90, { interval: 'month', metered: true })
    ).toBe(false);
    expect(
      sync.priceMatches(metered, 95, { interval: 'year', metered: true })
    ).toBe(false);
    expect(sync.priceMatches(metered, 95, { interval: 'month' })).toBe(false);
    expect(
      sync.priceMatches(
        { unit_amount: 90_000, currency: 'usd', type: 'one_time' },
        90_000,
        null
      )
    ).toBe(true);
  });

  it('refuses a live key without --live, and runs nothing without a key', async () => {
    await expect(
      sync.main(['--stage', 'dev'], { STRIPE_SECRET_KEY: 'sk_live_x' })
    ).rejects.toThrow('--live');
    await expect(sync.main(['--stage', 'dev'], {})).rejects.toThrow(
      'STRIPE_SECRET_KEY'
    );
  });
});
