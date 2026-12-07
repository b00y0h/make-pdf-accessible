-- 0006_inventory: the inventory and triage tables (Inventory & Triage PRD,
-- data model; Inventory Specs 1 to 3).
--
-- Same conventions as 0002: tenant_id on every row, composite (tenant_id, id)
-- foreign keys, status and decision columns as text with CHECK lists, forced
-- RLS with the tenant_isolation policy.
--
-- triage_decisions is append-only: app_rw may insert and read, never update
-- or delete. The current decision for an item is its newest row; a staff
-- override is a new row and the rules' row stays for the audit trail.

-- ---------------------------------------------------------------------------
-- sites: a website or connection whose documents are inventoried
-- ---------------------------------------------------------------------------

CREATE TABLE sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'web'
    CHECK (kind IN ('web', 'wordpress', 'drupal', 'lms', 'import')),
  name text,
  base_url text NOT NULL CHECK (base_url ~ '^https?://[^/\s]+'),
  -- include/exclude patterns, rps, depth, sitemap urls; never credentials
  -- (those go in Secrets Store, referenced by name)
  crawl_config jsonb NOT NULL DEFAULT '{}',
  schedule text,  -- cron; null = manual
  owner text,     -- default owner for items found on this site
  last_crawl_id uuid,
  last_crawled_at timestamptz,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'error')),
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, base_url),
  UNIQUE (tenant_id, id)
);

CREATE TRIGGER sites_set_updated_at
  BEFORE UPDATE ON sites
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- ---------------------------------------------------------------------------
-- crawls: one run of the crawler (or a connector sync) over a site
-- ---------------------------------------------------------------------------

CREATE TABLE crawls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  site_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'cancelled', 'failed')),
  workflow_instance_id text,
  started_at timestamptz,
  finished_at timestamptz,
  pages_fetched integer NOT NULL DEFAULT 0 CHECK (pages_fetched >= 0),
  pdfs_found integer NOT NULL DEFAULT 0 CHECK (pdfs_found >= 0),
  pdfs_new integer NOT NULL DEFAULT 0 CHECK (pdfs_new >= 0),
  pdfs_changed integer NOT NULL DEFAULT 0 CHECK (pdfs_changed >= 0),
  pdfs_removed integer NOT NULL DEFAULT 0 CHECK (pdfs_removed >= 0),
  errors integer NOT NULL DEFAULT 0 CHECK (errors >= 0),
  report_key text,
  requested_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX crawls_tenant_site_idx ON crawls (tenant_id, site_id, created_at DESC);

CREATE TRIGGER crawls_set_updated_at
  BEFORE UPDATE ON crawls
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

ALTER TABLE sites
  ADD CONSTRAINT sites_last_crawl_fkey
  FOREIGN KEY (tenant_id, last_crawl_id) REFERENCES crawls (tenant_id, id)
  ON DELETE SET NULL (last_crawl_id)
  DEFERRABLE INITIALLY DEFERRED;

-- ---------------------------------------------------------------------------
-- inventory_items: one published document, by canonical URL
-- ---------------------------------------------------------------------------

CREATE TABLE inventory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  site_id uuid NOT NULL,
  url text NOT NULL CHECK (url ~ '^https?://'),
  document_id uuid,
  sha256 char(64) CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  title text,
  language text,
  page_count integer CHECK (page_count >= 0),
  byte_size bigint CHECK (byte_size >= 0),
  has_text_layer boolean,
  is_tagged boolean,
  is_form boolean,
  is_encrypted boolean,
  claims_pdfua boolean,
  in_media_library boolean,
  -- the classifier's label (a feature for the rules, never a decision)
  document_class text NOT NULL DEFAULT 'unknown',
  last_modified timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  owner text,
  views_90d integer CHECK (views_90d >= 0),
  inbound_page_count integer NOT NULL DEFAULT 0 CHECK (inbound_page_count >= 0),
  source_flags text[] NOT NULL DEFAULT '{}',
  external_issue_count integer CHECK (external_issue_count >= 0),
  -- denormalised from the newest triage_decisions row, for filtering and sort
  decision text,
  priority smallint CHECK (priority BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, url),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id)
    REFERENCES documents (tenant_id, id) ON DELETE SET NULL (document_id)
);

CREATE INDEX inventory_items_tenant_site_idx ON inventory_items (tenant_id, site_id);
CREATE INDEX inventory_items_tenant_sha_idx ON inventory_items (tenant_id, sha256)
  WHERE sha256 IS NOT NULL;
CREATE INDEX inventory_items_tenant_order_idx
  ON inventory_items (tenant_id, priority, page_count DESC, id);

CREATE TRIGGER inventory_items_set_updated_at
  BEFORE UPDATE ON inventory_items
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- ---------------------------------------------------------------------------
-- inventory_links: the pages that link to an item
-- ---------------------------------------------------------------------------

CREATE TABLE inventory_links (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  inventory_item_id uuid NOT NULL,
  from_url text NOT NULL,
  anchor_text text,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (inventory_item_id, from_url),
  FOREIGN KEY (tenant_id, inventory_item_id)
    REFERENCES inventory_items (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX inventory_links_tenant_idx ON inventory_links (tenant_id);

-- ---------------------------------------------------------------------------
-- triage_decisions: append-only, newest row per item is current
-- ---------------------------------------------------------------------------

CREATE TABLE triage_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  inventory_item_id uuid NOT NULL,
  decision text NOT NULL
    CHECK (decision IN ('delete', 'archive', 'convert_html', 'remediate_pdf',
                        'review', 'exempt_third_party', 'exempt_archived',
                        'keep_as_is')),
  -- for review: what the rules would do once a person has looked
  proposal text
    CHECK (proposal IN ('delete', 'archive', 'convert_html', 'remediate_pdf',
                        'exempt_third_party', 'exempt_archived', 'keep_as_is')),
  rule_id text NOT NULL,
  rules_version text,
  rationale text NOT NULL,
  citation text,
  features jsonb NOT NULL DEFAULT '{}',
  estimated_cost_cents integer NOT NULL DEFAULT 0 CHECK (estimated_cost_cents >= 0),
  estimated_manual_cost_cents integer NOT NULL DEFAULT 0
    CHECK (estimated_manual_cost_cents >= 0),
  priority smallint NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  decided_by text NOT NULL CHECK (decided_by IN ('rules', 'staff')),
  decided_by_user uuid REFERENCES users (id) ON DELETE SET NULL,
  -- an override made through an API key with no user: the key's id, kept
  -- without a foreign key so the record outlives the key
  decided_by_api_key uuid,
  note text,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (decided_by = 'rules' OR decided_by_user IS NOT NULL
         OR decided_by_api_key IS NOT NULL),
  FOREIGN KEY (tenant_id, inventory_item_id)
    REFERENCES inventory_items (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX triage_decisions_item_idx
  ON triage_decisions (tenant_id, inventory_item_id, decided_at DESC);

-- ---------------------------------------------------------------------------
-- analytics_imports: GA4, server-log or scanner CSV uploads
-- ---------------------------------------------------------------------------

CREATE TABLE analytics_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  site_id uuid,
  kind text NOT NULL
    CHECK (kind IN ('ga4', 'server_log', 'csv', 'siteimprove', 'dubbot', 'popetech')),
  rows integer NOT NULL DEFAULT 0 CHECK (rows >= 0),
  matched integer NOT NULL DEFAULT 0 CHECK (matched >= 0),
  object_key text,
  imported_by uuid REFERENCES users (id) ON DELETE SET NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- crawl_frontier: URLs a crawl has seen (Inventory Spec 2), purged nightly
-- ---------------------------------------------------------------------------

CREATE TABLE crawl_frontier (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  crawl_id uuid NOT NULL,
  url_hash bytea NOT NULL,
  url text NOT NULL,
  depth integer NOT NULL DEFAULT 0 CHECK (depth >= 0),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'fetched', 'skipped', 'failed')),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  PRIMARY KEY (crawl_id, url_hash),
  FOREIGN KEY (tenant_id, crawl_id) REFERENCES crawls (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX crawl_frontier_pending_idx ON crawl_frontier (crawl_id)
  WHERE state = 'pending';
CREATE INDEX crawl_frontier_expires_idx ON crawl_frontier (expires_at);

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------

ALTER TABLE sites ENABLE ROW LEVEL SECURITY;
ALTER TABLE sites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sites
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE crawls ENABLE ROW LEVEL SECURITY;
ALTER TABLE crawls FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON crawls
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE inventory_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inventory_items
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE inventory_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inventory_links
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE triage_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE triage_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON triage_decisions
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE analytics_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON analytics_imports
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

ALTER TABLE crawl_frontier ENABLE ROW LEVEL SECURITY;
ALTER TABLE crawl_frontier FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON crawl_frontier
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON sites, crawls, inventory_items,
  inventory_links, analytics_imports, crawl_frontier TO app_rw;
-- append-only: no UPDATE or DELETE (tenant deletion cascades as the owner)
GRANT SELECT, INSERT ON triage_decisions TO app_rw;
