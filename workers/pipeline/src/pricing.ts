// Per-page prices for a triage decision: the TypeScript twin of services/triage's cost.py
// (test/pricing.test.ts reads that file and fails when the two drift apart).
//
// HTML conversion and PDF remediation cost the same per page on every plan (owner decision,
// 2026-12-07). Delete, archive, exempt and keep-as-is cost nothing; a review is priced as the
// path the rules proposed.
import type { Tier } from './env.ts';

export type PaidPath = 'convert_html' | 'remediate_pdf';

export const PRICE_PER_PAGE_CENTS: Record<Tier, Record<PaidPath, number>> = {
  free: { convert_html: 95, remediate_pdf: 95 },
  starter: { convert_html: 95, remediate_pdf: 95 },
  team: { convert_html: 90, remediate_pdf: 90 },
  campus: { convert_html: 55, remediate_pdf: 55 },
  // The Enterprise plan (renamed 2026-12-07); the tier key stays `system`.
  system: { convert_html: 55, remediate_pdf: 55 },
};

/** The middle of the $2.50 to $12 a page that human remediation costs. */
export const MANUAL_CENTS_PER_PAGE = 500;

const isPaid = (path: string | null | undefined): path is PaidPath =>
  path === 'convert_html' || path === 'remediate_pdf';

export function pricePerPage(
  decision: string | null,
  plan: string | null | undefined,
  proposal?: string | null
): number {
  const path = decision === 'review' ? proposal : decision;
  if (!isPaid(path)) return 0;
  const prices =
    PRICE_PER_PAGE_CENTS[(plan ?? 'team') as Tier] ?? PRICE_PER_PAGE_CENTS.team;
  return prices[path];
}

/** `[ours, manual]` in cents; an unknown page count estimates nothing. */
export function estimate(
  decision: string | null,
  plan: string | null | undefined,
  pages: number | null | undefined,
  proposal?: string | null
): [number, number] {
  const perPage = pricePerPage(decision, plan, proposal);
  if (!perPage || !pages) return [0, 0];
  return [pages * perPage, pages * MANUAL_CENTS_PER_PAGE];
}
