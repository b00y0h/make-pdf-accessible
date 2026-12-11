-- The free website crawl from the marketing site, and claiming it with an account.
--
-- A visitor asks for a free crawl of their site before they have an account. The pipeline
-- Worker (app_rw) creates a tenant of its own for it (plan `free`, no members), the site and
-- the crawl, and a `free_crawls` row with the SHA-256 of a random claim token. The token goes
-- to the visitor twice: in the marketing site's answer and in an e-mail to the address they
-- gave. Whoever signs in with it (auth Worker, auth_rw) becomes the tenant's owner, so the
-- crawl they watch in the dashboard is the very crawl that started on the marketing site: it
-- never moves between tenants and never restarts.
--
-- The claim works once and only until expires_at. The crawl itself is the ordinary crawl
-- Workflow, with the free plan's caps (plan_limits).

CREATE TABLE free_crawls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  site_id uuid NOT NULL,
  crawl_id uuid NOT NULL,
  -- The site's host, lower case, without www.: the per-site daily limit counts it.
  host text NOT NULL,
  -- Where the invitation and the "inventory ready" e-mail go.
  email text NOT NULL,
  institution_type text,
  -- SHA-256 of the client IP (hex input): the per-visitor daily limit counts it.
  ip_sha256 bytea,
  claim_token_sha256 bytea UNIQUE,
  claimed_by uuid REFERENCES users (id) ON DELETE SET NULL,
  claimed_at timestamptz,
  invite_sent_at timestamptz,
  ready_sent_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX free_crawls_host_idx ON free_crawls (host, created_at);
CREATE INDEX free_crawls_ip_idx ON free_crawls (ip_sha256, created_at);
CREATE INDEX free_crawls_crawl_idx ON free_crawls (crawl_id);

ALTER TABLE free_crawls ENABLE ROW LEVEL SECURITY;
ALTER TABLE free_crawls FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON free_crawls
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- The public start counts recent free crawls of one host, or from one visitor, across
-- tenants (it has no tenant yet). It names the host or the IP hash it asks about.
CREATE POLICY free_crawl_limit_lookup ON free_crawls FOR SELECT TO app_rw
  USING (
    host = app_setting('app.free_crawl_host')
    OR ip_sha256 = sha256(convert_to(app_setting('app.free_crawl_ip'), 'UTF8'))
  );

-- The claim names only the token the visitor was given (the same setting as billing's).
CREATE POLICY claim_lookup ON free_crawls FOR SELECT TO auth_rw
  USING (
    claim_token_sha256 IS NOT NULL
    AND claim_token_sha256 = sha256(convert_to(app_setting('app.claim_token'), 'UTF8'))
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON free_crawls TO app_rw;
GRANT SELECT, UPDATE (claim_token_sha256, claimed_by, claimed_at) ON free_crawls TO auth_rw;

-- Someone who belongs to several tenants signs in to the one they chose last. Sign-up gives
-- every new person an empty workspace first, so claiming a free crawl chooses its tenant:
-- they land on the crawl, not on the empty workspace. A time, not a flag, so choosing one
-- membership needs no write to the others (another tenant's rows are out of reach).
ALTER TABLE memberships ADD COLUMN preferred_at timestamptz;
