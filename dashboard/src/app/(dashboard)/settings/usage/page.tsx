'use client';

import React, { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ErrorText, NotAllowed, Section } from '@/components/settings/Section';
import { useTenant } from '@/components/settings/useTenant';
import {
  duration,
  modelRows,
  stageLabel,
  stageRows,
  usageApi,
} from '@/lib/usage';

const PERIODS = [
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
  { days: 365, label: 'Last 12 months' },
];

const number = (n: number) => n.toLocaleString();

export default function UsagePage() {
  const tenant = useTenant();
  const periodId = useId();
  const [days, setDays] = useState(30);
  const allowed = tenant.can('jobs:read');
  const usage = useQuery({
    queryKey: ['usage', days],
    queryFn: () => usageApi.get(days),
    enabled: allowed,
  });

  const heading = (
    <header>
      <h1 className="text-2xl font-semibold">Usage</h1>
      <p className="text-muted-foreground">
        What your documents used, stage by stage: pages, figures described,
        structure checks, processing time and model tokens. Pages delivered are
        what your plan counts.
      </p>
    </header>
  );
  if (tenant.isPending)
    return (
      <div className="space-y-8">
        {heading}
        <p>Loading…</p>
      </div>
    );
  if (!allowed)
    return (
      <div className="space-y-8">
        {heading}
        <NotAllowed what="usage" />
      </div>
    );

  const data = usage.data;
  const stages = data ? stageRows(data.totals) : [];
  const models = data ? modelRows(data.totals) : [];
  const delivered = stages.find((s) => s.stage === 'job')?.pages ?? 0;

  return (
    <div className="space-y-8">
      {heading}
      <div className="space-y-1">
        <label htmlFor={periodId} className="text-sm font-medium">
          Period
        </label>
        <select
          id={periodId}
          className="block h-9 rounded-md border bg-background px-2 text-sm"
          value={days}
          onChange={(event) => setDays(Number(event.target.value))}
        >
          {PERIODS.map((p) => (
            <option key={p.days} value={p.days}>
              {p.label}
            </option>
          ))}
        </select>
      </div>
      <ErrorText error={usage.error} />
      {usage.isLoading || !data ? (
        <p>Loading…</p>
      ) : (
        <>
          <p aria-live="polite">
            {number(delivered)} {delivered === 1 ? 'page' : 'pages'} delivered
            from {number(data.jobs)} {data.jobs === 1 ? 'job' : 'jobs'}.
          </p>
          <Section
            title="By stage"
            description="Processing time is the time each stage's steps ran, retries included."
          >
            {stages.length ? (
              <Table>
                <TableCaption className="sr-only">Usage by stage</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Stage</TableHead>
                    <TableHead scope="col" className="text-right">
                      Pages
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      Figures or elements
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      Processing time
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stages.map((s) => (
                    <TableRow key={s.stage}>
                      <TableHead scope="row" className="font-normal">
                        {s.label}
                      </TableHead>
                      <TableCell className="text-right">
                        {s.pages ? number(s.pages) : '—'}
                      </TableCell>
                      <TableCell className="text-right">
                        {s.items ? number(s.items) : '—'}
                      </TableCell>
                      <TableCell className="text-right">
                        {s.busyMs ? duration(s.busyMs) : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <p className="text-sm text-muted-foreground">
                Nothing processed in this period.
              </p>
            )}
          </Section>
          <Section
            title="Model tokens"
            description="Tokens sent to and returned by AI models, for alt text and structure checks."
          >
            {models.length ? (
              <Table>
                <TableCaption className="sr-only">
                  Model tokens by stage and model
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Stage</TableHead>
                    <TableHead scope="col">Model</TableHead>
                    <TableHead scope="col" className="text-right">
                      Input tokens
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      Output tokens
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {models.map((m) => (
                    <TableRow key={`${m.stage}|${m.model}`}>
                      <TableHead scope="row" className="font-normal">
                        {stageLabel(m.stage)}
                      </TableHead>
                      <TableCell>{m.model}</TableCell>
                      <TableCell className="text-right">
                        {number(m.input)}
                      </TableCell>
                      <TableCell className="text-right">
                        {number(m.output)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <p className="text-sm text-muted-foreground">
                No model was called in this period.
              </p>
            )}
          </Section>
        </>
      )}
    </div>
  );
}
