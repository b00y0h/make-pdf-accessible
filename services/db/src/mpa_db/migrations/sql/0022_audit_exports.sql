-- Monthly audit log exports (Enterprise Spec 4, ADR-0013). Once a calendar month has ended,
-- the pipeline Worker's hourly cron writes each tenant's audit_log rows for it to the
-- Object-Locked audit export bucket: gzipped JSON lines in parts, then a manifest signed with
-- the evidence key (workers/pipeline/src/auditexport.ts, mpa_pipeline.evidence.audit_export).
-- One row per tenant and month records the export. Every step is safe to repeat, so a deploy
-- or an error mid-export only delays it to the next run.
--
-- No foreign key on tenant_id, as in audit_log: a deleted tenant's history is still exported.

CREATE TABLE audit_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  row_count integer NOT NULL DEFAULT 0,
  part_count integer NOT NULL DEFAULT 0,
  export_prefix text,
  manifest_sha256 text,
  retain_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, month)
);

ALTER TABLE audit_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_exports FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON audit_exports
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- The cron finds months still to export across tenants (then works in each tenant): it reads
-- which tenants have audit rows in a month, and which exports are already done.
CREATE POLICY export_scan ON audit_exports FOR SELECT
  USING (app_setting('app.audit_export_scan') = 'on');

CREATE POLICY export_scan ON audit_log FOR SELECT
  USING (app_setting('app.audit_export_scan') = 'on');

GRANT SELECT, INSERT, UPDATE ON audit_exports TO app_rw;
