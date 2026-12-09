import { describe, expect, it } from 'vitest';
import { addYears, retentionDays } from '../src/retention.ts';

describe('retention periods', () => {
  it('adds calendar years', () => {
    const from = new Date('2026-12-09T19:00:00Z');
    expect(addYears(from, 3).toISOString()).toBe('2029-12-09T19:00:00.000Z');
    expect(addYears(from, 7).toISOString()).toBe('2033-12-09T19:00:00.000Z');
  });

  it('keeps 29 February in February, as Postgres does', () => {
    const leap = new Date('2028-02-29T00:00:00Z');
    expect(addYears(leap, 1).toISOString()).toBe('2029-02-28T00:00:00.000Z');
    expect(addYears(leap, 4).toISOString()).toBe('2032-02-29T00:00:00.000Z');
  });

  it('turns years into the whole days the evidence step takes, never fewer', () => {
    const now = new Date('2026-12-09T19:00:00Z');
    // 2027 is common, 2028 a leap year: 365 + 366 + 365.
    expect(retentionDays(now, 3)).toBe(1096);
    expect(retentionDays(now, 1)).toBe(365);
  });
});
