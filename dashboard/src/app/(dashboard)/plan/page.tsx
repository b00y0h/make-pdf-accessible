'use client';

import { plural } from '@/lib/utils';
import React, { Suspense } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { SitePicker } from '@/components/inventory/SitePicker';
import { useSite } from '@/components/inventory/useSite';
import { PAID, decisionLabel, formatUsd, inventoryApi } from '@/lib/inventory';

function PlanScreen() {
  const { sites, siteId, setSiteId } = useSite();
  const summary = useQuery({
    queryKey: ['triage', siteId],
    queryFn: () => inventoryApi.triage(siteId!),
    enabled: !!siteId,
  });
  const site = (sites.data ?? []).find((s) => s.id === siteId);
  const data = summary.data;
  const retired = data
    ? (data.by_decision.delete?.items ?? 0) +
      (data.by_decision.archive?.items ?? 0)
    : 0;

  return (
    <div className="space-y-6">
      <header className="print:hidden">
        <h1 className="text-2xl font-semibold">Plan</h1>
        <p className="text-muted-foreground">
          The remediation plan to share: download every document with its
          decision as a spreadsheet, the plan as an accessible PDF, or print
          this summary.
        </p>
      </header>

      <div className="print:hidden">
        <SitePicker
          sites={sites.data ?? []}
          siteId={siteId}
          onChange={setSiteId}
        />
      </div>

      {siteId && (
        <div className="flex gap-3 print:hidden">
          <Button asChild>
            <a href={inventoryApi.planCsvUrl(siteId)} download>
              Download the plan (CSV)
            </a>
          </Button>
          <Button asChild variant="outline">
            <a href={inventoryApi.planPdfUrl(siteId)} download>
              Download the plan (accessible PDF)
            </a>
          </Button>
          <Button variant="outline" onClick={() => window.print()}>
            Print this summary
          </Button>
        </div>
      )}

      {data && site && (
        <article className="max-w-3xl space-y-4">
          <h2 className="text-xl font-semibold">
            Accessibility plan for {site.name || site.base_url}
          </h2>
          <p>
            We found {plural(data.items, 'document')} (
            {plural(data.pages, 'known page')}).{' '}
            {retired
              ? `${retired === 1 ? 'One of them' : `${retired.toLocaleString()} of them`} can be deleted or archived rather than fixed. `
              : ''}
            Fixing the rest costs an estimated{' '}
            <strong>{formatUsd(data.estimated_cost_cents)}</strong> on the{' '}
            {data.plan} plan, against about{' '}
            {formatUsd(data.estimated_manual_cost_cents)} by hand.
          </p>
          <ul className="list-disc pl-6">
            {PAID.filter((d) => data.by_decision[d]).map((d) => {
              const row = data.by_decision[d]!;
              return (
                <li key={d}>
                  {decisionLabel(d)}: {plural(row.items, 'document')},{' '}
                  {plural(row.pages, 'page')},{' '}
                  {formatUsd(row.estimated_cost_cents)}
                </li>
              );
            })}
          </ul>
          <p className="text-sm text-muted-foreground">
            Estimates use the page counts found in the crawl; documents whose
            page count is unknown are not priced. Generated{' '}
            {new Date().toLocaleDateString()}.
          </p>
        </article>
      )}
    </div>
  );
}

export default function PlanPage() {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <PlanScreen />
    </Suspense>
  );
}
