'use client';

import React from 'react';
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { useTenant } from '@/components/settings/useTenant';
import { accountApi } from '@/lib/account';
import { type Site, formatUsd, inventoryApi } from '@/lib/inventory';
import { upsellFor } from '@/lib/upsell';
import { plural } from '@/lib/utils';

const PRICING_URL = 'https://makepdfaccessible.com/pricing/';

/**
 * The offer of a paid plan, shown on the free plan once a crawl's triage has
 * found documents that need work: what was found, what the free plan covers,
 * and one button to Starter's checkout for this organization.
 */
export function UpgradePrompt({ sites }: { sites: Site[] }) {
  const tenant = useTenant();
  const canBuy = tenant.can('billing:manage');
  // The same queries SiteSummary makes, so nothing is fetched twice.
  const triage = useQueries({
    queries: sites.map((site) => ({
      queryKey: ['triage', site.id],
      queryFn: () => inventoryApi.triage(site.id),
    })),
  });
  const billing = useQuery({
    queryKey: ['billing'],
    queryFn: accountApi.billing,
    enabled: canBuy,
  });
  const upgrade = useMutation({
    mutationFn: () => accountApi.upgrade('starter', 'month'),
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
  });

  const summaries = triage.flatMap((q) => (q.data ? [q.data] : []));
  if (summaries.length !== sites.length) return null;
  const offer = upsellFor(
    summaries,
    billing.data?.included_per === 'once'
      ? (billing.data.usage?.pages_left ?? billing.data.included_pages ?? 0)
      : null
  );
  if (!offer) return null;

  return (
    <Card className="border-primary" aria-labelledby="upgrade-heading">
      <CardHeader>
        <CardTitle id="upgrade-heading" className="text-xl">
          {plural(offer.documents, 'document')} on your site{' '}
          {offer.documents === 1 ? 'needs' : 'need'} work
        </CardTitle>
        <CardDescription>
          {plural(offer.pages, 'page')} in all, estimated at{' '}
          {formatUsd(offer.costCents)} at free-plan rates.
          {billing.data && offer.beyondFree > 0
            ? ` That is ${plural(offer.beyondFree, 'page')} more than your free plan covers.`
            : ''}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p>
          Starter includes pages every year at a lower price per page, keeps
          your site crawled on a schedule, and gives every fixed document an
          evidence pack you can show an auditor.
        </p>
        {canBuy ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              onClick={() => upgrade.mutate()}
              disabled={upgrade.isPending}
            >
              {upgrade.isPending ? 'Opening checkout…' : 'Upgrade to Starter'}
            </Button>
            <a className="underline" href={PRICING_URL}>
              Compare plans
            </a>
          </div>
        ) : (
          <p className="text-muted-foreground">
            Ask an owner of your organization to choose a plan.
          </p>
        )}
        {upgrade.isError && (
          <p role="alert" className="text-destructive">
            Could not open checkout: {(upgrade.error as Error).message}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
