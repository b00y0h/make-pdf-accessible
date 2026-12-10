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
import { isDone, jobsApi } from '@/lib/jobs';

export default function QueuePage() {
  const jobs = useQuery({
    queryKey: ['jobs'],
    queryFn: jobsApi.list,
    refetchInterval: 5000,
  });
  const open = (jobs.data ?? []).filter((job) => !isDone(job.status));
  const working = open.filter((job) => job.status !== 'waiting');
  const waiting = open.filter((job) => job.status === 'waiting');

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Queue</h1>
          <p className="text-muted-foreground">
            Documents being fixed now, and any waiting for a free slot on your
            plan. This page updates by itself.
          </p>
        </div>
        <Button asChild>
          <Link href="/upload">Upload PDFs</Link>
        </Button>
      </div>

      {jobs.isError && (
        <p role="alert" className="text-sm text-destructive">
          Could not load the queue: {(jobs.error as Error).message}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Working now ({working.length})</CardTitle>
        </CardHeader>
        <CardContent>
          {jobs.isLoading ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : working.length ? (
            <JobTable jobs={working} caption="Documents being fixed now" />
          ) : (
            <p className="text-sm text-muted-foreground">
              Nothing is being worked on right now.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Waiting ({waiting.length})</CardTitle>
          <CardDescription>
            These start on their own as earlier documents finish. Open one to
            pay to run it now.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {waiting.length ? (
            <JobTable jobs={waiting} caption="Documents waiting for a slot" />
          ) : (
            <p className="text-sm text-muted-foreground">Nothing is waiting.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
