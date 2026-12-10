'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { User, Settings, ShieldCheck, LifeBuoy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { useSession, signOut } from '@/lib/auth-client';
import { accountPageUrl } from '@/lib/session';

interface HeaderProps {
  title?: string;
}

export function Header({ title }: HeaderProps) {
  const [isClient, setIsClient] = useState(false);
  const { data: session, isPending } = useSession();

  // Handle hydration
  useEffect(() => {
    setIsClient(true);
  }, []);

  const user = session?.user;
  const isAdmin = user?.role === 'admin';
  const active = session?.active
    ? session.memberships.find((m) => m.tenantId === session.active?.tenantId)
    : undefined;

  const logout = async () => {
    await signOut();
    window.location.href = '/sign-in';
  };

  // Show loading during SSR and hydration
  if (!isClient) {
    return (
      <header className="flex h-16 items-center justify-between border-b bg-background px-6">
        <div className="flex items-center gap-4">
          {title && <h1 className="text-xl font-semibold">{title}</h1>}
        </div>
        <div className="flex items-center gap-4">
          <div className="h-8 w-8 rounded-full bg-muted animate-pulse" />
        </div>
      </header>
    );
  }

  const getUserInitials = () => {
    if (user?.name) {
      return user.name
        .split(' ')
        .map((n) => n.charAt(0))
        .join('')
        .toUpperCase();
    }
    return user?.email?.charAt(0)?.toUpperCase() || 'U';
  };

  // Show loading state while auth is initializing
  if (isPending) {
    return (
      <header className="flex h-16 items-center justify-between border-b bg-background px-6">
        <div className="flex items-center gap-4">
          {title && <h1 className="text-xl font-semibold">{title}</h1>}
        </div>
        <div className="flex items-center gap-4">
          <div className="h-8 w-8 rounded-full bg-muted animate-pulse" />
        </div>
      </header>
    );
  }

  return (
    <header className="flex h-16 items-center justify-between border-b bg-background px-6">
      <div className="flex items-center gap-4">
        {title && <h1 className="text-xl font-semibold">{title}</h1>}
      </div>

      <div className="flex items-center gap-4">
        {/* Admin Link - Only visible to admin users */}
        {isAdmin && (
          <Link href="/admin">
            <Button variant="outline" size="sm" className="gap-2">
              <ShieldCheck className="h-4 w-4" />
              Admin Panel
            </Button>
          </Link>
        )}

        {active && (
          <p className="hidden text-sm text-muted-foreground md:block">
            {active.name}
          </p>
        )}

        {/* User Menu */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              className="relative h-8 w-8 rounded-full"
              aria-label={`${getUserInitials()}, your account menu`}
            >
              <Avatar className="h-8 w-8">
                <AvatarFallback>{getUserInitials()}</AvatarFallback>
              </Avatar>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-56" align="end" forceMount>
            <DropdownMenuLabel className="font-normal">
              <div className="flex flex-col space-y-1">
                <p className="text-sm font-medium leading-none">
                  {user?.name || 'No name set'}
                </p>
                <p className="text-xs leading-none text-muted-foreground">
                  {user?.email}
                </p>
                {active && (
                  <p className="text-xs leading-none text-muted-foreground">
                    {active.name},{' '}
                    <span className="capitalize">{active.role}</span>
                  </p>
                )}
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />

            {/* Admin-only menu item */}
            {isAdmin && (
              <>
                <DropdownMenuItem asChild>
                  <Link href="/admin" className="w-full cursor-pointer">
                    <ShieldCheck className="mr-2 h-4 w-4" />
                    Admin Panel
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}

            <DropdownMenuItem asChild>
              <a href={accountPageUrl()} className="w-full cursor-pointer">
                <User className="mr-2 h-4 w-4" />
                Profile and password
              </a>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href="/settings" className="w-full cursor-pointer">
                <Settings className="mr-2 h-4 w-4" />
                Settings
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <a
                href="https://makepdfaccessible.com/contact"
                className="w-full cursor-pointer"
              >
                <LifeBuoy className="mr-2 h-4 w-4" />
                Help
              </a>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={logout} className="text-red-600">
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
