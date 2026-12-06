// The `job-events` Queue consumer (Pipeline Spec 5). It mirrors each stage event into
// `job_events` (services/db 0004), which the job timeline reads, and writes it to the logs.
// Webhooks and notifications join here when their settings exist.
import { type Tx, withTenant } from './db.ts';
import type { Env, JobEvent } from './env.ts';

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
  batch: MessageBatch<JobEvent>,
  env: Env
): Promise<void> {
  const byTenant = new Map<string, Message<JobEvent>[]>();
  for (const message of batch.messages) {
    console.log(JSON.stringify({ event: message.body.type, ...message.body }));
    const list = byTenant.get(message.body.tenant_id) ?? [];
    list.push(message);
    byTenant.set(message.body.tenant_id, list);
  }
  for (const [tenantId, messages] of byTenant) {
    // Events sent before job_events existed carry no id; they only go to the logs.
    const rows = messages.map((m) => m.body).filter((e) => e.id);
    try {
      await withTenant(env, tenantId, (tx) => insertJobEvents(tx, rows));
      for (const message of messages) message.ack();
    } catch (error) {
      console.error('job_events insert failed', error);
      for (const message of messages) message.retry();
    }
  }
}
