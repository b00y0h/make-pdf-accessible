// The free plan's page allowance: 50 pages in all, no card needed (BUSINESS-PLAN s5, the
// marketing site and the WordPress connect page all say so). The number comes from
// plan_limits (limits.ts): a plan whose pages are included 'once' is capped here. Paid plans
// are not: their included pages are yearly and the overage is billed (billing.ts).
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
import type { PlanLimits } from './limits.ts';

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
 * Why `pages` more pages are refused under `limits` after `used`, or null when they fit. With
 * `pages` unknown (at upload), only an allowance already used up is refused.
 */
export function overAllowance(
  limits: Pick<PlanLimits, 'plan' | 'includedPages' | 'includedPer'>,
  used: number,
  pages: number | null
): string | null {
  if (limits.includedPer !== 'once') return null;
  const cap = limits.includedPages;
  const name = `the ${limits.plan} plan`;
  if (pages === null) {
    if (used < cap) return null;
    return `${name}'s ${cap} pages are used; upgrade to keep remediating`;
  }
  if (used + pages <= cap) return null;
  const left = Math.max(0, cap - used);
  return (
    `this PDF has ${pages} pages and ${name} has ${left} of its ` +
    `${cap} left; upgrade to remediate it`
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
