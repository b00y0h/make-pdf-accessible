-- 0003_api_cutover: what the existing API needs to leave MongoDB
-- (Enterprise Spec 2).
--
-- The API predates the pipeline's data model: it lists uploads by owner, keeps
-- artifacts, scores and issues on the document, and has a few small
-- collections (alt text, AI feedback, client registrations) that later specs
-- replace with proper tables (review_items, inventory). Those live in
-- api_records as JSON until then, still under row-level security.

-- ---------------------------------------------------------------------------
-- documents: the API's per-upload fields
-- ---------------------------------------------------------------------------

-- A document registered from a URL, or before its upload finished, has no
-- hash yet. Unique (tenant_id, sha256) still holds among hashed rows, which is
-- what the pipeline's ingest upserts on.
ALTER TABLE documents ALTER COLUMN sha256 DROP NOT NULL;

ALTER TABLE documents
  ADD COLUMN created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  -- The caller's own id as the API knows it (sign-in subject, or
  -- demo-<session> for anonymous demo uploads); the API's ownership checks
  -- compare against it.
  ADD COLUMN owner_ref text,
  ADD COLUMN filename text,
  ADD COLUMN content_type text,
  ADD COLUMN original_key text,
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN artifacts jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN scores jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN issues jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN ai jsonb NOT NULL DEFAULT '{}',
  -- Pipeline Spec 1 convention: {status: not_run|skipped|..., reason}
  ADD COLUMN remediation jsonb,
  ADD COLUMN validation jsonb,
  ADD COLUMN error_message text,
  ADD COLUMN completed_at timestamptz;

-- The API's own status words map onto documents.status (pending -> queued,
-- completed -> remediated, validation_failed and notification_failed ->
-- failed); the exact word is kept here so the API reports what it wrote.
ALTER TABLE documents ADD COLUMN api_status text;

CREATE INDEX documents_tenant_created_idx ON documents (tenant_id, created_at DESC);
CREATE INDEX documents_tenant_owner_idx ON documents (tenant_id, owner_ref);
CREATE INDEX documents_filename_idx ON documents (tenant_id, lower(filename));

-- ---------------------------------------------------------------------------
-- api_keys: fields the API's key management shows
-- ---------------------------------------------------------------------------

ALTER TABLE api_keys
  ADD COLUMN owner_ref text,
  ADD COLUMN rate_limit integer CHECK (rate_limit > 0),
  ADD COLUMN usage_count bigint NOT NULL DEFAULT 0,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

CREATE TRIGGER api_keys_set_updated_at
  BEFORE UPDATE ON api_keys
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- ---------------------------------------------------------------------------
-- demo_sessions: anonymous uploads, held in a system tenant until claimed
-- ---------------------------------------------------------------------------

CREATE TABLE demo_sessions (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  session_id text NOT NULL CHECK (length(session_id) BETWEEN 1 AND 255),
  ip_address text NOT NULL,
  user_agent text NOT NULL DEFAULT '',
  fingerprint_data jsonb NOT NULL DEFAULT '{}',
  document_ids text[] NOT NULL DEFAULT '{}',
  upload_count integer NOT NULL DEFAULT 0,
  hourly_uploads integer NOT NULL DEFAULT 0,
  hourly_reset_at timestamptz NOT NULL DEFAULT now() + interval '1 hour',
  last_upload_at timestamptz,
  claimed_by_user text,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_activity timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id)
);

-- The system tenant that owns anonymous demo uploads (fixed id, every
-- environment). Claiming a session moves its documents to the user's tenant.
SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-0000000000de', true);
INSERT INTO tenants (id, slug, name, kind, plan, status)
VALUES ('00000000-0000-4000-8000-0000000000de', 'public-demo',
        'Public demo uploads', 'other', 'free', 'active')
ON CONFLICT (id) DO NOTHING;

CREATE INDEX demo_sessions_ip_idx ON demo_sessions (tenant_id, ip_address, last_upload_at);

-- ---------------------------------------------------------------------------
-- api_records: small JSON collections until their own specs model them
-- ---------------------------------------------------------------------------

CREATE TABLE api_records (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  collection text NOT NULL
    CHECK (collection IN ('alt_text', 'ai_feedback', 'ai_calibration',
                          'client_registrations')),
  id text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, collection, id)
);

CREATE INDEX api_records_data_idx ON api_records USING gin (data jsonb_path_ops);

CREATE TRIGGER api_records_set_updated_at
  BEFORE UPDATE ON api_records
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['demo_sessions', 'api_records']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = app_current_tenant_id()) '
      'WITH CHECK (tenant_id = app_current_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_rw', t);
  END LOOP;
END
$$;

-- A client integration is verified on a public route by its id (which the
-- client embeds) before any tenant is known; this shows that one record only.
CREATE POLICY integration_lookup ON api_records FOR SELECT
  USING (collection = 'client_registrations'
         AND id = app_setting('app.integration_id'));
