'use client';

import React, { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
import { type Prospect, prospectsApi } from '@/lib/admin';
import { plural } from '@/lib/utils';

const day = (value: string | null) =>
  value ? new Date(value).toLocaleDateString() : '';

/** Where the crawl is, in a few words. */
export function prospectStatus(p: Prospect): string {
  if (!p.finished_at) return 'Crawling';
  const found = plural(p.pdfs ?? 0, 'PDF');
  if (!p.need_work) return `Finished: ${found}, none need work`;
  return `Finished: ${found}, ${plural(p.need_work, 'PDF')} (${plural(p.need_work_pages ?? 0, 'page')}) need work`;
}

function CopyLink({ url, email }: { url: string; email: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        await navigator.clipboard.writeText(url);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
      aria-label={`Copy the sign-in link for ${email}`}
    >
      {copied ? 'Copied' : 'Copy sign-in link'}
    </Button>
  );
}

function StartForm() {
  const emailId = useId();
  const siteId = useId();
  const pagesId = useId();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [site, setSite] = useState('');
  const [pages, setPages] = useState('');
  const start = useMutation({
    mutationFn: () =>
      prospectsApi.start({
        email: email.trim(),
        site_url: site.trim(),
        ...(pages.trim() ? { max_pages: Number(pages) } : {}),
      }),
    onSuccess: () => {
      setEmail('');
      setSite('');
      setPages('');
      return queryClient.invalidateQueries({ queryKey: ['prospects'] });
    },
  });
  return (
    <form
      className="grid max-w-3xl gap-3 rounded-md border p-4 sm:grid-cols-[1fr_1fr_8rem_auto] sm:items-end"
      onSubmit={(e) => {
        e.preventDefault();
        start.mutate();
      }}
    >
      <div className="space-y-1">
        <Label htmlFor={emailId}>Prospect&apos;s e-mail</Label>
        <Input
          id={emailId}
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="dean@college.edu"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={siteId}>Website</Label>
        <Input
          id={siteId}
          required
          value={site}
          onChange={(e) => setSite(e.target.value)}
          placeholder="www.college.edu"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={pagesId}>Page limit</Label>
        <Input
          id={pagesId}
          inputMode="numeric"
          value={pages}
          onChange={(e) => setPages(e.target.value)}
          placeholder="10000"
        />
      </div>
      <Button type="submit" disabled={start.isPending}>
        {start.isPending ? 'Starting…' : 'Start crawl'}
      </Button>
      {start.isError && (
        <p role="alert" className="text-sm text-destructive sm:col-span-4">
          {(start.error as Error).message}
        </p>
      )}
      {start.isSuccess && (
        <p role="status" className="text-sm sm:col-span-4">
          Crawling {start.data.prospect.host} for {start.data.prospect.email}.
          We will e-mail you when it finishes.
        </p>
      )}
    </form>
  );
}

export function Prospects() {
  const list = useQuery({
    queryKey: ['prospects'],
    queryFn: prospectsApi.list,
    refetchInterval: 30_000,
  });
  const rows = list.data ?? [];
  return (
    <div className="space-y-6">
      <StartForm />
      {list.isError && (
        <p role="alert" className="text-sm text-destructive">
          Could not load prospects: {(list.error as Error).message}
        </p>
      )}
      <Table>
        <TableCaption>
          {list.isLoading
            ? 'Loading…'
            : rows.length
              ? `${plural(rows.length, 'prospect crawl')}, newest first`
              : 'No prospect crawls yet.'}
        </TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Prospect</TableHead>
            <TableHead scope="col">Site</TableHead>
            <TableHead scope="col">Crawl</TableHead>
            <TableHead scope="col">Signed in</TableHead>
            <TableHead scope="col">Started</TableHead>
            <TableHead scope="col">
              <span className="sr-only">Sign-in link</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((p) => (
            <TableRow key={p.id}>
              <TableCell>{p.email}</TableCell>
              <TableCell>{p.host}</TableCell>
              <TableCell>{prospectStatus(p)}</TableCell>
              <TableCell>{day(p.signed_in_at) || 'Not yet'}</TableCell>
              <TableCell>{day(p.created_at)}</TableCell>
              <TableCell>
                <CopyLink url={p.sign_in_url} email={p.email} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
