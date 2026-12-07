-- Integrations (Integrations PRD): signed webhooks, CMS connectors and publish-back records.
--
-- webhook_endpoints  where a tenant wants job events sent. The signing secret is stored
--                    encrypted (AES-GCM, key WEBHOOK_KEK held by the pipeline Worker, the
--                    endpoint id as associated data), so a database read alone cannot forge
--                    a signature.
-- webhook_deliveries one row per (endpoint, event): attempts, last answer and when the next
--                    retry is due. Retries back off for 24 hours, then the row is failed.
-- connectors         a WordPress site, Drupal site, LTI deployment or API client that acts
--                    through its own connector key (api_keys.kind = 'connector').
-- publications       what a connector did with a finished job: replaced the PDF in place,
--                    or published an HTML page with a 301 from the old URL. verified_at is
--                    set once our own HTTP check sees the change live.

ALTER TABLE api_keys ADD CONSTRAINT api_keys_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE webhook_endpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  url text NOT NULL CHECK (url ~ '^https?://'),
  description text,
  events text[] NOT NULL DEFAULT '{job.completed,job.failed}'
    CHECK (events <@ ARRAY['job.completed', 'job.failed', 'job.partial',
                           'publication.verified']::text[]
           AND cardinality(events) > 0),
  -- 12-byte IV followed by the AES-GCM ciphertext and tag
  secret_encrypted bytea NOT NULL,
  -- the first characters of the secret, so people can tell endpoints apart
  secret_hint text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE INDEX webhook_endpoints_tenant_idx ON webhook_endpoints (tenant_id) WHERE active;

CREATE TRIGGER webhook_endpoints_set_updated_at
  BEFORE UPDATE ON webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  endpoint_id uuid NOT NULL,
  -- the event's own id (job_events.id for job events); a redelivered event is a no-op
  event_id uuid NOT NULL,
  event text NOT NULL,
  payload jsonb NOT NULL,
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_status integer,
  last_error text,
  last_attempt_at timestamptz,
  next_attempt_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, event_id),
  FOREIGN KEY (tenant_id, endpoint_id)
    REFERENCES webhook_endpoints (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX webhook_deliveries_tenant_idx
  ON webhook_deliveries (tenant_id, created_at DESC);

CREATE TABLE connectors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  site_id uuid,
  kind text NOT NULL CHECK (kind IN ('wordpress', 'drupal', 'lti', 'api')),
  -- the site URL, LTI issuer or deployment id the connector speaks for
  external_id text NOT NULL,
  name text,
  api_key_id uuid,
  -- publish policy: {"publish": "replace_pdf" | "draft_html" | "auto_publish",
  --                  "redirect": true, "profile": "pdf_ua1_standard"}
  config jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, kind, external_id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id) ON DELETE SET NULL (site_id),
  FOREIGN KEY (tenant_id, api_key_id) REFERENCES api_keys (tenant_id, id)
    ON DELETE SET NULL (api_key_id)
);

CREATE TABLE publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  connector_id uuid NOT NULL,
  document_id uuid,
  job_id uuid,
  kind text NOT NULL
    CHECK (kind IN ('replace_pdf', 'html_page', 'lms_file', 'lms_module_item')),
  -- the CMS's own id: attachment id, node id, file id
  target_ref text,
  target_url text NOT NULL CHECK (target_url ~ '^https?://'),
  redirect_from_url text CHECK (redirect_from_url ~ '^https?://'),
  published_by uuid REFERENCES users (id) ON DELETE SET NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  verify_attempts integer NOT NULL DEFAULT 0 CHECK (verify_attempts >= 0),
  verify_error text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, connector_id) REFERENCES connectors (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id) ON DELETE SET NULL (document_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id) ON DELETE SET NULL (job_id)
);

CREATE INDEX publications_tenant_idx ON publications (tenant_id, published_at DESC);

ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_endpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_endpoints
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_deliveries
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE connectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE connectors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connectors
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE publications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON publications
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_endpoints, webhook_deliveries,
  connectors, publications TO app_rw;
