// Scheduled re-crawls (Inventory Spec 6). A site's schedule is daily, weekly or monthly; an
// hourly cron trigger on this Worker starts the crawls that are due (services/db 0008:
// sites.next_crawl_at and the due_lookup policy) and moves each site's next time on. A crawl
// that is already running counts as started. Drift (new, changed and removed documents) is
// counted on each crawl (crawls.pdfs_new, pdfs_changed, pdfs_removed), and the crawl's own
// triage re-decides only the documents whose result changed.
import { beginCrawl } from './crawls.ts';
import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';

export const SCHEDULES = ['daily', 'weekly', 'monthly'] as const;
export type Schedule = (typeof SCHEDULES)[number];

export const isSchedule = (value: unknown): value is Schedule =>
  typeof value === 'string' && (SCHEDULES as readonly string[]).includes(value);

/** Sites started per cron run; the rest wait for the next hour. */
export const DUE_PER_RUN = 50;

/** When a site on this schedule crawls next, counting from `from`. */
export function nextCrawlAt(schedule: Schedule, from: Date): Date {
  const next = new Date(from.getTime());
  if (schedule === 'daily') next.setUTCDate(next.getUTCDate() + 1);
  else if (schedule === 'weekly') next.setUTCDate(next.getUTCDate() + 7);
  else {
    const day = next.getUTCDate();
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const last = new Date(
      Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)
    ).getUTCDate();
    next.setUTCDate(Math.min(day, last));
  }
  return next;
}

interface DueSite extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  schedule: Schedule;
}

export interface ScheduleRun {
  due: number;
  started: number;
  running: number;
  failed: number;
}

export async function runSchedules(
  env: Env,
  now: Date = new Date()
): Promise<ScheduleRun> {
  const due = await withLookup(env, { 'app.due_sites': 'on' }, (tx) =>
    tx.query<DueSite>(
      `SELECT tenant_id, id, schedule FROM sites
        WHERE schedule IS NOT NULL AND status = 'active' AND next_crawl_at <= now()
        ORDER BY next_crawl_at LIMIT ${DUE_PER_RUN}`
    )
  );
  const run: ScheduleRun = {
    due: due.length,
    started: 0,
    running: 0,
    failed: 0,
  };
  for (const site of due) {
    try {
      const result = await beginCrawl(env, site.tenant_id, site.id, null);
      if (result.existing) run.running++;
      else run.started++;
    } catch (error) {
      run.failed++;
      console.error(`scheduled crawl of site ${site.id} failed`, error);
    }
    // Move on either way, so one broken site does not retry every hour.
    await withTenant(env, site.tenant_id, (tx) =>
      tx.query('UPDATE sites SET next_crawl_at = $2 WHERE id = $1', [
        site.id,
        nextCrawlAt(site.schedule, now).toISOString(),
      ])
    ).catch((error) =>
      console.error(`could not reschedule site ${site.id}`, error)
    );
  }
  console.log(JSON.stringify({ event: 'schedules.run', ...run }));
  return run;
}

/** Frontier rows deleted per statement, and statements per cron run. */
export const PURGE_BATCH = 5000;
export const PURGE_BATCHES = 20;

/**
 * Delete expired crawl_frontier rows of finished crawls (services/db 0010: the policies apply
 * only while app.purge_frontier is on). Each batch is its own transaction, so a long purge
 * holds no lock for long; whatever is left waits for the next hour.
 */
export async function purgeFrontier(env: Env): Promise<number> {
  let purged = 0;
  for (let i = 0; i < PURGE_BATCHES; i++) {
    const rows = await withLookup(env, { 'app.purge_frontier': 'on' }, (tx) =>
      tx.query<{ n: number }>(
        `WITH gone AS (
           DELETE FROM crawl_frontier WHERE ctid IN (
             SELECT ctid FROM crawl_frontier WHERE expires_at <= now()
              LIMIT ${PURGE_BATCH})
           RETURNING 1)
         SELECT count(*)::int AS n FROM gone`
      )
    );
    const n = rows[0]?.n ?? 0;
    purged += n;
    if (n < PURGE_BATCH) break;
  }
  console.log(JSON.stringify({ event: 'frontier.purged', rows: purged }));
  return purged;
}
