'use client';

import React, { use, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Download, FileCheck, FileText } from 'lucide-react';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { JobStatusBadge } from '@/components/jobs/JobStatusBadge';
import { formatDate, plural } from '@/lib/utils';
import {
  type Job,
  isDone,
  jobFileUrl,
  jobsApi,
  pageSummary,
  profileLabel,
  validationSummary,
} from '@/lib/jobs';
import { evidenceUrl, reviewApi } from '@/lib/review';

type Params = { params: Promise<{ id: string }> };

function Fact({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="font-medium">{children}</dd>
    </div>
  );
}

function Progress({ job }: { job: Job }) {
  const pages = job.pages;
  if (!pages || !job.page_count || isDone(job.status)) return null;
  const finished = pages.succeeded + pages.failed + pages.skipped;
  return (
    <div className="space-y-1">
      <p className="text-sm">
        {finished} of {plural(job.page_count, 'page')} finished
      </p>
      <progress
        className="h-2 w-full"
        max={job.page_count}
        value={finished}
        aria-label="Pages finished"
      />
    </div>
  );
}

function RunNow({ job }: { job: Job }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (job.status !== 'waiting') return null;
  return (
    <div className="rounded-md border p-4 space-y-2">
      <p className="text-sm">
        Your plan is already running as many documents as it allows at once.
        This one starts when a slot frees up
        {job.waiting ? ` (position ${job.waiting.position} in line)` : ''}.
      </p>
      <Button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            window.location.assign(await jobsApi.runNow(job.id));
          } catch (e) {
            setError((e as Error).message);
            setBusy(false);
          }
        }}
      >
        Pay to run it now
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export default function DocumentPage({ params }: Params) {
  const { id } = use(params);
  const job = useQuery({
    queryKey: ['job', id],
    queryFn: () => jobsApi.get(id),
    refetchInterval: (query) =>
      query.state.data && !isDone(query.state.data.status) ? 3000 : false,
  });
  const review = useQuery({
    queryKey: ['review', 'job', id],
    queryFn: () => reviewApi.items({ job_id: id, status: 'open' }),
    enabled: !!job.data && isDone(job.data.status),
  });

  if (job.isError) {
    return (
      <div className="space-y-4">
        <BackLink />
        <p role="alert" className="text-destructive">
          Could not load this document: {(job.error as Error).message}
        </p>
      </div>
    );
  }
  if (!job.data) {
    return (
      <div className="space-y-4">
        <BackLink />
        <p className="text-muted-foreground">Loading…</p>
      </div>
    );
  }

  const data = job.data;
  const done = isDone(data.status);
  const check = validationSummary(data);
  const failures = data.validation?.failures ?? [];

  return (
    <div className="space-y-6">
      <BackLink />
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-3xl font-bold tracking-tight">
          {data.title || 'Untitled document'}
        </h1>
        <JobStatusBadge status={data.status} />
      </div>

      <RunNow job={data} />

      <Card>
        <CardHeader>
          <CardTitle>Summary</CardTitle>
          <CardDescription>
            {data.cache_hit
              ? 'This exact file was fixed before with the same settings, so the earlier result was reused.'
              : done
                ? 'Finished.'
                : 'Working on it. This page updates by itself.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Progress job={data} />
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Fact label="Output">{profileLabel(data.profile)}</Fact>
            <Fact label="Pages">{pageSummary(data)}</Fact>
            <Fact label="PDF/UA check">{check ?? 'Not checked yet'}</Fact>
            <Fact label="Uploaded">{formatDate(data.created_at)}</Fact>
            {data.completed_at && (
              <Fact label="Finished">{formatDate(data.completed_at)}</Fact>
            )}
            {data.engine && (
              <Fact label="Engine">
                {data.engine.name}
                {data.engine.version ? ` ${data.engine.version}` : ''}
              </Fact>
            )}
          </dl>
          {data.failed_pages.length > 0 && (
            <p className="text-sm">
              Pages that could not be fixed: {data.failed_pages.join(', ')}.
              They are kept as they were in the original.
            </p>
          )}
          {data.error && (
            <p role="alert" className="text-sm text-destructive">
              {data.error.message || data.error.code}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Files</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {data.links.output && (
            <Button asChild>
              <a href={jobFileUrl(data.id, 'output')}>
                <Download className="mr-2 h-4 w-4" aria-hidden="true" />
                Download the accessible version
              </a>
            </Button>
          )}
          <Button asChild variant="outline">
            <a href={jobFileUrl(data.id, 'original')}>
              <FileText className="mr-2 h-4 w-4" aria-hidden="true" />
              Original PDF
            </a>
          </Button>
          {data.links.validation && (
            <Button asChild variant="outline">
              <a href={jobFileUrl(data.id, 'validation')}>
                <FileCheck className="mr-2 h-4 w-4" aria-hidden="true" />
                Full PDF/UA report
              </a>
            </Button>
          )}
        </CardContent>
      </Card>

      {review.data && review.data.items.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Waiting for review</CardTitle>
            <CardDescription>
              A person needs to check {plural(review.data.items.length, 'item')}
              {review.data.next_cursor ? ' or more' : ''} on this document
              before it counts as verified.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link href={`/review?job=${data.id}`}>Review this document</Link>
            </Button>
          </CardContent>
        </Card>
      )}

      {failures.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>What the PDF/UA check still flags</CardTitle>
            <CardDescription>
              The first {failures.length} rules from the validator&apos;s
              report.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2 text-sm">
              {failures.map((f, i) => (
                <li key={`${f.clause}-${f.test_number}-${i}`}>
                  <span className="font-medium">
                    Clause {f.clause}, test {f.test_number}
                  </span>
                  {f.failed_checks != null && ` (${f.failed_checks} checks)`}:{' '}
                  {f.description}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {data.evidence?.manifest_sha256 && (
        <Card>
          <CardHeader>
            <CardTitle>Evidence pack</CardTitle>
            <CardDescription>
              A signed record of what was done to this document, kept in
              write-once storage.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="break-all font-mono text-sm">
              Manifest SHA-256: {data.evidence.manifest_sha256}
            </p>
            <Button asChild variant="outline">
              <a href={evidenceUrl(data.id)}>
                <Download className="mr-2 h-4 w-4" aria-hidden="true" />
                Download evidence pack (ZIP)
              </a>
            </Button>
            <p className="text-sm text-muted-foreground">
              The ZIP holds the signed manifest, the signature, the public key
              and a README that shows how to check the signature yourself.
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function BackLink() {
  return (
    <Link
      href="/documents"
      className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
      All documents
    </Link>
  );
}
