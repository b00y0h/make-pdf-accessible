'use client';

import React, { useEffect, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { type Site, inventoryApi } from '@/lib/inventory';
import { isActive } from '@/lib/upsell';
import { LiveCrawl } from './LiveCrawl';

/** `?welcome=free-crawl&site=<id>`: the free crawl's claim link opened the dashboard. */
function useWelcome(): { siteId: string | null } | null {
  const [welcome, setWelcome] = useState<{ siteId: string | null } | null>(
    null
  );
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('welcome') === 'free-crawl')
      setWelcome({ siteId: params.get('site') });
  }, []);
  return welcome;
}

/**
 * Crawls running now, live, at the top of the Overview; and, for someone who
 * has just claimed their free crawl, a welcome and that crawl even once done.
 */
export function ActiveCrawls({ sites }: { sites: Site[] }) {
  const welcome = useWelcome();
  // The same queries SiteSummary makes (its last crawl), so nothing is fetched twice.
  const details = useQueries({
    queries: sites.map((site) => ({
      queryKey: ['site', site.id],
      queryFn: () => inventoryApi.site(site.id),
    })),
  });
  const shown = sites.flatMap((site, i) => {
    const crawl = details[i]?.data?.last_crawl ?? null;
    if (!crawl) return [];
    const welcomed = welcome?.siteId === site.id;
    return isActive(crawl) || welcomed ? [{ site, crawlId: crawl.id }] : [];
  });
  const welcomed = welcome
    ? sites.find((s) => s.id === welcome.siteId)
    : undefined;

  if (!shown.length && !welcomed) return null;
  return (
    <section aria-labelledby="live-heading" className="space-y-4">
      {welcomed && (
        <div
          role="status"
          className="rounded-md border-l-4 border-primary bg-muted p-4"
        >
          <p className="font-semibold">
            Welcome. Your free crawl of {welcomed.name || welcomed.base_url} is
            in your account now.
          </p>
          <p className="text-sm text-muted-foreground">
            Watch it below. When it finishes, every PDF it found is sorted into
            fix, convert, retire or leave alone, with a cost estimate.
          </p>
        </div>
      )}
      <h2 id="live-heading" className="sr-only">
        Crawls in progress
      </h2>
      <div className="grid gap-4 lg:grid-cols-2">
        {shown.map(({ site, crawlId }) => (
          <LiveCrawl key={crawlId} site={site} crawlId={crawlId} />
        ))}
      </div>
    </section>
  );
}
