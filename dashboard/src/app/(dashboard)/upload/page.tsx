'use client';

import React, { useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Upload as UploadIcon } from 'lucide-react';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { JobStatusBadge } from '@/components/jobs/JobStatusBadge';
import { type Job, PROFILES, type ProfileId, jobsApi } from '@/lib/jobs';

/** The jobs API refuses larger uploads (workers/pipeline MAX_UPLOAD_BYTES). */
const MAX_BYTES = 100 * 1024 * 1024;

type Row = {
  key: string;
  name: string;
  state: 'waiting' | 'sending' | 'sent' | 'error';
  job?: Job;
  error?: string;
};

export default function UploadPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const fileId = useId();
  const profileId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [profile, setProfile] = useState<ProfileId>('pdf_ua1_standard');
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);

  const pick = (list: FileList | null) => {
    setRows([]);
    setFiles(Array.from(list ?? []));
  };

  const send = async () => {
    setBusy(true);
    const next: Row[] = files.map((f, i) => ({
      key: `${i}-${f.name}`,
      name: f.name,
      state: 'waiting',
    }));
    setRows(next);
    const update = (i: number, row: Partial<Row>) =>
      setRows((r) => r.map((x, j) => (j === i ? { ...x, ...row } : x)));
    const jobs: Job[] = [];
    for (const [i, file] of files.entries()) {
      if (file.type && file.type !== 'application/pdf') {
        update(i, { state: 'error', error: 'Not a PDF' });
        continue;
      }
      if (file.size > MAX_BYTES) {
        update(i, { state: 'error', error: 'Larger than 100 MB' });
        continue;
      }
      update(i, { state: 'sending' });
      try {
        const job = await jobsApi.upload(file, { profile });
        jobs.push(job);
        update(i, { state: 'sent', job });
      } catch (e) {
        update(i, { state: 'error', error: (e as Error).message });
      }
    }
    await queryClient.invalidateQueries({ queryKey: ['jobs'] });
    setBusy(false);
    if (files.length === 1 && jobs.length === 1) {
      router.push(`/documents/${jobs[0]!.id}`);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Upload PDFs</h1>
        <p className="text-muted-foreground">
          Each PDF is fixed page by page, checked against PDF/UA and given a
          signed evidence record.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Choose files</CardTitle>
          <CardDescription>PDF files up to 100 MB each.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor={fileId}>PDF files</Label>
            <input
              id={fileId}
              ref={input}
              type="file"
              accept="application/pdf,.pdf"
              multiple
              disabled={busy}
              onChange={(e) => pick(e.target.files)}
              className="block w-full text-sm file:mr-4 file:rounded-md file:border-0 file:bg-primary file:px-4 file:py-2 file:text-primary-foreground"
            />
          </div>

          <div className="max-w-sm space-y-1">
            <Label htmlFor={profileId}>What to make</Label>
            <select
              id={profileId}
              value={profile}
              disabled={busy}
              onChange={(e) => setProfile(e.target.value as ProfileId)}
              className="block w-full rounded-md border bg-background px-3 py-2 text-sm"
            >
              {Object.entries(PROFILES).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <Button onClick={send} disabled={busy || files.length === 0}>
            <UploadIcon className="mr-2 h-4 w-4" aria-hidden="true" />
            {busy
              ? 'Uploading…'
              : `Start remediation${files.length > 1 ? ` (${files.length} files)` : ''}`}
          </Button>
        </CardContent>
      </Card>

      {rows.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Uploads</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2" aria-live="polite">
              {rows.map((row) => (
                <li
                  key={row.key}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span className="font-medium">{row.name}</span>
                  {row.state === 'waiting' && (
                    <span className="text-sm text-muted-foreground">
                      Waiting
                    </span>
                  )}
                  {row.state === 'sending' && (
                    <span className="text-sm">Uploading…</span>
                  )}
                  {row.state === 'error' && (
                    <span className="text-sm text-destructive">
                      {row.error}
                    </span>
                  )}
                  {row.state === 'sent' && row.job && (
                    <span className="flex items-center gap-2">
                      <JobStatusBadge status={row.job.status} />
                      <Link
                        href={`/documents/${row.job.id}`}
                        className="text-sm underline underline-offset-4"
                      >
                        View
                      </Link>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
