// Evidence retention extensions (ADR-0004, Enterprise Spec 4). An owner raises the tenant's
// evidence_retention_years through the auth Worker, which records a `retention_extensions`
// row in the same transaction (migration 0020). New packs read the tenant's period when they
// are written (remediate.ts). This sweep, run hourly from the cron, brings packs already in
// the Object Lock bucket up to the new period: the pipeline Container raises each object's
// retain-until date (S3 lets a lock grow, never shrink), then the pack's row follows. Every
// step is safe to repeat, so a deploy or an error mid-run only delays it to the next hour.
import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { callPipeline, ensureOk, errorCodeOf } from './pipeline.ts';

/** Packs extended per request per run; the rest wait for the next hour. */
const BATCH = 200;
const MAX_ATTEMPTS = 24;

/** `from` plus `years` calendar years, as S3 and Postgres count them. */
export function addYears(from: Date, years: number): Date {
  const until = new Date(from.getTime());
  until.setUTCFullYear(until.getUTCFullYear() + years);
  // 29 February plus a year that is not a leap year rolls to 1 March, as Postgres does not;
  // step back so both agree on 28 February.
  if (until.getUTCDate() !== from.getUTCDate()) until.setUTCDate(0);
  return until;
}

/** Days from `now` to `years` calendar years later, for the evidence step's request. */
export function retentionDays(now: Date, years: number): number {
  return Math.ceil(
    (addYears(now, years).getTime() - now.getTime()) / 86_400_000
  );
}

/** The tenant's evidence retention in years (1 to 7; 3 when unset). */
export async function tenantRetentionYears(
  env: Env,
  tenantId: string
): Promise<number> {
  const [row] = await withTenant(env, tenantId, (tx) =>
    tx.query<{ years: number }>(
      'SELECT evidence_retention_years AS years FROM tenants WHERE id = $1',
      [tenantId]
    )
  );
  return row?.years ?? 3;
}

type Pack = { id: string; evidence_prefix: string; target: Date | string };

/** Extend one tenant's stored packs; true once none is left short of the period. */
export async function runExtension(
  env: Env,
  tenantId: string,
  requestId: string
): Promise<boolean> {
  const [request] = await withTenant(env, tenantId, (tx) =>
    tx.query<{ years: number; status: string }>(
      'SELECT years, status FROM retention_extensions WHERE id = $1',
      [requestId]
    )
  );
  if (!request || request.status !== 'pending') return false;
  // Each pack's own period runs from when it was written.
  const packs = await withTenant(env, tenantId, (tx) =>
    tx.query<Pack>(
      `SELECT id, evidence_prefix,
              created_at + make_interval(years => $1) AS target
         FROM evidence_packs
        WHERE retain_until < created_at + make_interval(years => $1)
        ORDER BY created_at LIMIT $2`,
      [request.years, BATCH]
    )
  );
  let extended = 0;
  let missing = 0;
  try {
    for (const pack of packs) {
      const target = new Date(pack.target);
      try {
        await ensureOk(
          await callPipeline(env, '/evidence/extend', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              evidence_prefix: pack.evidence_prefix,
              retain_until: target.toISOString(),
            }),
          }),
          'evidence extend'
        );
      } catch (error) {
        // A row whose pack is not in the bucket (an emulator reset, a store that was never
        // written) must not hold back the tenant's other packs: report it and go on.
        if (errorCodeOf(error) !== 'NOT_FOUND') throw error;
        console.warn('retention: no stored pack', pack.evidence_prefix);
        missing += 1;
        continue;
      }
      await withTenant(env, tenantId, (tx) =>
        tx.query(
          'UPDATE evidence_packs SET retain_until = GREATEST(retain_until, $2) WHERE id = $1',
          [pack.id, target]
        )
      );
      extended += 1;
    }
  } catch (error) {
    await withTenant(env, tenantId, (tx) =>
      tx.query(
        `UPDATE retention_extensions
            SET attempts = attempts + 1, last_error = $2,
                packs_extended = packs_extended + $3
          WHERE id = $1`,
        [requestId, String(error).slice(0, 500), extended]
      )
    );
    throw error;
  }
  // Packs with nothing stored stay short of the period, so they would fill every batch:
  // the request is done once a batch holds nothing else.
  const done = packs.length < BATCH || missing === packs.length;
  await withTenant(env, tenantId, (tx) =>
    tx.query(
      `UPDATE retention_extensions
          SET packs_extended = packs_extended + $2,
              status = CASE WHEN $3 THEN 'done' ELSE status END,
              finished_at = CASE WHEN $3 THEN now() ELSE finished_at END
        WHERE id = $1`,
      [requestId, extended, done]
    )
  );
  return done;
}

/** The hourly sweep: every open request, oldest first. */
export async function sweepRetention(env: Env): Promise<number> {
  const open = await withLookup(env, { 'app.pending_retention': 'on' }, (tx) =>
    tx.query<{ id: string; tenant_id: string }>(
      `SELECT id, tenant_id FROM retention_extensions
        WHERE status = 'pending' AND attempts < $1
        ORDER BY requested_at LIMIT 50`,
      [MAX_ATTEMPTS]
    )
  );
  let finished = 0;
  for (const { id, tenant_id } of open) {
    try {
      if (await runExtension(env, tenant_id, id)) finished += 1;
    } catch (error) {
      console.error('retention sweep: failed', id, error);
    }
  }
  return finished;
}
