import React from 'react';
import { Prospects } from '@/components/admin/Prospects';

export const metadata = {
  title: 'Prospects - Admin - Make PDF Accessible',
  description: 'Crawl a prospect’s site and send them their results',
};

export default function ProspectsPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Prospects</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          Crawl a prospect&apos;s website for them, tied to their e-mail
          address. We never e-mail the prospect: when the crawl finishes we
          e-mail you the counts and their sign-in link, to put in your own
          message. They sign in with a link sent to that address, no password,
          and land on the list of PDFs we found with the option to buy. A
          prospect has 90 days to sign in; after that the crawl is deleted. This
          screen needs two-step sign-in on your own account.
        </p>
      </div>
      <Prospects />
    </div>
  );
}
