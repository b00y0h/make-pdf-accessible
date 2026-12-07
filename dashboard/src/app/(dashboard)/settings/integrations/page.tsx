'use client';

import React from 'react';
import { Connectors } from '@/components/integrations/Connectors';
import { Webhooks } from '@/components/integrations/Webhooks';

export default function IntegrationsPage() {
  return (
    <div className="space-y-10">
      <header>
        <h1 className="text-2xl font-semibold">Integrations</h1>
        <p className="text-muted-foreground">
          Connect your WordPress and Drupal sites, and tell your own systems
          when documents are ready.
        </p>
      </header>
      <Connectors />
      <Webhooks />
    </div>
  );
}
