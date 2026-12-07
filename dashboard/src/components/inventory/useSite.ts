'use client';

import { useCallback } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { inventoryApi } from '@/lib/inventory';

/** The site the Inventory, Triage and Plan screens show, kept in `?site=`. */
export function useSite() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const sites = useQuery({
    queryKey: ['sites'],
    queryFn: inventoryApi.sites,
  });
  const chosen = params.get('site');
  const list = sites.data ?? [];
  const siteId =
    (chosen && list.some((s) => s.id === chosen) ? chosen : list[0]?.id) ??
    null;
  const setSiteId = useCallback(
    (id: string) => {
      const next = new URLSearchParams(params.toString());
      next.set('site', id);
      router.replace(`${pathname}?${next.toString()}`);
    },
    [params, pathname, router]
  );
  return { sites, siteId, setSiteId };
}
