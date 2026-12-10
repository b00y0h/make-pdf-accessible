'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';
import {
  LayoutDashboard,
  Upload,
  Clock,
  FileText,
  ImageIcon,
  BarChart3,
  Settings,
  ChevronLeft,
  ChevronRight,
  FolderSearch,
  ListChecks,
  ClipboardList,
  Plug,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Mark, PRODUCT_NAME } from './Mark';

const sidebarItems = [
  {
    title: 'Overview',
    href: '/dashboard',
    icon: LayoutDashboard,
  },
  {
    title: 'Upload',
    href: '/upload',
    icon: Upload,
  },
  {
    title: 'Processing Queue',
    href: '/queue',
    icon: Clock,
  },
  {
    title: 'Documents',
    href: '/documents',
    icon: FileText,
  },
  {
    title: 'Inventory',
    href: '/inventory',
    icon: FolderSearch,
  },
  {
    title: 'Triage',
    href: '/triage',
    icon: ListChecks,
  },
  {
    title: 'Plan',
    href: '/plan',
    icon: ClipboardList,
  },
  {
    title: 'Review',
    href: '/review',
    icon: ImageIcon,
  },
  {
    title: 'Reports',
    href: '/reports',
    icon: BarChart3,
  },
  {
    title: 'Integrations',
    href: '/settings/integrations',
    icon: Plug,
  },
  {
    title: 'Settings',
    href: '/settings',
    icon: Settings,
  },
];

interface SidebarProps {
  isCollapsed: boolean;
  onToggle: () => void;
}

export function Sidebar({ isCollapsed, onToggle }: SidebarProps) {
  const pathname = usePathname();

  return (
    <aside
      aria-label="Main"
      className={cn(
        'relative flex h-screen flex-col border-r bg-background transition-all duration-300',
        isCollapsed ? 'w-16' : 'w-64'
      )}
    >
      {/* Header */}
      <div className="flex h-16 items-center border-b px-4">
        {!isCollapsed && (
          <Link href="/dashboard" className="flex items-center gap-2">
            <Mark className="h-7 w-7 shrink-0" />
            <span className="whitespace-nowrap font-semibold">
              {PRODUCT_NAME}
            </span>
          </Link>
        )}
        {isCollapsed && (
          <Link href="/dashboard" className="mx-auto" aria-label={PRODUCT_NAME}>
            <Mark className="h-7 w-7" />
          </Link>
        )}
      </div>

      {/* Navigation */}
      <nav aria-label="Sections" className="flex-1 space-y-2 p-4">
        {sidebarItems.map((item) => {
          const Icon = item.icon;
          const isActive =
            pathname === item.href || pathname.startsWith(`${item.href}/`);

          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={isActive ? 'page' : undefined}
              aria-label={isCollapsed ? item.title : undefined}
              className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div
                className={cn(
                  'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground',
                  isActive && 'bg-accent text-accent-foreground',
                  isCollapsed && 'justify-center'
                )}
              >
                <Icon className="h-4 w-4" aria-hidden="true" />
                {!isCollapsed && <span>{item.title}</span>}
              </div>
            </Link>
          );
        })}
      </nav>

      {/* Toggle Button */}
      <Button
        variant="ghost"
        size="icon"
        onClick={onToggle}
        aria-label={isCollapsed ? 'Expand the menu' : 'Collapse the menu'}
        aria-expanded={!isCollapsed}
        className="absolute -right-3 top-6 h-6 w-6 rounded-full border bg-background shadow-md hover:bg-accent"
      >
        {isCollapsed ? (
          <ChevronRight className="h-3 w-3" aria-hidden="true" />
        ) : (
          <ChevronLeft className="h-3 w-3" aria-hidden="true" />
        )}
      </Button>
    </aside>
  );
}
