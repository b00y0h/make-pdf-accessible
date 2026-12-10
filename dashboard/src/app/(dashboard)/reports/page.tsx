'use client';

import React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { reviewApi, type ConformanceReport } from '@/lib/review';
import { profileLabel } from '@/lib/jobs';
import { formatDate, plural } from '@/lib/utils';

function Stat({
  label,
  value,
  help,
}: {
  label: string;
  value: number;
  help: string;
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-normal tracking-normal text-muted-foreground">
          {label}
        </CardTitle>
        <p className="text-3xl font-semibold">{value.toLocaleString()}</p>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground">{help}</p>
      </CardContent>
    </Card>
  );
}

function Totals({ totals }: { totals: ConformanceReport['totals'] }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <Stat
        label="Documents"
        value={totals.documents}
        help={`${plural(totals.pages, 'page')} in all.`}
      />
      <Stat
        label="Passed the PDF/UA check"
        value={totals.passed}
        help={`${totals.failed_validation} failed, ${totals.not_validated} not checked.`}
      />
      <Stat
        label="Verified by a person"
        value={totals.verified}
        help={`${plural(totals.open_review, 'review item')} still waiting.`}
      />
      <Stat
        label="With a signed evidence pack"
        value={totals.with_evidence}
        help={`${totals.partial} partly fixed, ${totals.failed} could not be fixed.`}
      />
    </div>
  );
}

export default function ReportsPage() {
  const report = useQuery({
    queryKey: ['conformance'],
    queryFn: reviewApi.conformance,
  });
  const data = report.data;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Conformance report</h1>
          <p className="max-w-3xl text-muted-foreground">
            Where every document stands: the PDF/UA check, human review and the
            signed evidence of what was done. Download it as a spreadsheet for
            your records or an audit.
          </p>
        </div>
        <Button asChild>
          <a href={reviewApi.conformanceCsvUrl} download>
            <Download className="mr-2 h-4 w-4" aria-hidden="true" />
            Download CSV
          </a>
        </Button>
      </header>

      {report.isError && (
        <p role="alert" className="text-destructive">
          Could not load the report: {(report.error as Error).message}
        </p>
      )}
      {report.isLoading && <p>Loading…</p>}

      {data && (
        <>
          <Totals totals={data.totals} />
          <Card>
            <CardHeader>
              <CardTitle>Documents</CardTitle>
              <CardDescription>
                As of {formatDate(data.generated_at)}.
                {data.truncated &&
                  ` Showing the latest ${data.documents.length}; the CSV has every document.`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {data.documents.length ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">Document</TableHead>
                      <TableHead scope="col">Output</TableHead>
                      <TableHead scope="col">Pages</TableHead>
                      <TableHead scope="col">PDF/UA check</TableHead>
                      <TableHead scope="col">Review</TableHead>
                      <TableHead scope="col">Evidence</TableHead>
                      <TableHead scope="col">Finished</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.documents.map((d) => (
                      <TableRow key={d.document_id}>
                        <TableCell>
                          <Link
                            href={`/documents/${d.job_id}`}
                            className="font-medium underline underline-offset-4"
                          >
                            {d.title || 'Untitled document'}
                          </Link>
                        </TableCell>
                        <TableCell>{profileLabel(d.profile)}</TableCell>
                        <TableCell>{d.page_count ?? '—'}</TableCell>
                        <TableCell>{d.validator}</TableCell>
                        <TableCell>
                          {d.document_status === 'verified'
                            ? 'Verified'
                            : d.open_review
                              ? `${d.open_review} waiting`
                              : 'Nothing to review'}
                        </TableCell>
                        <TableCell>
                          {d.manifest_sha256 ? 'Signed' : 'None'}
                        </TableCell>
                        <TableCell>
                          {d.completed_at ? formatDate(d.completed_at) : '—'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No documents yet.{' '}
                  <Link href="/upload" className="underline">
                    Upload one
                  </Link>{' '}
                  to start.
                </p>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
