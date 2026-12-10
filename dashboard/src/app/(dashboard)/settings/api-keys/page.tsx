'use client';

import React from 'react';
import { ApiKeys } from '@/components/settings/ApiKeys';

export default function APIKeysPage() {
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">API keys</h1>
        <p className="text-muted-foreground">
          Keys let your own scripts upload documents and fetch results through
          the jobs API. Each key works only for this organization.
        </p>
      </header>
      <ApiKeys />
    </div>
  );
}
