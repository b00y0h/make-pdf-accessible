import { describe, expect, it } from 'vitest';
import { overAllowance } from '../src/allowance.ts';
import { FALLBACK_LIMITS, asTier } from '../src/limits.ts';

const limits = (plan: string | undefined) => FALLBACK_LIMITS[asTier(plan)];

describe('free page allowance', () => {
  it('is 50 pages, once', () => {
    expect(FALLBACK_LIMITS.free.includedPages).toBe(50);
    expect(FALLBACK_LIMITS.free.includedPer).toBe('once');
  });

  it('lets a job that fits through and refuses one that does not', () => {
    expect(overAllowance(limits('free'), 0, 50)).toBeNull();
    expect(overAllowance(limits('free'), 40, 10)).toBeNull();
    expect(overAllowance(limits('free'), 40, 11)).toMatch(
      /11 pages .* 10 of its 50 left/
    );
    expect(overAllowance(limits('free'), 60, 1)).toMatch(/0 of its 50 left/);
  });

  it('refuses an upload of unknown size only once the pages are used', () => {
    expect(overAllowance(limits('free'), 49, null)).toBeNull();
    expect(overAllowance(limits('free'), 50, null)).toMatch(/pages are used/);
  });

  it('caps only plans whose pages are included once; no plan counts as free', () => {
    for (const plan of ['starter', 'team', 'campus', 'system'])
      expect(overAllowance(limits(plan), 10_000, 500)).toBeNull();
    expect(overAllowance(limits(undefined), 50, null)).not.toBeNull();
  });

  it('follows the limits it is given', () => {
    const raised = { ...FALLBACK_LIMITS.free, includedPages: 100 };
    expect(overAllowance(raised, 60, 40)).toBeNull();
    expect(overAllowance(raised, 60, 41)).toMatch(/40 of its 100 left/);
  });
});
