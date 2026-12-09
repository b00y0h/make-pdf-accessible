-- Emails to a tenant's people about its account (workers/pipeline notify.ts): when each kind
-- of notice last went out, so a burst of events sends one email, not one per event. The
-- first kind is `jobs_waiting` (jobs held back by the plan's concurrent-job limit, 0017).

CREATE TABLE tenant_notices (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind ~ '^[a-z_]+$'),
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind)
);

ALTER TABLE tenant_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_notices FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenant_notices
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

GRANT SELECT, INSERT, UPDATE ON tenant_notices TO app_rw;
