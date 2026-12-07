'use client';

import React, { useState } from 'react';
import { Button } from '@/components/ui/button';

/** A value shown once (a connector key or a signing secret), with a copy button. */
export function SecretNotice({
  title,
  items,
  children,
  onDismiss,
}: {
  title: string;
  items: { label: string; value: string }[];
  children?: React.ReactNode;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState('');

  return (
    <section
      role="status"
      aria-label={title}
      className="space-y-3 rounded-md border border-amber-400 bg-amber-50 p-4 text-sm dark:bg-amber-950"
    >
      <h3 className="font-semibold">{title}</h3>
      <p>
        Copy these now. They are shown only once; you can rotate or revoke them
        later.
      </p>
      <dl className="space-y-2">
        {items.map((item) => (
          <div key={item.label} className="flex flex-wrap items-center gap-2">
            <dt className="font-medium">{item.label}</dt>
            <dd className="flex items-center gap-2">
              <code className="break-all rounded bg-background px-2 py-1">
                {item.value}
              </code>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={async () => {
                  await navigator.clipboard.writeText(item.value);
                  setCopied(item.label);
                }}
              >
                Copy<span className="sr-only"> {item.label}</span>
              </Button>
            </dd>
          </div>
        ))}
      </dl>
      {copied && <p aria-live="polite">Copied the {copied.toLowerCase()}.</p>}
      {children}
      <Button type="button" size="sm" onClick={onDismiss}>
        I have copied them
      </Button>
    </section>
  );
}
