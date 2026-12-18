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
import { JobTable } from '@/components/jobs/JobTable';
import { ActiveCrawls } from '@/components/overview/ActiveCrawls';
import { SiteSummary } from '@/components/overview/SiteSummary';
import { UpgradePrompt } from '@/components/overview/UpgradePrompt';
import { inventoryApi } from '@/lib/inventory';
import { type Job, isDone, jobsApi } from '@/lib/jobs';

/** Sites shown on the Overview; the rest are one click away in Inventory. */
const SITES_SHOWN = 6;

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-3xl">{value}</CardTitle>
      </CardHeader>
    </Card>
  );
}

function counts(jobs: Job[]) {
  return {
    done: jobs.filter((j) => j.status === 'completed').length,
    partial: jobs.filter((j) => j.status === 'partial').length,
    working: jobs.filter((j) => !isDone(j.status)).length,
    failed: jobs.filter((j) => j.status === 'failed').length,
    pages: jobs.reduce(
      (sum, j) => sum + (isDone(j.status) ? (j.page_count ?? 0) : 0),
      0
    ),
  };
}

export default function DashboardPage() {
  const jobs = useQuery({
    queryKey: ['jobs'],
    queryFn: jobsApi.list,
    refetchInterval: (query) =>
      query.state.data?.some((job) => !isDone(job.status)) ? 5000 : false,
  });
  const sites = useQuery({ queryKey: ['sites'], queryFn: inventoryApi.sites });
  const siteList = sites.data ?? [];
  const all = jobs.data ?? [];
  const c = counts(all);
  const loading = jobs.isLoading ? '…' : undefined;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Overview</h1>
          <p className="text-muted-foreground">
            Your sites, what we found on them, and the documents you have sent
            us.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline">
            <Link href="/inventory">Add a site</Link>
          </Button>
          <Button asChild>
            <Link href="/upload">Upload PDFs</Link>
          </Button>
        </div>
      </div>

      {siteList.length > 0 && <ActiveCrawls sites={siteList.slice(0, 20)} />}
      {siteList.length > 0 && (
        <UpgradePrompt sites={siteList.slice(0, SITES_SHOWN)} listLink />
      )}

      <section aria-labelledby="sites-heading" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="sites-heading" className="text-xl font-semibold">
            Your sites
          </h2>
          {siteList.length > SITES_SHOWN && (
            <Link className="text-sm underline" href="/inventory">
              All {siteList.length.toLocaleString()} sites
            </Link>
          )}
        </div>
        {sites.isError && (
          <p role="alert" className="text-sm text-destructive">
            Could not load your sites: {(sites.error as Error).message}
          </p>
        )}
        {sites.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : siteList.length ? (
          <div className="grid gap-4 lg:grid-cols-2">
            {siteList.slice(0, SITES_SHOWN).map((site) => (
              <SiteSummary key={site.id} site={site} />
            ))}
          </div>
        ) : (
          !sites.isError && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">
                  Find every PDF on your website
                </CardTitle>
                <CardDescription>
                  Add your site and we crawl it, list each document with where
                  it is linked, and sort them into fix, convert, retire or leave
                  alone, with a cost estimate you can share.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Button asChild>
                  <Link href="/inventory">Add your site</Link>
                </Button>
              </CardContent>
            </Card>
          )
        )}
      </section>

      <h2 className="text-xl font-semibold">Uploaded documents</h2>

      {jobs.isError && (
        <p role="alert" className="text-sm text-destructive">
          Could not load your documents: {(jobs.error as Error).message}
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label="Done" value={loading ?? c.done} />
        <Stat label="Done, some pages failed" value={loading ?? c.partial} />
        <Stat label="In progress" value={loading ?? c.working} />
        <Stat label="Failed" value={loading ?? c.failed} />
        <Stat label="Pages fixed" value={loading ?? c.pages} />
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle>Recent documents</CardTitle>
            <CardDescription>The last five sent to us.</CardDescription>
          </div>
          <Button asChild variant="outline">
            <Link href="/documents">See all</Link>
          </Button>
        </CardHeader>
        <CardContent>
          {jobs.isLoading ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : all.length ? (
            <JobTable jobs={all.slice(0, 5)} caption="Recent documents" />
          ) : (
            <p className="text-sm text-muted-foreground">
              No documents yet. Upload a PDF to start.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
