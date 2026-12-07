import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MANUAL_CENTS_PER_PAGE,
  PRICE_PER_PAGE_CENTS,
  estimate,
  pricePerPage,
} from '../src/pricing.ts';

const costPy = readFileSync(
  fileURLToPath(import.meta.url).replace(
    /workers\/pipeline\/test\/pricing\.test\.ts$/,
    'services/triage/src/mpa_triage/cost.py'
  ),
  'utf8'
);

describe('prices', () => {
  it('match services/triage cost.py', () => {
    for (const [plan, prices] of Object.entries(PRICE_PER_PAGE_CENTS)) {
      const line = costPy.match(new RegExp(`"${plan}": \\{([^}]*)\\}`));
      expect(line, plan).not.toBeNull();
      for (const [path, cents] of Object.entries(prices)) {
        expect(line![1]).toContain(`"${path}": ${cents}`);
      }
    }
    expect(costPy).toContain(
      `MANUAL_CENTS_PER_PAGE: Final = ${MANUAL_CENTS_PER_PAGE}`
    );
  });

  it('prices only the paid paths, and a review as its proposal', () => {
    expect(pricePerPage('convert_html', 'campus')).toBe(60);
    expect(pricePerPage('remediate_pdf', 'team')).toBe(95);
    expect(pricePerPage('delete', 'team')).toBe(0);
    expect(pricePerPage('review', 'team', 'remediate_pdf')).toBe(95);
    expect(pricePerPage('review', 'team', null)).toBe(0);
    expect(pricePerPage('remediate_pdf', 'unknown-plan')).toBe(95);
  });

  it('estimates nothing without a page count', () => {
    expect(estimate('remediate_pdf', 'team', 10)).toEqual([950, 5000]);
    expect(estimate('remediate_pdf', 'team', null)).toEqual([0, 0]);
  });
});
