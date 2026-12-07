'use client';

import React, { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  ApiError,
  IMPORT_KINDS,
  type ImportKind,
  inventoryApi,
} from '@/lib/inventory';

const MAX_BYTES = 20 * 1024 * 1024;

/** Attach analytics views or a scanner's issue counts to the site's documents. */
export function ImportForm({ siteId }: { siteId: string }) {
  const kindId = useId();
  const fileId = useId();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<ImportKind>('ga4');
  const [file, setFile] = useState<File | null>(null);
  const [message, setMessage] = useState('');

  const upload = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error('Choose a file first.');
      if (file.size > MAX_BYTES) throw new Error('An import is at most 20 MB.');
      return inventoryApi.importFile(siteId, kind, await file.text());
    },
    onSuccess: async (result) => {
      setMessage(
        `Matched ${result.matched.toLocaleString()} of ${result.urls.toLocaleString()} addresses` +
          (result.added
            ? `, added ${result.added.toLocaleString()} new documents`
            : '') +
          (result.triage
            ? `; triage ${result.triage.complete ? 're-ran' : 'is partly re-run'} (${result.triage.decided.toLocaleString()} decisions changed).`
            : '.')
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['inventory'] }),
        queryClient.invalidateQueries({ queryKey: ['triage'] }),
      ]);
    },
    onError: (error) =>
      setMessage(
        error instanceof ApiError || error instanceof Error
          ? error.message
          : 'The import failed.'
      ),
  });

  return (
    <details className="rounded-md border p-4">
      <summary className="cursor-pointer font-medium">
        Import analytics or scanner results
      </summary>
      <form
        className="mt-4 flex flex-wrap items-end gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          upload.mutate();
        }}
      >
        <div className="flex flex-col gap-1">
          <Label htmlFor={kindId}>What the file is</Label>
          <select
            id={kindId}
            className="h-10 rounded-md border bg-background px-3 text-sm"
            value={kind}
            onChange={(event) => setKind(event.target.value as ImportKind)}
          >
            {Object.entries(IMPORT_KINDS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={fileId}>File (CSV or log, up to 20 MB)</Label>
          <input
            id={fileId}
            type="file"
            accept=".csv,.tsv,.txt,.log,text/csv,text/plain"
            className="text-sm"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
        </div>
        <Button type="submit" disabled={!file || upload.isPending}>
          {upload.isPending ? 'Importing…' : 'Import'}
        </Button>
        <p role="status" aria-live="polite" className="basis-full text-sm">
          {message}
        </p>
      </form>
    </details>
  );
}
