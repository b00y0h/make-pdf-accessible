import { describe, expect, it } from 'vitest';
import { matchInventoryRoute } from '../src/inventory.ts';
import { isSchedule, nextCrawlAt } from '../src/schedules.ts';

const SITE = '5b0e2c1a-8d4f-4a77-9c1e-2f3b4c5d6e7f';
const at = (iso: string) => new Date(iso);

describe('schedules', () => {
  it('accepts only daily, weekly and monthly', () => {
    expect(['daily', 'weekly', 'monthly'].every(isSchedule)).toBe(true);
    expect(isSchedule('hourly')).toBe(false);
    expect(isSchedule('0 3 * * *')).toBe(false);
    expect(isSchedule(null)).toBe(false);
  });

  it('moves a daily or weekly site on by whole days', () => {
    const from = at('2026-12-31T05:17:00Z');
    expect(nextCrawlAt('daily', from).toISOString()).toBe(
      '2027-01-01T05:17:00.000Z'
    );
    expect(nextCrawlAt('weekly', from).toISOString()).toBe(
      '2027-01-07T05:17:00.000Z'
    );
  });

  it('keeps the day of the month, clamped to short months', () => {
    expect(
      nextCrawlAt('monthly', at('2026-12-15T10:00:00Z')).toISOString()
    ).toBe('2027-01-15T10:00:00.000Z');
    expect(
      nextCrawlAt('monthly', at('2027-01-31T10:00:00Z')).toISOString()
    ).toBe('2027-02-28T10:00:00.000Z');
    expect(
      nextCrawlAt('monthly', at('2028-01-31T10:00:00Z')).toISOString()
    ).toBe('2028-02-29T10:00:00.000Z');
  });

  it('does not change the time it was given', () => {
    const from = at('2026-12-07T00:00:00Z');
    nextCrawlAt('monthly', from);
    expect(from.toISOString()).toBe('2026-12-07T00:00:00.000Z');
  });

  it('routes PATCH on a site to the update', () => {
    expect(matchInventoryRoute('PATCH', `/v1/sites/${SITE}`)).toEqual({
      kind: 'update_site',
      siteId: SITE,
    });
    expect(matchInventoryRoute('PATCH', `/v1/sites/${SITE}/inventory`)).toBe(
      null
    );
  });
});
