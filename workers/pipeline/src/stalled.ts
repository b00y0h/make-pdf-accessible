// Jobs whose Workflow stopped without saying so. An instance that dies outright, for
// example on Cloudflare's per-instance subrequest limit, never runs its `fail` step, so the
// job would stay in a running status and its customer would wait on it for ever. The hourly
// cron asks each running job's instance how it is and fails the job when the instance
// errored, was terminated or is gone. A job whose instance still runs is left alone, however
// long it takes.

import { withLookup, withTenant } from './db.ts';
import type { Env } from './env.ts';
import { jobEvent } from './events.ts';
import { updateDocumentAfterJob } from './store.ts';

/** Instance statuses that mean the Workflow will never finish the job. */
export const DEAD_INSTANCE = new Set(['errored', 'terminated', 'unknown']);

/** Jobs looked at per cron run; the rest wait for the next run. */
export const STALLED_BATCH = 200;

export const STALLED_CODE = 'WORKFLOW_STOPPED';

type Running = {
  id: string;
  tenant_id: string;
  document_id: string;
  workflow_instance_id: string | null;
};

/** The instance's status, `unknown` when it cannot be found. */
export async function instanceStatus(
  env: Pick<Env, 'REMEDIATE'>,
  instanceId: string
): Promise<{ status: string; error?: string }> {
  try {
    const { status, error } = await (
      await env.REMEDIATE.get(instanceId)
    ).status();
    return {
      status,
      error: error ? `${error.name}: ${error.message}` : undefined,
    };
  } catch {
    return { status: 'unknown' };
  }
}

export function stalledMessage(status: string, error?: string): string {
  const why =
    status === 'unknown'
      ? 'its Workflow instance no longer exists'
      : `its Workflow instance ${status}`;
  return `The job stopped because ${why}${error ? ` (${error})` : ''}.`.slice(
    0,
    1000
  );
}

/** Fail running jobs whose Workflow instance is dead. Returns the ids failed. */
export async function sweepStalledJobs(env: Env): Promise<string[]> {
  const running = await withLookup(env, { 'app.stalled_jobs': 'on' }, (tx) =>
    tx.query<Running>(
      `SELECT id, tenant_id, document_id, workflow_instance_id FROM jobs
        ORDER BY updated_at LIMIT ${STALLED_BATCH}`
    )
  );
  const failed: string[] = [];
  for (const job of running) {
    try {
      const { status, error } = await instanceStatus(
        env,
        job.workflow_instance_id ?? job.id
      );
      if (!DEAD_INSTANCE.has(status)) continue;
      const message = stalledMessage(status, error);
      const changed = await withTenant(env, job.tenant_id, async (tx) => {
        const rows = await tx.query<{ id: string }>(
          `UPDATE jobs SET status = 'failed', error_code = $2, error_message = $3,
                  completed_at = now(), updated_at = now()
            WHERE id = $1 AND status IN ('queued', 'splitting', 'processing_pages',
                  'merging', 'validating', 'qa', 'evidence')
            RETURNING id`,
          [job.id, STALLED_CODE, message]
        );
        if (rows.length === 0) return false;
        await updateDocumentAfterJob(tx, job.document_id, { job: 'failed' });
        return true;
      });
      if (!changed) continue;
      console.error('stalled job failed', job.id, status, error ?? '');
      await env.JOB_EVENTS.send(
        jobEvent({
          type: 'job.failed',
          job_id: job.id,
          tenant_id: job.tenant_id,
          detail: { error_code: STALLED_CODE },
        })
      );
      failed.push(job.id);
    } catch (error) {
      console.error('stalled jobs: check failed', job.id, error);
    }
  }
  return failed;
}
