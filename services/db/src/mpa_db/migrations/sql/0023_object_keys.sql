-- Data keys for SSE-C on R2 (ADR-0008 layer 3, ADR-0013). Objects outside `incoming` are written
-- with a customer key from KMS GenerateDataKey under the tenant's tier key (or a System
-- tenant's own key), with tenant_id in the encryption context. The wrapped copy lives here, one
-- per object prefix: an original (`<tenant>/originals/<sha>.pdf`) or the artifacts of one
-- document and recipe (`<tenant>/artifacts/<sha>/<recipe>/`), which jobs share as a cache.
-- The plaintext is never stored; the pipeline Worker keeps it in memory for a few minutes.
--
-- Deleting a row makes its objects unreadable for good (crypto-shredding), which the tenant
-- deletion flow does along with removing the objects.

CREATE TABLE object_keys (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  prefix text NOT NULL,
  key_arn text NOT NULL,
  wrapped_key bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, prefix),
  -- The prefix is always the tenant's own (storage key layout, ADR-0008).
  CHECK (left(prefix, 37) = tenant_id::text || '/')
);

ALTER TABLE object_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE object_keys FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON object_keys
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- Working pages expire from R2 after 7 days (infra r2.ts), so their keys can go a day later:
-- the hourly cron deletes them across tenants, and may delete nothing else.
CREATE POLICY pages_expiry ON object_keys FOR DELETE
  USING (
    app_setting('app.object_key_expiry') = 'on'
    AND split_part(prefix, '/', 2) = 'pages'
    AND created_at < now() - interval '8 days'
  );
CREATE POLICY pages_expiry_scan ON object_keys FOR SELECT
  USING (
    app_setting('app.object_key_expiry') = 'on'
    AND split_part(prefix, '/', 2) = 'pages'
    AND created_at < now() - interval '8 days'
  );

-- Written once; a key is never replaced, only deleted with its objects.
GRANT SELECT, INSERT, DELETE ON object_keys TO app_rw;
