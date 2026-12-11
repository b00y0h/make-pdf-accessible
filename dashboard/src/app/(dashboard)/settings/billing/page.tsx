'use client';

import React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import { ErrorText, NotAllowed, Section } from '@/components/settings/Section';
import { useTenant } from '@/components/settings/useTenant';
import { accountApi, planName } from '@/lib/account';
import { plural } from '@/lib/utils';

const PRICING_URL = 'https://makepdfaccessible.com/pricing';
const CONTACT_URL = 'https://makepdfaccessible.com/contact';

const date = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleDateString() : null;

const STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  trialing: 'Trial',
  past_due: 'Payment overdue',
  unpaid: 'Unpaid',
  canceled: 'Cancelled',
  incomplete: 'Waiting for payment',
};

export default function BillingPage() {
  const tenant = useTenant();
  const allowed = tenant.can('billing:manage');
  const billing = useQuery({
    queryKey: ['billing'],
    queryFn: accountApi.billing,
    enabled: allowed,
  });
  const portal = useMutation({
    mutationFn: accountApi.billingPortal,
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
  });
  const upgrade = useMutation({
    mutationFn: () => accountApi.upgrade('starter', 'month'),
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
  });
  // ?upgrade=done|cancelled: back from Stripe Checkout (workers/pipeline billing.ts).
  const [returned, setReturned] = React.useState<string | null>(null);
  React.useEffect(() => {
    setReturned(new URLSearchParams(window.location.search).get('upgrade'));
  }, []);
  // The webhook can land a few seconds after Stripe sends the buyer back.
  const waitingForPlan = returned === 'done' && billing.data?.plan === 'free';
  React.useEffect(() => {
    if (!waitingForPlan) return;
    const timer = setTimeout(() => void billing.refetch(), 3000);
    return () => clearTimeout(timer);
  }, [waitingForPlan, billing]);

  const data = billing.data;
  const usage = data?.usage ?? null;
  const used = usage
    ? Math.min(
        100,
        Math.round(
          (usage.pages_used / Math.max(1, usage.allowance_pages)) * 100
        )
      )
    : 0;
  const sub = data?.subscription ?? null;

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Plan and usage</h1>
        <p className="text-muted-foreground">
          Your plan, the pages it includes and how many you have used. A page is
          counted once, when a document is fixed; documents we have already
          fixed for you are free.
        </p>
      </header>

      {tenant.isPending && <p>Loading…</p>}
      {!tenant.isPending && !allowed && <NotAllowed what="billing" />}
      <ErrorText error={billing.error ?? portal.error ?? upgrade.error} />
      {returned === 'done' && (
        <p role="status" className="rounded-md bg-muted p-4 text-sm">
          {waitingForPlan
            ? 'Thank you. Waiting for the payment to be confirmed…'
            : 'Thank you. Your new plan is active.'}
        </p>
      )}

      {data && (
        <Section title="Your plan">
          <div className="grid gap-4 md:grid-cols-2">
            <Card>
              <CardHeader>
                <CardDescription>Plan</CardDescription>
                <CardTitle>{planName(data.plan)}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1 text-sm text-muted-foreground">
                <p>
                  Includes {plural(data.included_pages ?? 0, 'page')}
                  {data.included_per === 'year' ? ' a year' : ' in all'}.
                  {data.included_per === 'year' &&
                    ' Pages past that are billed at the published rate.'}
                </p>
                {sub && (
                  <p>
                    {STATUS_LABELS[sub.status ?? ''] ?? sub.status}
                    {sub.current_period_end &&
                      (sub.cancel_at_period_end
                        ? `, ends ${date(sub.current_period_end)}`
                        : `, renews ${date(sub.current_period_end)}`)}
                    .
                  </p>
                )}
              </CardContent>
            </Card>

            {usage && (
              <Card>
                <CardHeader>
                  <CardDescription>
                    Pages used
                    {usage.year_started
                      ? ` since ${date(usage.year_started)}`
                      : ''}
                  </CardDescription>
                  <CardTitle>
                    {usage.pages_used.toLocaleString()} of{' '}
                    {plural(usage.allowance_pages, 'page')}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-2 text-sm">
                  <Progress
                    value={used}
                    aria-label={`${used}% of included pages used`}
                  />
                  <p className="text-muted-foreground">
                    {plural(usage.pages_left, 'page')} left.
                    {usage.pages_left === 0 &&
                      (data.included_per === 'once'
                        ? ' Upgrade to keep fixing documents.'
                        : ' New pages are billed as overage.')}
                  </p>
                </CardContent>
              </Card>
            )}
          </div>

          <div className="flex flex-wrap gap-3">
            {sub ? (
              <Button
                type="button"
                onClick={() => portal.mutate()}
                disabled={portal.isPending}
              >
                {portal.isPending
                  ? 'Opening…'
                  : 'Manage payment, invoices and plan'}
              </Button>
            ) : data.plan === 'free' ? (
              <>
                <Button
                  type="button"
                  onClick={() => upgrade.mutate()}
                  disabled={upgrade.isPending}
                >
                  {upgrade.isPending
                    ? 'Opening checkout…'
                    : 'Upgrade to Starter'}
                </Button>
                <Button asChild variant="outline">
                  <a href={PRICING_URL}>Compare plans</a>
                </Button>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                Your plan is billed by invoice.{' '}
                <a className="underline" href={CONTACT_URL}>
                  Contact us
                </a>{' '}
                to change it or for a copy of an invoice.
              </p>
            )}
          </div>
          {sub && (
            <p className="text-sm text-muted-foreground">
              Payments, invoices and cancellation are handled on Stripe&apos;s
              secure page.
            </p>
          )}
        </Section>
      )}
    </div>
  );
}
