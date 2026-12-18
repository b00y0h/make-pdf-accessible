-- Usage meters (Enterprise Spec 4, step 14 "per-stage cost meters"): what each job used, by
-- pipeline stage, so the usage page, GET /v1/usage and the operator's cost view agree.
--
-- One row per job, stage, meter and model, kept as a running total. The pipeline Worker's
-- event consumer adds to it once per job event (it meters only events it inserts for the
-- first time, so a redelivered message is not counted twice). Meters:
--   pages            pages tagged (stage tag), OCR'd (ocr) or delivered (job: billable)
--   figures          figures given alt text (describe)
--   qa_elements      headings, tables and paragraph runs checked (qa)
--   busy_ms          wall time of the stage's steps, the basis for Container cost
--   input_tokens, output_tokens  model tokens (describe, qa), by model
--
-- A plain table, not monthly partitions as Spec 4 first sketched (like audit_log): volumes
-- are a few rows per stage per job.

CREATE TABLE usage_meters (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  job_id uuid NOT NULL,
  stage text NOT NULL CHECK (stage ~ '^[a-z_]+$'),
  meter text NOT NULL
    CHECK (meter IN ('pages', 'figures', 'qa_elements', 'busy_ms',
                     'input_tokens', 'output_tokens')),
  -- '' when the meter is not about a model.
  model text NOT NULL DEFAULT '',
  quantity bigint NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, stage, meter, model),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX usage_meters_tenant_time_idx ON usage_meters (tenant_id, created_at);

ALTER TABLE usage_meters ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_meters FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON usage_meters
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON usage_meters TO app_rw;

-- Platform operators see usage and job outcomes across tenants on the admin overview, read
-- only and only through the auth Worker (as for users in 0026_platform_admin).
CREATE POLICY platform_admin_read ON usage_meters FOR SELECT TO auth_rw
  USING (app_setting('app.platform_admin') = 'on');
CREATE POLICY platform_admin_read ON jobs FOR SELECT TO auth_rw
  USING (app_setting('app.platform_admin') = 'on');
CREATE POLICY platform_admin_read ON documents FOR SELECT TO auth_rw
  USING (app_setting('app.platform_admin') = 'on');
GRANT SELECT ON usage_meters, jobs, documents TO auth_rw;
