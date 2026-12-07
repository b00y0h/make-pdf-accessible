import { describe, expect, it } from '@jest/globals';
import {
  applyWhatIf,
  decisionLabel,
  formatUsd,
  type TriageSummary,
} from '@/lib/inventory';

const totals = (items: number, pages: number, cost: number) => ({
  items,
  pages,
  unknown_pages: 0,
  estimated_cost_cents: cost,
  estimated_manual_cost_cents: pages * 500,
});

const summary: TriageSummary = {
  plan: 'team',
  items: 20,
  pages: 400,
  estimated_cost_cents: 23750,
  estimated_manual_cost_cents: 125000,
  by_decision: {
    remediate_pdf: totals(5, 150, 14250),
    convert_html: totals(2, 50, 4750),
    review: totals(3, 50, 4750),
    delete: totals(6, 100, 0),
    archive: totals(4, 50, 0),
  },
};

describe('triage what-if', () => {
  it('totals the paid paths by default', () => {
    expect(
      applyWhatIf(summary, { excludeReview: false, keepRetired: false })
    ).toEqual({
      pages: 250,
      cost: 23750,
      manual: 125000,
      saved: 101250,
    });
  });

  it('can leave out review and keep retired documents', () => {
    expect(
      applyWhatIf(summary, { excludeReview: true, keepRetired: false }).pages
    ).toBe(200);
    const kept = applyWhatIf(summary, {
      excludeReview: false,
      keepRetired: true,
    });
    expect(kept.pages).toBe(400);
    expect(kept.cost).toBe(23750 + 150 * 95);
  });

  it('copes with a site that has nothing to fix', () => {
    const empty = { ...summary, by_decision: { delete: totals(1, 3, 0) } };
    expect(
      applyWhatIf(empty, { excludeReview: true, keepRetired: true })
    ).toEqual({
      pages: 3,
      cost: 0,
      manual: 1500,
      saved: 1500,
    });
  });
});

describe('labels', () => {
  it('names decisions in plain words', () => {
    expect(decisionLabel('convert_html')).toBe('Convert to HTML');
    expect(decisionLabel(null)).toBe('Not triaged yet');
    expect(decisionLabel('something_new')).toBe('something_new');
    expect(formatUsd(1234)).toBe('$12.34');
    expect(formatUsd(12_345_600)).toBe('$123,456');
  });
});
