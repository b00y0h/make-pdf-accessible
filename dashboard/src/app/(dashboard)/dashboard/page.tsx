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
import { type Job, isDone, jobsApi } from '@/lib/jobs';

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
  const all = jobs.data ?? [];
  const c = counts(all);
  const loading = jobs.isLoading ? '…' : undefined;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Overview</h1>
          <p className="text-muted-foreground">
            Your most recent documents and where they stand.
          </p>
        </div>
        <Button asChild>
          <Link href="/upload">Upload PDFs</Link>
        </Button>
      </div>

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
            <CardDescription>The last five you uploaded.</CardDescription>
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
