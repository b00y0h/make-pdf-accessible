// Jobs past the plan's concurrent-job limit wait their turn (plan_limits.concurrent_jobs;
// services/db 0017). Bob, 2026-12-09: extra jobs wait rather than being refused; the customer
// is told one is waiting (the upload's answer and a `job.waiting` webhook, both with a "run
// now" link) and can pay to have it run at once.
//
//   at upload     with the tenant locked, a job that would go past the limit is stored as
//                 `waiting` with the Workflow params it needs, instead of being started
//   a job ends    the job-events consumer starts the tenant's next waiting jobs, oldest first
//   hourly cron   does the same for every tenant with waiting jobs, in case an event was missed
//   run now       POST /v1/jobs/:id/run-now answers a Stripe Checkout link (price run_now_job);
//                 once paid (billing.ts webhook) the job starts whatever the limit
//
// Running jobs are those started in the last day and not finished. One that crashed without
// finishing stops holding a slot after a day, so a lost job never blocks a tenant for good.
import { HttpError } from './api.ts';
import { type Tx, withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { jobEvent } from './events.ts';
import { planLimits } from './limits.ts';
import type { RemediateParams } from './remediate.ts';
import { getJob, updateJob } from './store.ts';

export const ACTIVE_STATUSES = [
  'queued',
  'splitting',
  'processing_pages',
  'merging',
  'validating',
  'qa',
  'evidence',
] as const;

/** A job running longer than this no longer holds a slot. */
export const RUNNING_WINDOW = '24 hours';

/** Serializes the slot checks of one tenant's uploads, job ends and payments. */
export async function lockSlots(tx: Tx, tenantId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('jobs:' || $1))", [
    tenantId,
  ]);
}

/** Jobs of the current tenant holding a slot, leaving out `exceptJob`. */
export async function runningJobs(
  tx: Tx,
  exceptJob: string | null = null
): Promise<number> {
  const rows = await tx.query<{ n: string | number }>(
    `SELECT count(*) AS n FROM jobs
      WHERE tenant_id = app_current_tenant_id() AND NOT cache_hit
        AND status = ANY($1::text[])
        AND created_at > now() - $2::interval
        AND ($3::uuid IS NULL OR id <> $3)`,
    [ACTIVE_STATUSES, RUNNING_WINDOW, exceptJob]
  );
  return Number(rows[0]?.n ?? 0);
}

/** Free slots under `limit` with `running` jobs. */
export const freeSlots = (limit: number, running: number): number =>
  Math.max(0, limit - running);

/** 1 for the next job to start; paid jobs go first, then the oldest. */
export async function waitingPosition(tx: Tx, jobId: string): Promise<number> {
  const rows = await tx.query<{ position: string | number }>(
    `WITH queue AS (
       SELECT id, row_number() OVER (
                ORDER BY run_now_paid_at IS NULL, created_at, id) AS position
         FROM jobs
        WHERE tenant_id = app_current_tenant_id() AND status = 'waiting')
     SELECT position FROM queue WHERE id = $1`,
    [jobId]
  );
  return Number(rows[0]?.position ?? 0);
}

/** Where a customer pays to run a waiting job now (POST, from the API or the dashboard). */
export const runNowPath = (jobId: string): string =>
  `/v1/jobs/${jobId}/run-now`;

/** What the upload's answer and the job.waiting event say about a waiting job. */
export function waitingDetail(
  position: number,
  limit: number,
  base: string,
  jobId: string
) {
  return {
    position,
    concurrent_jobs: limit,
    message:
      `Your plan runs ${limit} job${limit === 1 ? '' : 's'} at a time. This one is ` +
      `number ${position} in line and starts when a running job finishes, or now if ` +
      `you pay to run it at once.`,
    run_now_url: `${base}${runNowPath(jobId)}`,
  };
}

interface Startable {
  id: string;
  params: RemediateParams;
}

/**
 * Inside the upload's transaction: hold the new job back if the tenant has no free slot.
 * Returns the plan's limit when it was held back, else null.
 */
export async function holdIfBusy(
  tx: Tx,
  tenantId: string,
  plan: string | null | undefined,
  jobId: string
): Promise<number | null> {
  await lockSlots(tx, tenantId);
  const limit = (await planLimits(tx, plan)).concurrentJobs;
  if (freeSlots(limit, await runningJobs(tx, jobId)) > 0) return null;
  await tx.query(`UPDATE jobs SET status = 'waiting' WHERE id = $1`, [jobId]);
  return limit;
}

/** Keep the Workflow params of a job that is waiting, so it can be started later. */
export async function keepParams(
  tx: Tx,
  params: RemediateParams
): Promise<void> {
  await tx.query(`UPDATE jobs SET start_params = $2 WHERE id = $1`, [
    params.jobId,
    JSON.stringify(params),
  ]);
}

/**
 * Start a job's Workflow. A Workflow already made under the job's id (a retry after a lost
 * answer) counts as started.
 */
export async function startWorkflow(
  env: Env,
  params: RemediateParams
): Promise<void> {
  const { jobId, tenantId } = params;
  let instanceId = jobId;
  try {
    instanceId = (await env.REMEDIATE.create({ id: jobId, params })).id;
  } catch (error) {
    const existing = await env.REMEDIATE.get(jobId).catch(() => null);
    if (!existing) {
      await withTenant(env, tenantId, (tx) =>
        updateJob(tx, jobId, {
          status: 'failed',
          error_code: 'WORKFLOW_START_FAILED',
          error_message: String(error).slice(0, 1000),
          completed: true,
        })
      );
      throw error;
    }
  }
  await withTenant(env, tenantId, (tx) =>
    updateJob(tx, jobId, { workflow_instance_id: instanceId })
  );
  await env.JOB_EVENTS.send(
    jobEvent({ type: 'job.created', job_id: jobId, tenant_id: tenantId })
  );
}

/**
 * Start the tenant's waiting jobs that fit under its limit, paid ones first, then the oldest;
 * with `paidJob`, that job too whatever the limit. Returns the ids started.
 */
export async function startWaiting(
  env: Env,
  tenantId: string,
  paidJob: string | null = null
): Promise<string[]> {
  const picked = await withTenant(env, tenantId, async (tx) => {
    await lockSlots(tx, tenantId);
    const plans = await tx.query<{ plan: string }>(
      'SELECT plan FROM tenants WHERE id = $1',
      [tenantId]
    );
    const limit = (await planLimits(tx, plans[0]?.plan)).concurrentJobs;
    const free = freeSlots(limit, await runningJobs(tx));
    const rows = await tx.query<{ id: string; start_params: RemediateParams }>(
      `SELECT id, start_params FROM jobs
        WHERE tenant_id = app_current_tenant_id() AND status = 'waiting'
          AND start_params IS NOT NULL
        ORDER BY id = $2 DESC, run_now_paid_at IS NULL, created_at, id
        LIMIT $1 + 1`,
      [free, paidJob]
    );
    const chosen = rows.filter(
      (row, i) => i < free || (paidJob !== null && row.id === paidJob)
    );
    for (const row of chosen) {
      await tx.query(
        `UPDATE jobs SET status = 'queued', updated_at = now() WHERE id = $1`,
        [row.id]
      );
    }
    return chosen.map((row): Startable => ({
      id: row.id,
      params: row.start_params,
    }));
  });
  for (const job of picked) await startWorkflow(env, job.params);
  return picked.map((job) => job.id);
}

/** The hourly sweep: start what fits for every tenant with waiting jobs. */
export async function sweepWaiting(env: Env): Promise<number> {
  const tenants = await withLookup(env, { 'app.waiting_jobs': 'on' }, (tx) =>
    tx.query<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM jobs WHERE status = 'waiting'`
    )
  );
  let started = 0;
  for (const { tenant_id } of tenants) {
    try {
      started += (await startWaiting(env, tenant_id)).length;
    } catch (error) {
      console.error('waiting jobs: start failed', tenant_id, error);
    }
  }
  return started;
}

/** Record a "run now" payment for a job and start it. False when it no longer waits. */
export async function runPaidJob(
  env: Env,
  tenantId: string,
  jobId: string,
  payment: string
): Promise<boolean> {
  const waiting = await withTenant(env, tenantId, async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `UPDATE jobs SET run_now_paid_at = COALESCE(run_now_paid_at, now()),
              run_now_payment = COALESCE(run_now_payment, $2)
        WHERE id = $1 AND status = 'waiting' RETURNING id`,
      [jobId, payment]
    );
    return rows.length > 0;
  });
  if (!waiting) return false;
  await startWaiting(env, tenantId, jobId);
  return true;
}

/** The job, if it is the tenant's and still waiting; else a 404 or 409. */
export async function waitingJob(env: Env, tenantId: string, jobId: string) {
  const job = await withTenant(env, tenantId, (tx) => getJob(tx, jobId));
  if (!job) throw new HttpError(404, 'NOT_FOUND', 'no such job');
  if (job.status !== 'waiting') {
    throw new HttpError(409, 'NOT_WAITING', `the job is ${job.status}`);
  }
  return job;
}
