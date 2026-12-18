// The `job-events` Queue consumer (Pipeline Spec 5). It mirrors each stage event into
// `job_events` (services/db 0004), which the job timeline reads, and writes it to the logs.
// Events some webhook endpoint subscribes to become deliveries (webhooks.ts) in the same
// transaction, and their attempts come back through this Queue. A finished job's pages count
// against the plan's allowance in that transaction too (billing.ts); overage goes to Stripe
// as a `billing.report` message.
import { recordUsage, reportUsage } from './billing.ts';
import { type Tx, withTenant } from './db.ts';
import { metersFrom, recordMeters } from './usage.ts';
import {
  type BillingReport,
  type Env,
  type JobEvent,
  type QueueBody,
  type PublicationVerify,
  type WebhookAttempt,
  isBillingReport,
  isPublicationVerify,
  isWebhookAttempt,
} from './env.ts';
import { verifyPublication } from './connectors.ts';
import { startWaiting } from './jobqueue.ts';

const FINISHED = new Set(['job.completed', 'job.partial', 'job.failed']);
import { attemptDelivery, fanOut, sendAttempts } from './webhooks.ts';

/** An event with a fresh id and timestamp, ready for `JOB_EVENTS.send`. */
export function jobEvent(
  fields: Omit<JobEvent, 'id' | 'at'> & { at?: string }
): JobEvent {
  return {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    ...fields,
  };
}

const COLUMNS = 12;

/** Store events; returns the ones stored for the first time (a redelivery returns none). */
export async function insertJobEvents(
  tx: Tx,
  events: readonly JobEvent[]
): Promise<JobEvent[]> {
  if (events.length === 0) return [];
  const values: unknown[] = [];
  const rows = events.map((e) => {
    const first = values.length;
    values.push(
      e.id,
      e.tenant_id,
      e.job_id,
      e.type,
      e.step ?? null,
      e.page ?? null,
      e.attempt ?? null,
      e.engine ?? null,
      e.duration_ms ?? null,
      e.error_code ?? null,
      JSON.stringify(e.detail ?? {}),
      e.at
    );
    const slots = Array.from(
      { length: COLUMNS },
      (_, i) => `$${first + i + 1}`
    );
    return `(${slots.join(', ')})`;
  });
  // A Queue delivers at least once: the producer's id makes a redelivery a no-op.
  const stored = await tx.query<{ id: string }>(
    `INSERT INTO job_events (id, tenant_id, job_id, type, step, page_number, attempt, engine,
                             duration_ms, error_code, detail, at)
     VALUES ${rows.join(', ')}
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    values
  );
  const fresh = new Set(stored.map((r) => r.id));
  return events.filter((e) => fresh.has(e.id));
}

export async function handleJobEvents(
  batch: MessageBatch<QueueBody>,
  env: Env
): Promise<void> {
  const byTenant = new Map<string, Message<JobEvent>[]>();
  const attempts: Message<WebhookAttempt>[] = [];
  const checks: Message<PublicationVerify>[] = [];
  const reports: Message<BillingReport>[] = [];
  for (const message of batch.messages) {
    const body = message.body;
    if (isBillingReport(body)) {
      reports.push(message as Message<BillingReport>);
      continue;
    }
    if (isPublicationVerify(body)) {
      checks.push(message as Message<PublicationVerify>);
      continue;
    }
    if (isWebhookAttempt(body)) {
      attempts.push(message as Message<WebhookAttempt>);
      continue;
    }
    console.log(JSON.stringify({ event: body.type, ...body }));
    const list = byTenant.get(body.tenant_id) ?? [];
    list.push(message as Message<JobEvent>);
    byTenant.set(body.tenant_id, list);
  }
  for (const [tenantId, messages] of byTenant) {
    // Events sent before job_events existed carry no id; they only go to the logs.
    const rows = messages.map((m) => m.body).filter((e) => e.id);
    try {
      const { sends, overage } = await withTenant(env, tenantId, async (tx) => {
        // Usage is metered once per event: only events stored for the first time count.
        await recordMeters(tx, metersFrom(await insertJobEvents(tx, rows)));
        return {
          sends: await fanOut(env, tx, tenantId, rows),
          overage: await countUsage(tx, tenantId, rows),
        };
      });
      await sendAttempts(env, sends);
      if (overage.length) {
        await env.JOB_EVENTS.sendBatch(
          overage.map((jobId) => ({
            body: {
              kind: 'billing.report' as const,
              tenant_id: tenantId,
              job_id: jobId,
            },
          }))
        );
      }
      for (const message of messages) message.ack();
      // A finished job frees a slot: start what waits (jobqueue.ts). A failure here is
      // left to the hourly sweep rather than redelivering the events.
      if (rows.some((e) => FINISHED.has(e.type))) {
        await startWaiting(env, tenantId).catch((error) =>
          console.error('waiting jobs: start failed', tenantId, error)
        );
      }
    } catch (error) {
      console.error('job_events insert failed', error);
      for (const message of messages) message.retry();
    }
  }
  // Each attempt schedules its own retry, so a message is done once it has been tried.
  await Promise.all(
    attempts.map(async (message) => {
      try {
        await attemptDelivery(
          env,
          message.body.tenant_id,
          message.body.delivery_id,
          { queued: true }
        );
        message.ack();
      } catch (error) {
        console.error('webhook attempt failed', error);
        message.retry({ delaySeconds: 60 });
      }
    })
  );
  await Promise.all(
    reports.map(async (message) => {
      try {
        await reportUsage(env, message.body.tenant_id, message.body.job_id);
        message.ack();
      } catch (error) {
        console.error('usage report failed', error);
        message.retry({ delaySeconds: 300 });
      }
    })
  );
  // Each check schedules its own next try too.
  await Promise.all(
    checks.map(async (message) => {
      try {
        await verifyPublication(
          env,
          message.body.tenant_id,
          message.body.publication_id
        );
        message.ack();
      } catch (error) {
        console.error('publication check failed', error);
        message.retry({ delaySeconds: 60 });
      }
    })
  );
}

/** The finished jobs among `events` whose pages left overage still to report. */
export async function countUsage(
  tx: Tx,
  tenantId: string,
  events: readonly JobEvent[]
): Promise<string[]> {
  const overage: string[] = [];
  for (const event of events) {
    if (event.type !== 'job.completed' && event.type !== 'job.partial')
      continue;
    const pages = Number(event.detail?.billable_pages ?? 0);
    if (await recordUsage(tx, tenantId, event.job_id, pages)) {
      overage.push(event.job_id);
    }
  }
  return overage;
}
