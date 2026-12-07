-- 0004_job_events: the job timeline (Pipeline Spec 5, PRD "stage events").
--
-- The remediate Workflow sends stage events to the job-events Queue; its
-- consumer mirrors each one here. The dashboard's job timeline and the
-- evidence pack's timeline.jsonl read these rows. A Queue delivers at least
-- once, so the producer's event id is the primary key and a redelivery is a
-- no-op.
--
-- engine is on the row so one page can carry runs from several engines and a
-- view can compare them side by side.

CREATE TABLE job_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  job_id uuid NOT NULL,
  -- job.started, step.started, step.finished, step.failed, page.attempt,
  -- page.tagged, page.retry, page.failed, job.completed, job.partial, job.failed
  type text NOT NULL CHECK (type ~ '^[a-z_]+\.[a-z_]+$'),
  step text,
  page_number integer CHECK (page_number >= 1),
  attempt integer CHECK (attempt >= 1),
  engine text,
  duration_ms integer CHECK (duration_ms >= 0),
  error_code text,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX job_events_tenant_job_at_idx ON job_events (tenant_id, job_id, at);

ALTER TABLE job_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON job_events
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON job_events TO app_rw;
