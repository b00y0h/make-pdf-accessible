'use client';

import React, { useId, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { ErrorText, Section } from '@/components/settings/Section';
import { useTenant } from '@/components/settings/useTenant';
import { accountApi, planName } from '@/lib/account';
import { accountPageUrl } from '@/lib/session';

const MORE = [
  {
    href: '/settings/members',
    title: 'Team',
    text: 'Add people and choose what each may do.',
  },
  {
    href: '/settings/sso',
    title: 'Sign-in and SSO',
    text: 'Verify your domain and connect campus sign-in.',
  },
  {
    href: '/settings/billing',
    title: 'Plan and usage',
    text: 'Pages used, invoices and payment.',
  },
  {
    href: '/settings/api-keys',
    title: 'API keys',
    text: 'Keys for your own scripts.',
  },
  {
    href: '/settings/integrations',
    title: 'Integrations',
    text: 'WordPress and Drupal sites, and webhooks.',
  },
];

function Fact({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1">
      <dt className="w-48 text-muted-foreground">{label}</dt>
      <dd className="font-medium">{children}</dd>
    </div>
  );
}

function Retention({
  tenantId,
  current,
}: {
  tenantId: string;
  current: number;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const [years, setYears] = useState(current);
  const [done, setDone] = useState('');
  const raise = useMutation({
    mutationFn: () => accountApi.raiseRetention(tenantId, years),
    onSuccess: () => {
      setDone(`Evidence is now kept for ${years} years.`);
      return queryClient.invalidateQueries({ queryKey: ['tenant', tenantId] });
    },
  });
  const choices = [1, 2, 3, 4, 5, 6, 7].filter((n) => n >= current);
  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          window.confirm(
            `Keep evidence for ${years} years? This can't be lowered again: stored evidence is locked for the whole period.`
          )
        )
          raise.mutate();
      }}
    >
      <div className="space-y-1">
        <Label htmlFor={id}>Keep evidence packs for</Label>
        <select
          id={id}
          className="block h-9 rounded-md border bg-background px-2 text-sm"
          value={years}
          onChange={(event) => setYears(Number(event.target.value))}
        >
          {choices.map((n) => (
            <option key={n} value={n}>
              {n === 1 ? '1 year' : `${n} years`}
            </option>
          ))}
        </select>
      </div>
      <Button
        type="submit"
        variant="outline"
        disabled={years === current || raise.isPending}
      >
        Raise
      </Button>
      <p role="status" aria-live="polite" className="basis-full text-sm">
        {done}
      </p>
      <ErrorText error={raise.error} />
    </form>
  );
}

export default function SettingsPage() {
  const tenant = useTenant();
  const tenantId = tenant.tenantId;
  const org = useQuery({
    queryKey: ['tenant', tenantId],
    queryFn: () => accountApi.tenant(tenantId!),
    enabled: !!tenantId,
  });

  return (
    <div className="space-y-8">
      <header>
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="text-muted-foreground">
          Your organization and your own account.
        </p>
      </header>

      {tenant.isPending && <p>Loading…</p>}
      <ErrorText error={tenant.error ?? org.error} />

      {!tenant.isPending && !tenantId && (
        <p className="rounded-md border p-4 text-sm">
          You don&apos;t belong to an organization yet. Ask an owner to add you
          under Team, or sign up for a plan.
        </p>
      )}

      {org.data && (
        <Section title="Organization">
          <dl className="space-y-2 text-sm">
            <Fact label="Name">{org.data.name}</Fact>
            <Fact label="Plan">
              {planName(org.data.plan)}{' '}
              <Link className="font-normal underline" href="/settings/billing">
                See usage
              </Link>
            </Fact>
            <Fact label="Your role">
              <span className="capitalize">{org.data.yourRole}</span>
            </Fact>
            <Fact label="Campus sign-in">
              {org.data.ssoRequired ? 'Required' : 'Optional'}
            </Fact>
            <Fact label="Evidence kept for">
              {org.data.evidenceRetentionYears === 1
                ? '1 year'
                : `${org.data.evidenceRetentionYears} years`}
            </Fact>
          </dl>
          {org.data.yourRole === 'owner' &&
            org.data.evidenceRetentionYears < 7 && (
              <Retention
                tenantId={org.data.id}
                current={org.data.evidenceRetentionYears}
              />
            )}
          <p className="text-sm text-muted-foreground">
            To rename your organization, contact us.
          </p>
        </Section>
      )}

      {tenant.user && (
        <Section title="Your account">
          <dl className="space-y-2 text-sm">
            <Fact label="Name">{tenant.user.name || 'Not set'}</Fact>
            <Fact label="E-mail">{tenant.user.email}</Fact>
          </dl>
          <Button asChild variant="outline">
            <a href={accountPageUrl()}>
              Change your name, password or two-step sign-in
            </a>
          </Button>
        </Section>
      )}

      <Section title="More settings">
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {MORE.map((item) => (
            <li key={item.href}>
              <Link
                href={item.href}
                className="block h-full rounded-md border p-4 hover:bg-accent"
              >
                <span className="font-medium">{item.title}</span>
                <span className="block text-sm text-muted-foreground">
                  {item.text}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
