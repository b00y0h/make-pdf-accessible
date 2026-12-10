'use client';

import React, { useId, useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { FileText, RefreshCw, Upload } from 'lucide-react';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { JobStatusBadge } from '@/components/jobs/JobStatusBadge';
import { formatDate } from '@/lib/utils';
import {
  isDone,
  jobsApi,
  pageSummary,
  profileLabel,
  validationSummary,
} from '@/lib/jobs';

export default function DocumentsPage() {
  const searchId = useId();
  const [search, setSearch] = useState('');
  const jobs = useQuery({
    queryKey: ['jobs'],
    queryFn: jobsApi.list,
    // Keep the list moving while anything is still being worked on.
    refetchInterval: (query) =>
      query.state.data?.some((job) => !isDone(job.status)) ? 5000 : false,
  });

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const all = jobs.data ?? [];
    return q
      ? all.filter((job) => (job.title ?? '').toLowerCase().includes(q))
      : all;
  }, [jobs.data, search]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Documents</h1>
          <p className="text-muted-foreground">
            Every PDF you have sent for remediation, newest first.
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            onClick={() => jobs.refetch()}
            disabled={jobs.isFetching}
          >
            <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
            Refresh
          </Button>
          <Button asChild>
            <Link href="/upload">
              <Upload className="mr-2 h-4 w-4" aria-hidden="true" />
              Upload PDFs
            </Link>
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Recent documents</CardTitle>
          <CardDescription>
            Status, pages and the PDF/UA check come straight from each job.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="max-w-sm space-y-1">
            <Label htmlFor={searchId}>Search by title</Label>
            <Input
              id={searchId}
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          {jobs.isError ? (
            <p role="alert" className="text-sm text-destructive">
              Could not load your documents: {(jobs.error as Error).message}
            </p>
          ) : jobs.isLoading ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : rows.length === 0 ? (
            <div className="py-10 text-center">
              <FileText
                className="mx-auto h-10 w-10 text-muted-foreground"
                aria-hidden="true"
              />
              <p className="mt-2 text-sm text-muted-foreground">
                {search
                  ? 'No documents match that title.'
                  : 'No documents yet. Upload a PDF to start.'}
              </p>
            </div>
          ) : (
            <Table>
              <TableCaption className="sr-only">Your documents</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Title</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Output</TableHead>
                  <TableHead>Pages</TableHead>
                  <TableHead>PDF/UA check</TableHead>
                  <TableHead>Uploaded</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((job) => (
                  <TableRow key={job.id}>
                    <TableCell className="font-medium">
                      <Link
                        href={`/documents/${job.id}`}
                        className="underline-offset-4 hover:underline"
                      >
                        {job.title || 'Untitled document'}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <JobStatusBadge status={job.status} />
                    </TableCell>
                    <TableCell>{profileLabel(job.profile)}</TableCell>
                    <TableCell>{pageSummary(job)}</TableCell>
                    <TableCell>{validationSummary(job) ?? '—'}</TableCell>
                    <TableCell>{formatDate(job.created_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
