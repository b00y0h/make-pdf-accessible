'use client';

import { useCallback, useEffect, useState } from 'react';
import type { DashboardSession } from '@/lib/session';
import { signInPageUrl } from '@/lib/session';

export type { DashboardSession } from '@/lib/session';

/**
 * The signed-in person, for client components. The dashboard's own
 * /api/session route asks the auth Worker (see lib/session.ts); the answer is
 * shared by every component on the page and fetched once.
 */
let current: Promise<DashboardSession | null> | null = null;

function loadSession(): Promise<DashboardSession | null> {
  if (!current) {
    current = fetch('/api/session', { cache: 'no-store' }).then(
      async (response) => {
        if (response.status === 401) return null;
        if (!response.ok) throw new Error(`session check: ${response.status}`);
        return (await response.json()) as DashboardSession;
      }
    );
    // A failed check is retried by the next caller instead of sticking.
    current.catch(() => {
      current = null;
    });
  }
  return current;
}

export function useSession(): {
  data: DashboardSession | null;
  isPending: boolean;
  error: Error | null;
  refetch: () => void;
} {
  const [data, setData] = useState<DashboardSession | null>(null);
  const [isPending, setPending] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let live = true;
    loadSession().then(
      (session) => {
        if (!live) return;
        setData(session);
        setError(null);
        setPending(false);
      },
      (failure: Error) => {
        if (!live) return;
        setError(failure);
        setPending(false);
      }
    );
    return () => {
      live = false;
    };
  }, [round]);

  const refetch = useCallback(() => {
    current = null;
    setRound((n) => n + 1);
  }, []);

  return { data, isPending, error, refetch };
}

/** Ends the session on the auth Worker. */
export async function signOut(): Promise<void> {
  const response = await fetch('/api/sign-out', { method: 'POST' });
  current = null;
  if (!response.ok) throw new Error('could not sign out');
}

/** Sends the browser to the sign-in page, coming back to `returnTo`. */
export function goToSignIn(returnTo = '/dashboard'): void {
  window.location.href = signInPageUrl(returnTo);
}
