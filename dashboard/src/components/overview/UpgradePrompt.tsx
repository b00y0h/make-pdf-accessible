'use client';

import React from 'react';
import Link from 'next/link';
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
/** Backlog Sprints are invoiced by hand (Stripe invoice): the request comes to us. */
const SALES_EMAIL = 'hello@makepdfaccessible.com';

/** A pre-filled e-mail asking for a Backlog Sprint quote for these sites. */
export function sprintMailto(hosts: string[], documents: number): string {
  const sites = hosts.join(', ') || 'our site';
  const subject = `Backlog Sprint for ${sites}`;
  const body = `We would like a quote for a Backlog Sprint to fix the ${documents.toLocaleString('en-US')} documents your crawl of ${sites} found.\n\nPlease send an invoice to:\n`;
  return `mailto:${SALES_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

/**
 * The offer of a paid plan, shown on the free plan once a crawl's triage has
 * found documents that need work: what was found, what the free plan covers,
 * one button to Starter's checkout for this organization, and a request for a
 * Backlog Sprint (we fix the backlog for a fixed fee, invoiced). On the
 * Overview it also links to the full list of what the crawl found.
 */
export function UpgradePrompt({
  sites,
  listLink = false,
}: {
  sites: Site[];
  /** Link to the Inventory list (on the Overview, not on the list itself). */
  listLink?: boolean;
}) {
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
            <Button asChild variant="outline">
              <a
                href={sprintMailto(
                  sites.map((s) => hostOf(s.base_url)),
                  offer.documents
                )}
              >
                Ask for a Backlog Sprint quote
              </a>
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
        <p className="text-muted-foreground">
          A Backlog Sprint is a fixed fee: we fix the documents your site needs,
          and you pay by card or purchase order against our invoice.
        </p>
        {listLink && (
          <p>
            <Link className="underline" href="/inventory">
              See every PDF we found, and where it is linked
            </Link>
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
