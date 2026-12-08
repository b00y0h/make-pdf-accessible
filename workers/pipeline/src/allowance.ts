// The free plan's page allowance: 50 pages in all, no card needed (BUSINESS-PLAN s5, the
// marketing site and the WordPress connect page all say so). Paid plans are not capped here:
// their included pages are yearly and the overage is billed (billing.ts).
//
// Two checks, both on the tenant's plan (never a local `tier` override):
//   at upload (submitJob)  a free tenant that has used the allowance gets 402 at once; the
//                          page count is not known yet, and a cache hit is always free
//   after split (remediate) the job's pages are known; with the tenant row locked, a job that
//                          would go past the allowance fails with FREE_PAGES_USED before any
//                          page is processed, so concurrent jobs cannot both slip under it
//
// Used pages are those of the tenant's jobs that were not cache hits and did not fail; a
// partial job counts the pages it delivered, a running one all of its pages.
import type { Tx } from './db.ts';

export const FREE_PAGES = 50;
export const FREE_PAGES_USED = 'FREE_PAGES_USED';

/** Pages a tenant's jobs have used, leaving out `exceptJob` (the one being checked). */
export async function pagesUsed(
  tx: Tx,
  exceptJob: string | null = null
): Promise<number> {
  const rows = await tx.query<{ used: string | number | null }>(
    `SELECT coalesce(sum(page_count - cardinality(failed_pages)), 0) AS used
       FROM jobs
      WHERE tenant_id = app_current_tenant_id() AND NOT cache_hit
        AND status <> 'failed' AND page_count IS NOT NULL
        AND ($1::uuid IS NULL OR id <> $1)`,
    [exceptJob]
  );
  return Number(rows[0]?.used ?? 0);
}

/**
 * Why `pages` more pages are refused on `plan` after `used`, or null when they fit. With
 * `pages` unknown (at upload), only an allowance already used up is refused.
 */
export function overAllowance(
  plan: string | null | undefined,
  used: number,
  pages: number | null
): string | null {
  if ((plan ?? 'free') !== 'free') return null;
  if (pages === null) {
    if (used < FREE_PAGES) return null;
    return `the free plan's ${FREE_PAGES} pages are used; upgrade to keep remediating`;
  }
  if (used + pages <= FREE_PAGES) return null;
  const left = Math.max(0, FREE_PAGES - used);
  return (
    `this PDF has ${pages} pages and the free plan has ${left} of its ` +
    `${FREE_PAGES} left; upgrade to remediate it`
  );
}

/**
 * The tenant's plan, holding a per-tenant lock until the transaction ends (an advisory lock:
 * app_rw may not update tenants), so two jobs' allowance checks run one after the other.
 */
export async function lockPlan(tx: Tx, tenantId: string): Promise<string> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('allowance:' || $1))", [
    tenantId,
  ]);
  const rows = await tx.query<{ plan: string }>(
    'SELECT plan FROM tenants WHERE id = $1',
    [tenantId]
  );
  return rows[0]?.plan ?? 'free';
}
