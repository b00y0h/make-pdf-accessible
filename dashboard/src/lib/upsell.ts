/**
 * The free crawl's journey in the dashboard: how far a running crawl has got
 * (its queue from GET /v1/crawls/:id, workers/pipeline crawls.ts), and when to
 * offer a paid plan (once triage shows documents that need work).
 */
import type { Crawl, TriageSummary } from '@/lib/inventory';
import { PAID } from '@/lib/inventory';

export interface CrawlQueue {
  found: number;
  pending: number;
  failed: number;
  eta_seconds: number | null;
}

export type LiveCrawl = Crawl & { queue?: CrawlQueue };

export const isActive = (crawl: Pick<Crawl, 'status'> | null | undefined) =>
  crawl?.status === 'queued' || crawl?.status === 'running';

export interface Progress {
  /** 0 to 100, or null while there is nothing to measure yet. */
  percent: number | null;
  /** One sentence for people and screen readers. */
  label: string;
}

/** "about 3 minutes", "under a minute", "about 2 hours". */
export function roughly(seconds: number): string {
  if (seconds < 60) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `about ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * How far along a crawl is. Pages it has not reached yet link to more, so the
 * share done can fall before it rises; it is a guide, never a promise.
 */
export function crawlProgress(crawl: LiveCrawl): Progress {
  const q = crawl.queue;
  if (crawl.status === 'queued')
    return { percent: null, label: 'Waiting to start.' };
  if (crawl.status === 'completed') return { percent: 100, label: 'Finished.' };
  if (crawl.status === 'cancelled')
    return { percent: null, label: 'Cancelled.' };
  if (crawl.status === 'failed')
    return { percent: null, label: 'Stopped with an error.' };
  if (!q || q.found === 0)
    return { percent: null, label: 'Reading your home page and sitemap.' };
  const done = q.found - q.pending;
  const percent = Math.max(1, Math.min(99, Math.round((done / q.found) * 100)));
  const eta =
    q.eta_seconds && q.eta_seconds > 0
      ? ` At this pace, ${roughly(q.eta_seconds)} to go.`
      : '';
  return {
    percent,
    label: `${done.toLocaleString('en-US')} of ${q.found.toLocaleString('en-US')} links checked so far.${eta}`,
  };
}

export interface Upsell {
  /** Documents triage says need fixing or converting (or a closer look). */
  documents: number;
  pages: number;
  /** The estimate at the tenant's current (free) rates, in cents. */
  costCents: number;
  /** Pages past what the free plan includes; 0 when it covers them. */
  beyondFree: number;
}

/**
 * Whether to offer a paid plan: only on the free plan, only once triage has
 * found work, so the offer follows what the person has just seen.
 */
export function upsellFor(
  summaries: TriageSummary[],
  freeIncludedPages: number | null
): Upsell | null {
  const free = summaries.filter((s) => s.plan === 'free');
  if (!free.length || free.length !== summaries.length) return null;
  let documents = 0;
  let pages = 0;
  let costCents = 0;
  for (const s of free) {
    for (const d of PAID) {
      const row = s.by_decision[d];
      if (!row) continue;
      documents += row.items;
      pages += row.pages;
      costCents += row.estimated_cost_cents;
    }
  }
  if (documents === 0) return null;
  return {
    documents,
    pages,
    costCents,
    beyondFree: Math.max(0, pages - (freeIncludedPages ?? 0)),
  };
}
