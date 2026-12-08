import { describe, expect, it } from 'vitest';
import { FREE_PAGES, overAllowance } from '../src/allowance.ts';

describe('free page allowance', () => {
  it('is 50 pages', () => {
    expect(FREE_PAGES).toBe(50);
  });

  it('lets a job that fits through and refuses one that does not', () => {
    expect(overAllowance('free', 0, 50)).toBeNull();
    expect(overAllowance('free', 40, 10)).toBeNull();
    expect(overAllowance('free', 40, 11)).toMatch(
      /11 pages .* 10 of its 50 left/
    );
    expect(overAllowance('free', 60, 1)).toMatch(/0 of its 50 left/);
  });

  it('refuses an upload of unknown size only once the pages are used', () => {
    expect(overAllowance('free', 49, null)).toBeNull();
    expect(overAllowance('free', 50, null)).toMatch(/pages are used/);
  });

  it('caps only the free plan; no plan counts as free', () => {
    for (const plan of ['starter', 'team', 'campus', 'system'])
      expect(overAllowance(plan, 10_000, 500)).toBeNull();
    expect(overAllowance(undefined, 50, null)).not.toBeNull();
  });
});
