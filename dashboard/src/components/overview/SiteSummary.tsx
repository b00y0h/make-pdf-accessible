'use client';

import React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  type Crawl,
  PAID,
  type Site,
  formatUsd,
  inventoryApi,
} from '@/lib/inventory';
import { plural } from '@/lib/utils';

const ACTIVE = new Set<Crawl['status']>(['queued', 'running']);

const CRAWL_LABELS: Record<Crawl['status'], string> = {
  queued: 'Crawl waiting to start',
  running: 'Crawling now',
  completed: 'Crawled',
  cancelled: 'Last crawl cancelled',
  failed: 'Last crawl failed',
};

function crawlLine(crawl: Crawl | null): string {
  if (!crawl) return 'Not crawled yet.';
  const when = crawl.finished_at ?? crawl.started_at;
  const date = when ? ` ${new Date(when).toLocaleDateString()}` : '';
  const found = `${plural(crawl.pdfs_found, 'document')} found`;
  const drift = [
    crawl.pdfs_new ? `${crawl.pdfs_new.toLocaleString()} new` : '',
    crawl.pdfs_changed ? `${crawl.pdfs_changed.toLocaleString()} changed` : '',
    crawl.pdfs_removed ? `${crawl.pdfs_removed.toLocaleString()} gone` : '',
  ].filter(Boolean);
  return `${CRAWL_LABELS[crawl.status]}${date}: ${found}${
    drift.length ? ` (${drift.join(', ')})` : ''
  }.`;
}

/** One site on the Overview: its last crawl and what triage decided. */
export function SiteSummary({ site }: { site: Site }) {
  const detail = useQuery({
    queryKey: ['site', site.id],
    queryFn: () => inventoryApi.site(site.id),
    refetchInterval: (query) =>
      query.state.data?.last_crawl &&
      ACTIVE.has(query.state.data.last_crawl.status)
        ? 5000
        : false,
  });
  const triage = useQuery({
    queryKey: ['triage', site.id],
    queryFn: () => inventoryApi.triage(site.id),
  });
  const crawl = detail.data?.last_crawl ?? null;
  const t = triage.data;
  const by = t?.by_decision ?? {};
  const toFix = PAID.reduce((n, d) => n + (by[d]?.items ?? 0), 0);
  const retire = (by.delete?.items ?? 0) + (by.archive?.items ?? 0);
  const fixCost = PAID.reduce(
    (n, d) => n + (by[d]?.estimated_cost_cents ?? 0),
    0
  );
  const q = `?site=${site.id}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">{site.name || site.base_url}</CardTitle>
        <CardDescription>
          {detail.isLoading ? 'Loading…' : crawlLine(crawl)}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {t && t.items > 0 ? (
          <dl className="grid grid-cols-3 gap-2 text-sm">
            <div>
              <dt className="text-muted-foreground">To fix</dt>
              <dd className="text-xl font-semibold">
                {toFix.toLocaleString()}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">To retire</dt>
              <dd className="text-xl font-semibold">
                {retire.toLocaleString()}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Estimate</dt>
              <dd className="text-xl font-semibold">{formatUsd(fixCost)}</dd>
            </div>
          </dl>
        ) : (
          !triage.isLoading && (
            <p className="text-sm text-muted-foreground">
              {crawl && ACTIVE.has(crawl.status)
                ? 'The plan appears here when the crawl finishes.'
                : 'No documents triaged yet. Start a crawl from Inventory.'}
            </p>
          )
        )}
        {triage.isError && (
          <p role="alert" className="text-sm text-destructive">
            {(triage.error as Error).message}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button asChild size="sm" variant="outline">
            <Link href={`/inventory${q}`}>
              Inventory<span className="sr-only"> of {site.base_url}</span>
            </Link>
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link href={`/triage${q}`}>
              Triage<span className="sr-only"> of {site.base_url}</span>
            </Link>
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link href={`/plan${q}`}>
              Plan<span className="sr-only"> for {site.base_url}</span>
            </Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
