-- Extending a tenant's evidence retention (ADR-0004, Enterprise Spec 4). An owner raises
-- tenants.evidence_retention_years (1 to 7, increase-only: 0001_core's trigger); the auth
-- Worker records the change here in the same transaction. Packs written afterwards get the
-- new period at write time; packs already in the Object Lock bucket are extended by the
-- pipeline Worker's hourly sweep (workers/pipeline/src/retention.ts), which raises each
-- object's retain-until date (S3 allows extending a lock, never shortening it) and then
-- evidence_packs.retain_until. Every step is safe to repeat, so an interrupted run resumes.

CREATE TABLE retention_extensions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  years integer NOT NULL CHECK (years BETWEEN 1 AND 7),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  packs_extended integer NOT NULL DEFAULT 0,
  requested_by uuid REFERENCES users (id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

-- One open request per tenant: a second raise before the sweep ran updates it.
CREATE UNIQUE INDEX retention_extensions_open_idx ON retention_extensions (tenant_id)
  WHERE status = 'pending';

ALTER TABLE retention_extensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE retention_extensions FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON retention_extensions
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- The hourly sweep finds open requests across tenants (then works in each tenant).
CREATE POLICY pending_lookup ON retention_extensions FOR SELECT
  USING (app_setting('app.pending_retention') = 'on' AND status = 'pending');

GRANT SELECT, INSERT, UPDATE ON retention_extensions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON retention_extensions TO auth_rw;
