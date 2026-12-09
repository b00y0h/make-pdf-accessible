-- Jobs past the plan's concurrent-job limit wait their turn (plan_limits.concurrent_jobs,
-- 0016). Bob, 2026-12-09: extra jobs wait rather than being refused, the customer is told
-- when one is waiting, and can pay to have it run now.
--
--   status 'waiting'  accepted and stored, its Workflow not started yet
--   start_params      the Workflow params to start it with (the pipeline Worker's
--                     RemediateParams), kept until it starts
--   run_now_paid_at   when a "run now" payment for it arrived (Stripe Checkout); such a
--                     job starts at once, whatever the limit
--
-- The hourly cron starts waiting jobs that a missed event left behind. It runs before any
-- tenant is known, so a lookup policy shows it which tenants have waiting jobs, and only
-- while app.waiting_jobs is on.

ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
  CHECK (status IN ('waiting', 'queued', 'splitting', 'processing_pages', 'merging',
                    'validating', 'qa', 'evidence', 'completed', 'partial', 'failed',
                    'cancelled'));

ALTER TABLE jobs
  ADD COLUMN start_params jsonb,
  ADD COLUMN run_now_paid_at timestamptz,
  ADD COLUMN run_now_payment text;

CREATE INDEX jobs_waiting_idx ON jobs (tenant_id, created_at) WHERE status = 'waiting';

CREATE POLICY waiting_lookup ON jobs FOR SELECT
  USING (app_setting('app.waiting_jobs') = 'on' AND status = 'waiting');

-- Webhook endpoints may subscribe to job.waiting (a job is held back, with a "run now" link).
ALTER TABLE webhook_endpoints DROP CONSTRAINT webhook_endpoints_events_check;
ALTER TABLE webhook_endpoints ADD CONSTRAINT webhook_endpoints_events_check
  CHECK (events <@ ARRAY['job.waiting', 'job.completed', 'job.failed', 'job.partial',
                         'publication.verified', 'inventory.drift']::text[]
         AND cardinality(events) > 0);
