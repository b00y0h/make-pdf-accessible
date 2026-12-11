/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import type { TriageSummary } from '@/lib/inventory';
import { crawlProgress, roughly, upsellFor } from '@/lib/upsell';

const crawl = {
  id: 'c',
  status: 'running' as const,
  pages_fetched: 120,
  pdfs_found: 30,
  pdfs_new: 0,
  pdfs_changed: 0,
  pdfs_removed: 0,
  errors: 2,
  started_at: '2026-12-11T15:00:00Z',
  finished_at: null,
};

const totals = (items: number, pages: number, cents: number) => ({
  items,
  pages,
  unknown_pages: 0,
  estimated_cost_cents: cents,
  estimated_manual_cost_cents: cents * 10,
});

const summary = (
  plan: string,
  by: TriageSummary['by_decision']
): TriageSummary => ({
  plan,
  items: 0,
  pages: 0,
  estimated_cost_cents: 0,
  estimated_manual_cost_cents: 0,
  by_decision: by,
});

describe('crawl progress', () => {
  it('measures links checked against links found, with a rough time to go', () => {
    expect(
      crawlProgress({
        ...crawl,
        queue: { found: 400, pending: 100, failed: 2, eta_seconds: 150 },
      })
    ).toEqual({
      percent: 75,
      label:
        '300 of 400 links checked so far. At this pace, about 3 minutes to go.',
    });
  });

  it('never shows 0% or 100% while running, and says so before it has links', () => {
    expect(
      crawlProgress({
        ...crawl,
        queue: { found: 1000, pending: 1000, failed: 0, eta_seconds: null },
      }).percent
    ).toBe(1);
    expect(
      crawlProgress({
        ...crawl,
        queue: { found: 10, pending: 0, failed: 0, eta_seconds: 0 },
      }).percent
    ).toBe(99);
    expect(crawlProgress(crawl)).toEqual({
      percent: null,
      label: 'Reading your home page and sitemap.',
    });
  });

  it('names the end states', () => {
    expect(crawlProgress({ ...crawl, status: 'completed' }).percent).toBe(100);
    expect(crawlProgress({ ...crawl, status: 'queued' }).label).toBe(
      'Waiting to start.'
    );
    expect(crawlProgress({ ...crawl, status: 'failed' }).percent).toBeNull();
  });

  it('rounds times the way people say them', () => {
    expect(roughly(20)).toBe('under a minute');
    expect(roughly(60)).toBe('about 1 minute');
    expect(roughly(3 * 3600)).toBe('about 3 hours');
  });
});

describe('the plan offer', () => {
  it('adds up the paid work across sites, and what the free plan does not cover', () => {
    const offer = upsellFor(
      [
        summary('free', {
          remediate_pdf: totals(10, 120, 11_400),
          convert_html: totals(2, 30, 2_850),
          delete: totals(5, 50, 0),
        }),
        summary('free', { review: totals(1, 4, 380) }),
      ],
      50
    );
    expect(offer).toEqual({
      documents: 13,
      pages: 154,
      costCents: 14_630,
      beyondFree: 104,
    });
  });

  it('stays quiet on a paid plan, or when nothing needs work', () => {
    expect(
      upsellFor([summary('starter', { remediate_pdf: totals(1, 1, 95) })], 0)
    ).toBeNull();
    expect(
      upsellFor([summary('free', { keep_as_is: totals(3, 9, 0) })], 50)
    ).toBeNull();
    expect(upsellFor([], 50)).toBeNull();
  });
});
