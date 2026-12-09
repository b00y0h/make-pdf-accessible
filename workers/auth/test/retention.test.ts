import { describe, expect, it } from 'vitest';
import { validRetentionYears } from '../src/tenants.ts';

describe('evidence retention input', () => {
  it('takes whole years from 1 to 7', () => {
    expect(validRetentionYears(1)).toBe(1);
    expect(validRetentionYears(7)).toBe(7);
  });

  it.each([0, 8, 3.5, '5', null, undefined])('refuses %s', (value) => {
    expect(() => validRetentionYears(value)).toThrow(/1 to 7/);
  });
});
