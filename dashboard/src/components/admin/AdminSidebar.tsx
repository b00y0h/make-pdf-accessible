'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useSession, signOut } from '@/lib/auth-client';
import {
  Home as HomeIcon,
  Users as UsersIcon,
  FileText as DocumentTextIcon,
  Settings as CogIcon,
  Shield as ShieldCheckIcon,
  BarChart3 as ChartBarIcon,
  Globe as GlobeIcon,
} from 'lucide-react';

const navigation = [
  { name: 'Dashboard', href: '/admin', icon: HomeIcon },
  { name: 'Users', href: '/admin/users', icon: UsersIcon },
  { name: 'Prospects', href: '/admin/prospects', icon: GlobeIcon },
  { name: 'Documents', href: '/admin/documents', icon: DocumentTextIcon },
  { name: 'Analytics', href: '/admin/analytics', icon: ChartBarIcon },
  { name: 'Audit Logs', href: '/admin/audit', icon: ShieldCheckIcon },
  { name: 'Settings', href: '/admin/settings', icon: CogIcon },
];

function classNames(...classes: string[]) {
  return classes.filter(Boolean).join(' ');
}

export function AdminSidebar() {
  const pathname = usePathname();
  const { data: session } = useSession();
  const user = session?.user;

  const logout = async () => {
    await signOut();
    window.location.href = '/sign-in';
  };

  return (
    <aside aria-label="Admin" className="flex flex-col w-64 bg-gray-800">
      {/* Logo */}
      <div className="flex items-center justify-center h-16 px-4 bg-gray-900">
        <p className="text-white text-lg font-semibold">
          Make PDF Accessible admin
        </p>
      </div>

      {/* Navigation */}
      <div className="flex-1 flex flex-col pt-5 pb-4 overflow-y-auto">
        <nav aria-label="Admin sections" className="mt-5 flex-1 px-2 space-y-1">
          {navigation.map((item) => {
            const isCurrent = pathname === item.href;
            return (
              <Link
                key={item.name}
                href={item.href}
                aria-current={isCurrent ? 'page' : undefined}
                className={classNames(
                  isCurrent
                    ? 'bg-gray-900 text-white'
                    : 'text-gray-300 hover:bg-gray-700 hover:text-white',
                  'group flex items-center px-2 py-2 text-sm font-medium rounded-md'
                )}
              >
                <item.icon
                  className={classNames(
                    isCurrent
                      ? 'text-gray-300'
                      : 'text-gray-400 group-hover:text-gray-300',
                    'mr-3 shrink-0 h-6 w-6'
                  )}
                  aria-hidden="true"
                />
                {item.name}
              </Link>
            );
          })}
        </nav>
      </div>

      {/* User section */}
      <div className="shrink-0 flex border-t border-gray-700 p-4">
        <div className="shrink-0 w-full group block">
          <div className="flex items-center">
            <div className="shrink-0">
              <div className="h-10 w-10 rounded-full bg-gray-600 flex items-center justify-center">
                <span className="text-white text-sm font-medium">
                  {user?.name?.charAt(0)?.toUpperCase() ||
                    user?.email?.charAt(0)?.toUpperCase() ||
                    'A'}
                </span>
              </div>
            </div>
            <div className="ml-3 flex-1 min-w-0">
              <p className="text-sm font-medium text-white truncate">
                {user?.name || user?.email}
              </p>
              <p className="text-xs text-gray-400 capitalize">
                {(user as any)?.role} User
              </p>
            </div>
          </div>
          <div className="mt-2">
            <button
              type="button"
              onClick={logout}
              className="w-full text-left text-xs text-gray-400 hover:text-white"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
