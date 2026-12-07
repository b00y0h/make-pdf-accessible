// The `job-events` Queue consumer (Pipeline Spec 5). It mirrors each stage event into
// `job_events` (services/db 0004), which the job timeline reads, and writes it to the logs.
// Events some webhook endpoint subscribes to become deliveries (webhooks.ts) in the same
// transaction, and their attempts come back through this Queue.
import { type Tx, withTenant } from './db.ts';
import {
  type Env,
  type JobEvent,
  type QueueBody,
  type PublicationVerify,
  type WebhookAttempt,
  isPublicationVerify,
  isWebhookAttempt,
} from './env.ts';
import { verifyPublication } from './connectors.ts';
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

export async function insertJobEvents(
  tx: Tx,
  events: readonly JobEvent[]
): Promise<void> {
  if (events.length === 0) return;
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
  await tx.query(
    `INSERT INTO job_events (id, tenant_id, job_id, type, step, page_number, attempt, engine,
                             duration_ms, error_code, detail, at)
     VALUES ${rows.join(', ')}
     ON CONFLICT (id) DO NOTHING`,
    values
  );
}

export async function handleJobEvents(
  batch: MessageBatch<QueueBody>,
  env: Env
): Promise<void> {
  const byTenant = new Map<string, Message<JobEvent>[]>();
  const attempts: Message<WebhookAttempt>[] = [];
  const checks: Message<PublicationVerify>[] = [];
  for (const message of batch.messages) {
    const body = message.body;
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
      const sends = await withTenant(env, tenantId, async (tx) => {
        await insertJobEvents(tx, rows);
        return fanOut(env, tx, tenantId, rows);
      });
      await sendAttempts(env, sends);
      for (const message of messages) message.ack();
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
