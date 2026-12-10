import Link from 'next/link';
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
import { formatRelativeTime } from '@/lib/utils';
import { type Job, pageSummary } from '@/lib/jobs';

/** A short table of jobs: title, status, pages and when it was uploaded. */
export function JobTable({ jobs, caption }: { jobs: Job[]; caption: string }) {
  return (
    <Table>
      <TableCaption className="sr-only">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead>Title</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Pages</TableHead>
          <TableHead>Uploaded</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {jobs.map((job) => (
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
            <TableCell>{pageSummary(job)}</TableCell>
            <TableCell>{formatRelativeTime(job.created_at)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
