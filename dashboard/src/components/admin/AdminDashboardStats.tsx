'use client';

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { adminApi } from '@/lib/admin';
import { duration, stageRows, type UsageTotal } from '@/lib/usage';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

const number = (n: number) => n.toLocaleString();

const JOB_STATUS: Record<string, string> = {
  completed: 'Completed',
  partial: 'Partial',
  failed: 'Failed',
  cancelled: 'Cancelled',
  waiting: 'Waiting',
  queued: 'Queued',
};

/** Counts across every tenant, from the auth Worker's /v1/admin/overview. */
export function AdminDashboardStats() {
  const overview = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () => adminApi.overview(30),
  });
  if (overview.isLoading) return <p>Loading…</p>;
  if (overview.error)
    return (
      <p role="alert" className="text-sm text-destructive">
        {overview.error instanceof Error
          ? overview.error.message
          : String(overview.error)}
      </p>
    );
  const data = overview.data;
  if (!data) return null;
  const byStatus = new Map(data.jobs.map((j) => [j.status, j] as const));
  const stages = stageRows(data.usage as UsageTotal[]);
  const tokens = data.usage
    .filter((u) => u.meter === 'input_tokens' || u.meter === 'output_tokens')
    .reduce((n, u) => n + u.quantity, 0);
  const tiles = [
    {
      name: 'Users',
      value: number(data.users),
      note: `${number(data.new_users)} new in ${data.days} days`,
    },
    { name: 'Organizations', value: number(data.tenants) },
    { name: 'Documents', value: number(data.documents) },
    {
      name: `Jobs completed (${data.days} days)`,
      value: number(byStatus.get('completed')?.jobs ?? 0),
      note: `${number(byStatus.get('completed')?.pages ?? 0)} pages`,
    },
    {
      name: `Jobs failed or partial (${data.days} days)`,
      value: number(
        (byStatus.get('failed')?.jobs ?? 0) +
          (byStatus.get('partial')?.jobs ?? 0)
      ),
    },
    { name: `Model tokens (${data.days} days)`, value: number(tokens) },
  ];

  return (
    <div className="space-y-8">
      <dl className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {tiles.map((tile) => (
          <div key={tile.name} className="rounded-lg border bg-card p-5">
            <dt className="text-sm font-medium text-muted-foreground">
              {tile.name}
            </dt>
            <dd className="mt-1 text-2xl font-semibold">{tile.value}</dd>
            {tile.note && (
              <dd className="text-sm text-muted-foreground">{tile.note}</dd>
            )}
          </div>
        ))}
      </dl>

      <section aria-labelledby="admin-jobs" className="space-y-3">
        <h2 id="admin-jobs" className="text-lg font-semibold">
          Jobs in the last {data.days} days
        </h2>
        {data.jobs.length ? (
          <Table>
            <TableCaption className="sr-only">Jobs by status</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Status</TableHead>
                <TableHead scope="col" className="text-right">
                  Jobs
                </TableHead>
                <TableHead scope="col" className="text-right">
                  Pages
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.jobs.map((j) => (
                <TableRow key={j.status}>
                  <TableHead scope="row" className="font-normal">
                    {JOB_STATUS[j.status] ?? j.status}
                  </TableHead>
                  <TableCell className="text-right">{number(j.jobs)}</TableCell>
                  <TableCell className="text-right">
                    {number(j.pages)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="text-sm text-muted-foreground">No jobs.</p>
        )}
      </section>

      <section aria-labelledby="admin-usage" className="space-y-3">
        <h2 id="admin-usage" className="text-lg font-semibold">
          Usage by stage, every tenant
        </h2>
        {stages.length ? (
          <Table>
            <TableCaption className="sr-only">Usage by stage</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Stage</TableHead>
                <TableHead scope="col" className="text-right">
                  Pages
                </TableHead>
                <TableHead scope="col" className="text-right">
                  Figures or elements
                </TableHead>
                <TableHead scope="col" className="text-right">
                  Processing time
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {stages.map((s) => (
                <TableRow key={s.stage}>
                  <TableHead scope="row" className="font-normal">
                    {s.label}
                  </TableHead>
                  <TableCell className="text-right">
                    {s.pages ? number(s.pages) : '—'}
                  </TableCell>
                  <TableCell className="text-right">
                    {s.items ? number(s.items) : '—'}
                  </TableCell>
                  <TableCell className="text-right">
                    {s.busyMs ? duration(s.busyMs) : '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="text-sm text-muted-foreground">Nothing metered yet.</p>
        )}
      </section>
    </div>
  );
}
