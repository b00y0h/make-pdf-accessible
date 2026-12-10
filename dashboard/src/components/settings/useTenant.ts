'use client';

import { useSession } from '@/lib/auth-client';

/**
 * The organization the signed-in person is working in, their role there and
 * what it allows. The Workers check the same permissions on every call; this
 * only decides which controls a screen offers.
 */
export function useTenant() {
  const session = useSession();
  const active = session.data?.active ?? null;
  const membership = active
    ? session.data?.memberships.find((m) => m.tenantId === active.tenantId)
    : undefined;
  const permissions = active?.permissions ?? [];
  return {
    isPending: session.isPending,
    error: session.error,
    user: session.data?.user ?? null,
    tenantId: active?.tenantId ?? null,
    tenantName: membership?.name ?? null,
    role: active?.role ?? null,
    can: (permission: string) => permissions.includes(permission),
  };
}
