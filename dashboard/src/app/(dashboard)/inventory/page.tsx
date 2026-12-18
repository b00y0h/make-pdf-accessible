'use client';

import React, { Suspense, useEffect, useId, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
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
import { ImportForm } from '@/components/inventory/ImportForm';
import { ItemDrawer } from '@/components/inventory/ItemDrawer';
import { SitePicker } from '@/components/inventory/SitePicker';
import { useSite } from '@/components/inventory/useSite';
import { UpgradePrompt } from '@/components/overview/UpgradePrompt';
import {
  DECISIONS,
  type InventoryItem,
  NO_REMEDIATION_LABEL,
  REMEDIATION_LABELS,
  decisionLabel,
  inventoryApi,
  remediationLabel,
} from '@/lib/inventory';

const PAGE = 100;

function InventoryScreen() {
  const decisionId = useId();
  const remediationId = useId();
  const searchId = useId();
  const { sites, siteId, setSiteId } = useSite();
  const [decision, setDecision] = useState('');
  const [remediation, setRemediation] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<InventoryItem | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const items = useInfiniteQuery({
    queryKey: ['inventory', siteId, decision, remediation, q],
    queryFn: ({ pageParam }) =>
      inventoryApi.items(siteId!, {
        decision,
        remediation,
        q,
        cursor: pageParam || undefined,
        limit: PAGE,
      }),
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: !!siteId,
  });

  const rows = items.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Inventory</h1>
        <p className="text-muted-foreground">
          Every document found on the site, most urgent first. Open one to see
          why triage decided what it did, or to change the decision.
        </p>
      </header>

      <SitePicker
        sites={sites.data ?? []}
        siteId={siteId}
        onChange={setSiteId}
        showCrawl
      />

      {sites.isError && (
        <p role="alert" className="text-destructive">
          {(sites.error as Error).message}
        </p>
      )}

      {siteId && (
        <>
          {/* On the free plan, once triage found work: buy right from the list. */}
          <UpgradePrompt
            sites={(sites.data ?? []).filter((s) => s.id === siteId)}
          />
          <ImportForm siteId={siteId} />
          <div className="flex flex-wrap items-end gap-4">
            <div className="flex flex-col gap-1">
              <Label htmlFor={decisionId}>Decision</Label>
              <select
                id={decisionId}
                className="h-10 rounded-md border bg-background px-3 text-sm"
                value={decision}
                onChange={(event) => setDecision(event.target.value)}
              >
                <option value="">All</option>
                {DECISIONS.map((d) => (
                  <option key={d} value={d}>
                    {decisionLabel(d)}
                  </option>
                ))}
                <option value="none">{decisionLabel(null)}</option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={remediationId}>Remediation status</Label>
              <select
                id={remediationId}
                className="h-10 rounded-md border bg-background px-3 text-sm"
                value={remediation}
                onChange={(event) => setRemediation(event.target.value)}
              >
                <option value="">All</option>
                {Object.entries(REMEDIATION_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
                <option value="none">{NO_REMEDIATION_LABEL}</option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={searchId}>Search titles and addresses</Label>
              <Input
                id={searchId}
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="w-72"
              />
            </div>
          </div>

          <p
            role="status"
            aria-live="polite"
            className="text-sm text-muted-foreground"
          >
            {items.isLoading
              ? 'Loading documents…'
              : `Showing ${rows.length.toLocaleString()} document${rows.length === 1 ? '' : 's'}${items.hasNextPage ? ' (more below)' : ''}.`}
          </p>

          <Table>
            <TableCaption className="sr-only">
              Documents on the site, ordered by priority then size
            </TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Document</TableHead>
                <TableHead scope="col">Decision</TableHead>
                <TableHead scope="col">Status</TableHead>
                <TableHead scope="col" className="text-right">
                  Priority
                </TableHead>
                <TableHead scope="col" className="text-right">
                  Pages
                </TableHead>
                <TableHead scope="col">Kind</TableHead>
                <TableHead scope="col" className="text-right">
                  Linked from
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((item) => (
                <TableRow key={item.id}>
                  <TableCell className="max-w-md">
                    <button
                      type="button"
                      className="text-left underline-offset-2 hover:underline focus-visible:outline-2"
                      onClick={() => setOpen(item)}
                    >
                      <span className="block truncate font-medium">
                        {item.title || item.url.split('/').pop() || item.url}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {item.url}
                      </span>
                    </button>
                  </TableCell>
                  <TableCell>{decisionLabel(item.decision)}</TableCell>
                  <TableCell>{remediationLabel(item.remediation)}</TableCell>
                  <TableCell className="text-right">
                    {item.priority ?? '–'}
                  </TableCell>
                  <TableCell className="text-right">
                    {item.page_count ?? '–'}
                  </TableCell>
                  <TableCell>{item.document_class}</TableCell>
                  <TableCell className="text-right">
                    {item.inbound_page_count}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          {items.isError && (
            <p role="alert" className="text-destructive">
              {(items.error as Error).message}
            </p>
          )}

          {items.hasNextPage && (
            <Button
              variant="outline"
              onClick={() => items.fetchNextPage()}
              disabled={items.isFetchingNextPage}
            >
              {items.isFetchingNextPage ? 'Loading…' : `Load ${PAGE} more`}
            </Button>
          )}
        </>
      )}

      <ItemDrawer item={open} onClose={() => setOpen(null)} />
    </div>
  );
}

export default function InventoryPage() {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <InventoryScreen />
    </Suspense>
  );
}
