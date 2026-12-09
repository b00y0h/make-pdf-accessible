-- The tenant audit log (Enterprise Spec 4, ADR-0008). Rows are written by an AFTER trigger on
-- each audited table, so every change is recorded whichever Worker or service made it, in the
-- same transaction (a rolled-back change leaves no row). Who: `app.actor` ('user:<uuid>',
-- 'api_key:<uuid>'), set by the pipeline Worker for the request's principal; else the signed-in
-- user from `app.user_id` (the auth Worker); else 'system' (sweeps, webhooks, workflows).
--
-- Append-only: no serving role can insert, update or delete rows directly. The trigger
-- function runs as its owner (SECURITY DEFINER), the only role with an insert policy.
-- Secrets and churn (hashes, tokens, last-seen times, counters) are left out of before/after,
-- and an update that changes only those columns is not recorded.
--
-- A plain table, not monthly partitions as Spec 4 first sketched: tenant volumes are small,
-- partitions would each need their own row-level security, and the monthly export
-- (audit_exports bucket) is what keeps history long-term.

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key: rows a tenant's own deletion cascades through are still recorded.
  tenant_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  target_table text NOT NULL,
  target_id text,
  before jsonb,
  after jsonb
);

CREATE INDEX audit_log_tenant_time_idx ON audit_log (tenant_id, occurred_at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON audit_log FOR SELECT
  USING (tenant_id = app_current_tenant_id());

GRANT SELECT ON audit_log TO app_rw;
GRANT SELECT ON audit_log TO auth_rw;

-- The writer policy names the role that owns the trigger function (the migrator), whatever
-- it is called in this database.
DO $$
BEGIN
  EXECUTE format(
    'CREATE POLICY trigger_writer ON audit_log FOR INSERT TO %I WITH CHECK (true)',
    current_user
  );
END
$$;

-- TG_ARGV: columns left out of before/after (secrets and churn).
CREATE FUNCTION audit_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  skip text[] := coalesce(TG_ARGV, '{}');
  old_row jsonb;
  new_row jsonb;
  any_row jsonb;
  who text := app_setting('app.actor');
  tenant uuid;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN old_row := to_jsonb(OLD) - skip; END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN new_row := to_jsonb(NEW) - skip; END IF;
  IF TG_OP = 'UPDATE' AND old_row = new_row THEN
    RETURN NULL;
  END IF;
  any_row := coalesce(new_row, old_row);
  tenant := CASE WHEN TG_TABLE_NAME = 'tenants' THEN (any_row ->> 'id')::uuid
                 ELSE (any_row ->> 'tenant_id')::uuid END;
  IF who IS NULL AND app_current_user_id() IS NOT NULL THEN
    who := 'user:' || app_current_user_id();
  END IF;
  INSERT INTO audit_log (tenant_id, actor, action, target_table, target_id, before, after)
  VALUES (
    tenant,
    coalesce(who, 'system'),
    TG_TABLE_NAME || '.' || lower(TG_OP),
    TG_TABLE_NAME,
    coalesce(any_row ->> 'id', any_row ->> 'user_id', any_row ->> 'domain'),
    old_row,
    new_row
  );
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION audit_row() FROM PUBLIC;

CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON tenants
  FOR EACH ROW EXECUTE FUNCTION audit_row('updated_at');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON memberships
  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON api_keys
  FOR EACH ROW EXECUTE FUNCTION audit_row('key_hash', 'last_used_at', 'usage_count', 'updated_at');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON tenant_domains
  FOR EACH ROW EXECUTE FUNCTION audit_row('verification_token');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON sso_connections
  FOR EACH ROW EXECUTE FUNCTION audit_row('updated_at');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION audit_row('secret_encrypted', 'updated_at');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON connectors
  FOR EACH ROW EXECUTE FUNCTION audit_row('config', 'last_seen_at');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON billing_accounts
  FOR EACH ROW EXECUTE FUNCTION audit_row(
    'pages_used', 'claim_token_sha256', 'buyer_email', 'updated_at');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON sites
  FOR EACH ROW EXECUTE FUNCTION audit_row(
    'status', 'last_crawl_id', 'last_crawled_at', 'next_crawl_at', 'updated_at');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON deletions
  FOR EACH ROW EXECUTE FUNCTION audit_row('plan', 'attempts', 'last_error');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON retention_extensions
  FOR EACH ROW EXECUTE FUNCTION audit_row('attempts', 'last_error', 'packs_extended');
-- Jobs and documents change constantly while processing; record submission and removal.
CREATE TRIGGER audit AFTER INSERT ON jobs
  FOR EACH ROW EXECUTE FUNCTION audit_row(
    'validation', 'remediation', 'workflow_instance_id', 'updated_at');
CREATE TRIGGER audit AFTER DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION audit_row();
