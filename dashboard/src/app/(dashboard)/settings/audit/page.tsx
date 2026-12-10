'use client';

import React, { useId, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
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
import { accountApi } from '@/lib/account';
import { type AuditEntry, reviewApi } from '@/lib/review';

/** The tables the database audits, in words a customer uses. */
const SUBJECTS: Record<string, string> = {
  tenants: 'Organization',
  memberships: 'Team member',
  sso_connections: 'Sign-in connection',
  tenant_domains: 'Verified domain',
  api_keys: 'API key',
  billing_accounts: 'Billing',
  connectors: 'Integration',
  webhook_endpoints: 'Webhook',
  sites: 'Site',
  documents: 'Document',
  jobs: 'Remediation job',
  deletions: 'Deletion',
  retention_extensions: 'Retention hold',
};

const VERBS: Record<string, string> = {
  insert: 'added',
  update: 'changed',
  delete: 'removed',
};

function describeAction(entry: AuditEntry): string {
  const [table, verb] = entry.action.split('.');
  const subject = SUBJECTS[table] ?? table;
  return `${subject} ${VERBS[verb] ?? verb ?? ''}`.trim();
}

function describeActor(actor: string, emails: Map<string, string>): string {
  if (actor.startsWith('user:'))
    return emails.get(actor.slice(5)) ?? 'A former member';
  if (actor.startsWith('api_key:')) return `API key ${actor.slice(8, 16)}`;
  if (actor === 'system' || !actor) return 'The platform';
  return actor;
}

/** Field names that changed between the before and after rows. */
function changed(entry: AuditEntry): string {
  if (!entry.before || !entry.after) return '';
  const keys = Object.keys(entry.after).filter(
    (k) =>
      !['updated_at', 'created_at'].includes(k) &&
      JSON.stringify(entry.after?.[k]) !== JSON.stringify(entry.before?.[k])
  );
  return keys.join(', ');
}

export default function AuditPage() {
  const tenant = useTenant();
  const filterId = useId();
  const [action, setAction] = useState('');
  const allowed = tenant.can('members:manage');

  const members = useQuery({
    queryKey: ['members', tenant.tenantId],
    queryFn: () => accountApi.members(tenant.tenantId as string),
    enabled: allowed && !!tenant.tenantId,
  });
  const log = useInfiniteQuery({
    queryKey: ['audit', action],
    queryFn: ({ pageParam }) =>
      reviewApi.audit({
        before: pageParam ?? undefined,
        action: action || undefined,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before,
    enabled: allowed,
  });

  const heading = (
    <header>
      <h1 className="text-2xl font-semibold">Audit log</h1>
      <p className="text-muted-foreground">
        Every change to your organization&apos;s settings, members, keys,
        integrations and documents, newest first. The log cannot be edited.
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
        <NotAllowed what="the audit log" />
      </div>
    );

  const emails = new Map(
    (members.data ?? []).map((m) => [m.userId, m.email] as const)
  );
  const entries = log.data?.pages.flatMap((p) => p.entries) ?? [];

  return (
    <div className="space-y-8">
      {heading}
      <Section title="Recorded changes">
        <div className="space-y-1">
          <label htmlFor={filterId} className="text-sm font-medium">
            Show
          </label>
          <select
            id={filterId}
            className="block h-9 rounded-md border bg-background px-2 text-sm"
            value={action}
            onChange={(event) => setAction(event.target.value)}
          >
            <option value="">Everything</option>
            {Object.entries(SUBJECTS).map(([table, label]) => (
              <option key={table} value={`${table}.`}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <ErrorText error={log.error} />
        {log.isLoading ? (
          <p>Loading…</p>
        ) : entries.length ? (
          <>
            <Table>
              <TableCaption className="sr-only">Audit log entries</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">When</TableHead>
                  <TableHead scope="col">Who</TableHead>
                  <TableHead scope="col">What</TableHead>
                  <TableHead scope="col">Fields changed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((entry) => (
                  <TableRow key={entry.id}>
                    <TableCell>
                      <time dateTime={entry.occurred_at}>
                        {new Date(entry.occurred_at).toLocaleString()}
                      </time>
                    </TableCell>
                    <TableCell>{describeActor(entry.actor, emails)}</TableCell>
                    <TableCell>{describeAction(entry)}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {changed(entry) || '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {log.hasNextPage && (
              <Button
                type="button"
                variant="outline"
                disabled={log.isFetchingNextPage}
                onClick={() => log.fetchNextPage()}
              >
                Load older entries
              </Button>
            )}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Nothing recorded yet.</p>
        )}
      </Section>
    </div>
  );
}
