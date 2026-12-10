'use client';

import { plural } from '@/lib/utils';
import React, { Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { SitePicker } from '@/components/inventory/SitePicker';
import { useSite } from '@/components/inventory/useSite';
import {
  DECISIONS,
  applyWhatIf,
  decisionLabel,
  formatUsd,
  inventoryApi,
} from '@/lib/inventory';

function TriageScreen() {
  const { sites, siteId, setSiteId } = useSite();
  const [excludeReview, setExcludeReview] = useState(false);
  const [keepRetired, setKeepRetired] = useState(false);

  const summary = useQuery({
    queryKey: ['triage', siteId],
    queryFn: () => inventoryApi.triage(siteId!),
    enabled: !!siteId,
  });

  const data = summary.data;
  const whatIf = data
    ? applyWhatIf(data, { excludeReview, keepRetired })
    : null;
  const order = [...DECISIONS, 'none'] as const;

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Triage</h1>
        <p className="text-muted-foreground">
          What to do with each document, and what the work costs on your plan
          compared with remediating every page by hand.
        </p>
      </header>

      <SitePicker
        sites={sites.data ?? []}
        siteId={siteId}
        onChange={setSiteId}
      />

      {summary.isError && (
        <p role="alert" className="text-destructive">
          {(summary.error as Error).message}
        </p>
      )}

      {data && whatIf && (
        <>
          <div className="grid gap-4 md:grid-cols-3">
            <Card>
              <CardHeader>
                <CardDescription>Documents</CardDescription>
                <CardTitle>{data.items.toLocaleString()}</CardTitle>
              </CardHeader>
              <CardContent className="text-sm text-muted-foreground">
                {plural(data.pages, 'known page')}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardDescription>
                  Estimated cost ({data.plan} plan)
                </CardDescription>
                <CardTitle>{formatUsd(whatIf.cost)}</CardTitle>
              </CardHeader>
              <CardContent className="text-sm text-muted-foreground">
                {plural(whatIf.pages, 'page')} to fix
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardDescription>By hand, at $5 a page</CardDescription>
                <CardTitle>{formatUsd(whatIf.manual)}</CardTitle>
              </CardHeader>
              <CardContent className="text-sm text-muted-foreground">
                You save {formatUsd(whatIf.saved)}
              </CardContent>
            </Card>
          </div>

          <fieldset className="space-y-2">
            <legend className="font-medium">What if…</legend>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={excludeReview}
                onChange={(event) => setExcludeReview(event.target.checked)}
              />
              Leave out documents still under review
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={keepRetired}
                onChange={(event) => setKeepRetired(event.target.checked)}
              />
              Keep and fix the documents triage would delete or archive
            </label>
          </fieldset>

          <Table>
            <TableCaption>Totals by decision</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Decision</TableHead>
                <TableHead scope="col" className="text-right">
                  Documents
                </TableHead>
                <TableHead scope="col" className="text-right">
                  Pages
                </TableHead>
                <TableHead scope="col" className="text-right">
                  Estimated cost
                </TableHead>
                <TableHead scope="col" className="text-right">
                  By hand
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {order
                .filter((d) => data.by_decision[d])
                .map((d) => {
                  const row = data.by_decision[d]!;
                  return (
                    <TableRow key={d}>
                      <TableHead scope="row" className="font-normal">
                        {decisionLabel(d === 'none' ? null : d)}
                      </TableHead>
                      <TableCell className="text-right">
                        {row.items.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right">
                        {row.pages.toLocaleString()}
                        {row.unknown_pages
                          ? ` (+${row.unknown_pages} unknown)`
                          : ''}
                      </TableCell>
                      <TableCell className="text-right">
                        {formatUsd(row.estimated_cost_cents)}
                      </TableCell>
                      <TableCell className="text-right">
                        {formatUsd(row.estimated_manual_cost_cents)}
                      </TableCell>
                    </TableRow>
                  );
                })}
            </TableBody>
          </Table>
        </>
      )}
    </div>
  );
}

export default function TriagePage() {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <TriageScreen />
    </Suspense>
  );
}
