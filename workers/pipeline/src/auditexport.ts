// Monthly audit log exports (Enterprise Spec 4, ADR-0013). Once a calendar month has ended
// (and a day has passed, so no late transaction is still writing into it), the hourly cron
// writes each tenant's audit_log rows for that month to the Object-Locked audit export bucket
// through the pipeline Container: gzipped JSON lines in parts of PART_ROWS rows, then a
// manifest signed with the evidence key (mpa_pipeline.evidence.audit_export). The objects
// are locked until the month's end plus the tenant's evidence retention period.
//
// Every step is safe to repeat: the same rows give the same part bytes, which are not
// written twice, and the manifest has no timestamp. A deploy or an error mid-export leaves
// the month `pending`, and the next run starts it again from the first part.
import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { callPipeline, ensureOk, errorCodeOf } from './pipeline.ts';
import { addYears, tenantRetentionYears } from './retention.ts';

/** Rows per part (a few MB of JSON at most). */
export const PART_ROWS = 5000;
/** Tenant-months exported per cron run; the rest wait for the next hour. */
const MONTHS_PER_RUN = 10;
const MAX_ATTEMPTS = 24;
/** How far back the scan looks for months never exported. */
const LOOKBACK_MONTHS = 12;

/** The first instant of a YYYY-MM month and of the month after it, in UTC. */
export function monthBounds(month: string): { start: Date; end: Date } {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) throw new Error(`not a YYYY-MM month: ${month}`);
  const year = Number(match[1]);
  const index = Number(match[2]) - 1;
  return {
    start: new Date(Date.UTC(year, index, 1)),
    end: new Date(Date.UTC(year, index + 1, 1)),
  };
}

/**
 * The first month that is not yet closed: months before it can be exported. A month closes
 * one day after it ends.
 */
export function openMonthStart(now: Date): Date {
  const dayAgo = new Date(now.getTime() - 86_400_000);
  return new Date(Date.UTC(dayAgo.getUTCFullYear(), dayAgo.getUTCMonth(), 1));
}

type AuditRow = {
  id: string;
  /** UTC, to the microsecond (to_char), so it doubles as the page cursor. */
  occurred_at: string;
  actor: string;
  action: string;
  target_table: string;
  target_id: string | null;
  before: unknown;
  after: unknown;
};

/** One row as a JSON line, with a fixed key order so the same row gives the same bytes. */
export function auditLine(row: AuditRow): string {
  return (
    JSON.stringify({
      id: row.id,
      occurred_at: row.occurred_at,
      actor: row.actor,
      action: row.action,
      target_table: row.target_table,
      target_id: row.target_id,
      before: row.before ?? null,
      after: row.after ?? null,
    }) + '\n'
  );
}

async function post<T>(env: Env, path: string, body: unknown): Promise<T> {
  const response = await ensureOk(
    await callPipeline(env, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    path
  );
  return (await response.json()) as T;
}

type Part = { part: number; sha256: string; rows: number };
type Finished = {
  export_prefix: string;
  manifest_sha256: string;
  rows: number;
  parts: number;
};

/** Export one tenant's month; true once it is done. */
export async function exportMonth(
  env: Env,
  tenantId: string,
  month: string
): Promise<boolean> {
  const { start, end } = monthBounds(month);
  const [record] = await withTenant(env, tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO audit_exports (tenant_id, month) VALUES ($1, $2)
       ON CONFLICT (tenant_id, month) DO NOTHING`,
      [tenantId, start.toISOString().slice(0, 10)]
    );
    return tx.query<{ id: string; status: string }>(
      'SELECT id, status FROM audit_exports WHERE tenant_id = $1 AND month = $2',
      [tenantId, start.toISOString().slice(0, 10)]
    );
  });
  if (!record || record.status === 'done') return true;

  const retainUntil = addYears(end, await tenantRetentionYears(env, tenantId));
  const common = {
    tenant_id: tenantId,
    month,
    retain_until: retainUntil.toISOString(),
  };
  try {
    const parts: Part[] = [];
    let after: { at: string; id: string } | null = null;
    for (;;) {
      const cursor: { at: string; id: string } | null = after;
      const rows: AuditRow[] = await withTenant(env, tenantId, (tx) =>
        tx.query<AuditRow>(
          `SELECT id,
                  to_char(occurred_at AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
                  actor, action, target_table, target_id, before, after
             FROM audit_log
            WHERE occurred_at >= $1 AND occurred_at < $2
              AND ($3::timestamptz IS NULL OR (occurred_at, id) > ($3::timestamptz, $4::uuid))
            ORDER BY occurred_at, id
            LIMIT $5`,
          [start, end, cursor?.at ?? null, cursor?.id ?? null, PART_ROWS]
        )
      );
      if (rows.length === 0) break;
      const stored = await post<Part>(env, '/audit/export/part', {
        ...common,
        part: parts.length + 1,
        jsonl: rows.map(auditLine).join(''),
      });
      parts.push({
        part: stored.part,
        sha256: stored.sha256,
        rows: stored.rows,
      });
      const last: AuditRow = rows.at(-1)!;
      after = { at: last.occurred_at, id: last.id };
      if (rows.length < PART_ROWS) break;
    }
    let finished: Finished | null = null;
    if (parts.length > 0) {
      finished = await post<Finished>(env, '/audit/export/finish', {
        ...common,
        parts,
      });
    }
    await withTenant(env, tenantId, (tx) =>
      tx.query(
        `UPDATE audit_exports
            SET status = 'done', finished_at = now(), last_error = NULL,
                row_count = $2, part_count = $3, export_prefix = $4,
                manifest_sha256 = $5, retain_until = $6
          WHERE id = $1`,
        [
          record.id,
          finished?.rows ?? 0,
          finished?.parts ?? 0,
          finished?.export_prefix ?? null,
          finished?.manifest_sha256 ?? null,
          finished ? retainUntil : null,
        ]
      )
    );
    return true;
  } catch (error) {
    // Not configured here (no bucket): leave the month for when it is, without an attempt.
    if (errorCodeOf(error) === 'AUDIT_EXPORT_NOT_CONFIGURED') throw error;
    await withTenant(env, tenantId, (tx) =>
      tx.query(
        `UPDATE audit_exports SET attempts = attempts + 1, last_error = $2 WHERE id = $1`,
        [record.id, String(error).slice(0, 500)]
      )
    );
    throw error;
  }
}

/** The hourly sweep: closed months with audit rows and no finished export, oldest first. */
export async function sweepAuditExports(
  env: Env,
  now: Date = new Date()
): Promise<number> {
  if (env.EVIDENCE_ENABLED !== '1') return 0;
  const open = openMonthStart(now);
  const from = new Date(
    Date.UTC(open.getUTCFullYear(), open.getUTCMonth() - LOOKBACK_MONTHS, 1)
  );
  const due = await withLookup(env, { 'app.audit_export_scan': 'on' }, (tx) =>
    tx.query<{ tenant_id: string; month: string }>(
      `WITH months AS (
         SELECT DISTINCT tenant_id,
                date_trunc('month', occurred_at AT TIME ZONE 'UTC')::date AS month
           FROM audit_log
          WHERE occurred_at >= $1 AND occurred_at < $2
       )
       SELECT m.tenant_id, to_char(m.month, 'YYYY-MM') AS month
         FROM months m
        WHERE NOT EXISTS (
          SELECT 1 FROM audit_exports e
           WHERE e.tenant_id = m.tenant_id AND e.month = m.month
             AND (e.status = 'done' OR e.attempts >= $3))
        ORDER BY m.month, m.tenant_id
        LIMIT $4`,
      [from, open, MAX_ATTEMPTS, MONTHS_PER_RUN]
    )
  );
  let done = 0;
  for (const { tenant_id, month } of due) {
    try {
      if (await exportMonth(env, tenant_id, month)) done += 1;
    } catch (error) {
      if (errorCodeOf(error) === 'AUDIT_EXPORT_NOT_CONFIGURED') {
        console.warn('audit export: no bucket configured');
        return done;
      }
      console.error('audit export: failed', tenant_id, month, error);
    }
  }
  return done;
}
