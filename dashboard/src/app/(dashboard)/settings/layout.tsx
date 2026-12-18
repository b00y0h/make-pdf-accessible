'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';

const TABS = [
  { href: '/settings', label: 'General' },
  { href: '/settings/members', label: 'Team' },
  { href: '/settings/sso', label: 'Sign-in and SSO' },
  { href: '/settings/billing', label: 'Plan and usage' },
  { href: '/settings/usage', label: 'Usage by stage' },
  { href: '/settings/api-keys', label: 'API keys' },
  { href: '/settings/integrations', label: 'Integrations' },
  { href: '/settings/audit', label: 'Audit log' },
];

export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  return (
    <div className="space-y-6">
      <nav aria-label="Settings" className="border-b">
        <ul className="-mb-px flex flex-wrap gap-1">
          {TABS.map((tab) => {
            const current = pathname === tab.href;
            return (
              <li key={tab.href}>
                <Link
                  href={tab.href}
                  aria-current={current ? 'page' : undefined}
                  className={cn(
                    'inline-block border-b-2 px-3 py-2 text-sm font-medium',
                    current
                      ? 'border-primary text-foreground'
                      : 'border-transparent text-muted-foreground hover:text-foreground'
                  )}
                >
                  {tab.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      {children}
    </div>
  );
}
