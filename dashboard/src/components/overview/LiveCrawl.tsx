'use client';

import React, { useEffect, useRef } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import { type Site, call } from '@/lib/inventory';
import { type LiveCrawl as Crawl, crawlProgress, isActive } from '@/lib/upsell';
import { plural } from '@/lib/utils';

/** How often a running crawl is read again. */
const POLL_MS = 3000;

/**
 * A crawl in progress, as it happens: links checked, PDFs found, and a rough
 * time to go. When it finishes, the site's summary and plan are read again, so
 * the triage results (and the plan offer) appear without a reload.
 */
export function LiveCrawl({ site, crawlId }: { site: Site; crawlId: string }) {
  const client = useQueryClient();
  const crawl = useQuery({
    queryKey: ['crawl', crawlId],
    queryFn: () =>
      call<{ crawl: Crawl }>(`/v1/crawls/${crawlId}`).then((b) => b.crawl),
    refetchInterval: (query) =>
      !query.state.data || isActive(query.state.data) ? POLL_MS : false,
  });
  const data = crawl.data;
  const wasActive = useRef<boolean | null>(null);
  useEffect(() => {
    if (!data) return;
    const active = isActive(data);
    if (wasActive.current && !active) {
      void client.invalidateQueries({ queryKey: ['site', site.id] });
      void client.invalidateQueries({ queryKey: ['triage', site.id] });
      void client.invalidateQueries({ queryKey: ['sites'] });
    }
    wasActive.current = active;
  }, [data, client, site.id]);

  if (!data) {
    return crawl.isError ? (
      <p role="alert" className="text-sm text-destructive">
        Could not read the crawl: {(crawl.error as Error).message}
      </p>
    ) : null;
  }
  const progress = crawlProgress(data);
  const name = site.name || site.base_url;
  return (
    <Card aria-labelledby={`live-${crawlId}`}>
      <CardHeader>
        <CardTitle id={`live-${crawlId}`} className="text-lg">
          {isActive(data) ? `Crawling ${name} now` : `Crawl of ${name}`}
        </CardTitle>
        <CardDescription>
          We follow your robots.txt and read only what each PDF says about
          itself. You can leave this page; the crawl carries on.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-3 gap-2 text-sm">
          <div>
            <dt className="text-muted-foreground">Pages read</dt>
            <dd className="text-2xl font-semibold tabular-nums">
              {data.pages_fetched.toLocaleString()}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">PDFs found</dt>
            <dd className="text-2xl font-semibold tabular-nums">
              {data.pdfs_found.toLocaleString()}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Links that failed</dt>
            <dd className="text-2xl font-semibold tabular-nums">
              {(data.queue?.failed ?? data.errors).toLocaleString()}
            </dd>
          </div>
        </dl>
        {progress.percent !== null && (
          <Progress
            value={progress.percent}
            aria-label={`Crawl about ${progress.percent}% done`}
          />
        )}
        {/* Announced politely, so a screen reader hears progress without being flooded. */}
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {progress.label}{' '}
          {isActive(data)
            ? 'The plan appears here when the crawl finishes.'
            : data.status === 'completed'
              ? `${plural(data.pdfs_found, 'PDF')} sorted into a plan below.`
              : ''}
        </p>
        <p className="text-sm">
          <Link className="underline" href={`/inventory?site=${site.id}`}>
            See the documents found so far
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
