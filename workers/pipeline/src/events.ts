// The `job-events` Queue consumer (Pipeline Spec 5). Today it writes each event to the
// Worker's logs, which is what local runs need. Writing `job_events` rows and sending
// webhooks and notifications join here when those tables and settings exist.
import type { JobEvent } from './env.ts';

export async function handleJobEvents(
  batch: MessageBatch<JobEvent>
): Promise<void> {
  for (const message of batch.messages) {
    console.log(JSON.stringify({ event: message.body.type, ...message.body }));
    message.ack();
  }
}
