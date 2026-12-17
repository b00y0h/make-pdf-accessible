'use client';

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { adminApi } from '@/lib/admin';

/** The ten newest jobs across every tenant (shares the overview query). */
export function RecentActivity() {
  const overview = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () => adminApi.overview(30),
  });
  const jobs = overview.data?.recent_jobs ?? [];
  if (overview.isLoading) return <p>Loading…</p>;
  if (!jobs.length)
    return <p className="text-sm text-muted-foreground">No jobs yet.</p>;
  return (
    <ul className="divide-y">
      {jobs.map((job) => (
        <li key={job.id} className="flex flex-wrap justify-between gap-2 py-2">
          <span>
            {job.tenant ?? 'Unknown organization'}: {job.page_count ?? '?'}{' '}
            pages, {job.status}
          </span>
          <time
            dateTime={job.created_at}
            className="text-sm text-muted-foreground"
          >
            {new Date(job.created_at).toLocaleString()}
          </time>
        </li>
      ))}
    </ul>
  );
}
