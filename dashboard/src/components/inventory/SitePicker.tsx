'use client';

import { plural } from '@/lib/utils';
import React, { useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  ApiError,
  inventoryApi,
  OUTPUT_PREFERENCES,
  SCHEDULES,
  type OutputPreference,
  type Schedule,
  type Site,
} from '@/lib/inventory';

interface Props {
  sites: Site[];
  siteId: string | null;
  onChange: (id: string) => void;
  /** Show the crawl status and the button that starts one. */
  showCrawl?: boolean;
}

const ACTIVE = new Set(['queued', 'running']);

export function SitePicker({ sites, siteId, onChange, showCrawl }: Props) {
  const selectId = useId();
  const urlId = useId();
  const scheduleId = useId();
  const outputId = useId();
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const [message, setMessage] = useState('');
  // A choice not saved yet, for the site it was made on. The select saves nothing on
  // change: arrow keys fire change, and each save re-triages the whole site.
  const [draft, setDraft] = useState<{
    siteId: string;
    value: OutputPreference;
  } | null>(null);
  // Set as the form submits, so a second Enter before React re-renders sends nothing.
  const saving = useRef(false);

  const site = useQuery({
    queryKey: ['site', siteId],
    queryFn: () => inventoryApi.site(siteId!),
    enabled: !!siteId && !!showCrawl,
    refetchInterval: (query) =>
      query.state.data?.last_crawl &&
      ACTIVE.has(query.state.data.last_crawl.status)
        ? 3000
        : false,
  });

  const add = useMutation({
    mutationFn: () => inventoryApi.addSite(url),
    onSuccess: async (created) => {
      setUrl('');
      setMessage(`Added ${created.base_url}.`);
      await queryClient.invalidateQueries({ queryKey: ['sites'] });
      onChange(created.id);
    },
    onError: (error) =>
      setMessage(
        error instanceof ApiError ? error.message : 'Could not add the site.'
      ),
  });

  const crawl = useMutation({
    mutationFn: () => inventoryApi.startCrawl(siteId!),
    onSettled: async () => {
      setMessage('Crawl started. This page updates as it runs.');
      await queryClient.invalidateQueries({ queryKey: ['site', siteId] });
    },
  });

  const schedule = useMutation({
    mutationFn: (value: Schedule | null) =>
      inventoryApi.updateSite(siteId!, { schedule: value }),
    onSuccess: async (updated) => {
      setMessage(
        updated.schedule && updated.next_crawl_at
          ? `Next crawl ${new Date(updated.next_crawl_at).toLocaleString()}.`
          : 'Crawls only when you start one.'
      );
      await queryClient.invalidateQueries({ queryKey: ['site', siteId] });
    },
    onError: (error) =>
      setMessage(
        error instanceof ApiError
          ? error.message
          : 'Could not change the schedule.'
      ),
  });

  const output = useMutation({
    mutationFn: (value: OutputPreference) =>
      inventoryApi.updateSite(siteId!, { output_preference: value }),
    onSuccess: async (updated) => {
      setDraft(null);
      setMessage(
        `Documents on this site: ${OUTPUT_PREFERENCES[updated.output_preference]}.`
      );
      // The Worker re-triaged the site: its decisions may have changed.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['site', siteId] }),
        queryClient.invalidateQueries({ queryKey: ['inventory'] }),
        queryClient.invalidateQueries({ queryKey: ['triage'] }),
      ]);
    },
    onError: (error) =>
      setMessage(
        error instanceof ApiError
          ? error.message
          : 'Could not change what happens to the documents.'
      ),
    onSettled: () => {
      saving.current = false;
    },
  });
  const stored = site.data?.site.output_preference ?? 'rules';
  const chosen = draft && draft.siteId === siteId ? draft.value : stored;

  const last = site.data?.last_crawl ?? null;
  const running = !!last && ACTIVE.has(last.status);

  return (
    <section aria-label="Site" className="flex flex-wrap items-end gap-4">
      <div className="flex flex-col gap-1">
        <Label htmlFor={selectId}>Site</Label>
        <select
          id={selectId}
          className="h-10 min-w-64 rounded-md border bg-background px-3 text-sm"
          value={siteId ?? ''}
          onChange={(event) => onChange(event.target.value)}
          disabled={!sites.length}
        >
          {!sites.length && <option value="">No sites yet</option>}
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name ? `${s.name} (${s.base_url})` : s.base_url}
            </option>
          ))}
        </select>
      </div>

      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (url.trim()) add.mutate();
        }}
      >
        <div className="flex flex-col gap-1">
          <Label htmlFor={urlId}>Add a site</Label>
          <Input
            id={urlId}
            type="url"
            placeholder="https://www.example.edu"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            className="w-72"
          />
        </div>
        <Button type="submit" variant="outline" disabled={add.isPending}>
          Add
        </Button>
      </form>

      {showCrawl && siteId && (
        <div className="flex min-w-0 max-w-full flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor={scheduleId}>Re-crawl</Label>
            <select
              id={scheduleId}
              className="h-10 rounded-md border bg-background px-3 text-sm"
              value={site.data?.site.schedule ?? ''}
              disabled={!site.data || schedule.isPending}
              onChange={(event) =>
                schedule.mutate((event.target.value || null) as Schedule | null)
              }
            >
              <option value="">Only when I start one</option>
              {Object.entries(SCHEDULES).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <form
            className="flex min-w-0 max-w-full flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (saving.current) return;
              saving.current = true;
              // Empty the status first, so saving the same value is announced again.
              setMessage('');
              output.mutate(chosen);
            }}
          >
            <div className="flex min-w-0 max-w-full flex-col gap-1">
              <Label htmlFor={outputId}>Documents on this site</Label>
              <select
                id={outputId}
                className="h-10 max-w-full rounded-md border bg-background px-3 text-sm"
                value={chosen}
                disabled={!site.data}
                onChange={(event) =>
                  setDraft({
                    siteId,
                    value: event.target.value as OutputPreference,
                  })
                }
              >
                {Object.entries(OUTPUT_PREFERENCES).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <Button
              type="submit"
              variant="outline"
              disabled={!site.data}
              aria-label="Save document output"
            >
              Save
            </Button>
          </form>
          <Button
            onClick={() => crawl.mutate()}
            disabled={running || crawl.isPending}
          >
            {running ? 'Crawling…' : 'Crawl now'}
          </Button>
          {last && (
            <p className="text-sm text-muted-foreground">
              Last crawl {last.status}: {plural(last.pages_fetched, 'page')}{' '}
              fetched, {plural(last.pdfs_found, 'document')} found
              {last.pdfs_new ? `, ${last.pdfs_new.toLocaleString()} new` : ''}
              {last.pdfs_changed
                ? `, ${last.pdfs_changed.toLocaleString()} changed`
                : ''}
              {last.pdfs_removed
                ? `, ${last.pdfs_removed.toLocaleString()} gone`
                : ''}
              .
            </p>
          )}
        </div>
      )}

      <p role="status" aria-live="polite" className="basis-full text-sm">
        {message}
      </p>
    </section>
  );
}
