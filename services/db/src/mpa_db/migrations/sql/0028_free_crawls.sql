-- The free website crawl from the marketing site, and claiming it with an account.
--
-- A visitor asks for a free crawl of their site before they have an account. The pipeline
-- Worker (app_rw) first records the request with no tenant (Turnstile checked, disposable
-- e-mail domains refused) and e-mails a verification link; only its SHA-256 is kept. Nothing
-- is crawled until the visitor opens that link and presses Start: then the Worker creates a
-- tenant of its own for the crawl (plan `free`, no members), the site and the crawl, and a
-- claim token whose SHA-256 is kept here too. Whoever signs in with the claim link (auth
-- Worker, auth_rw) becomes the tenant's owner, so the crawl they watch in the dashboard is
-- the very crawl that started: it never moves between tenants and never restarts.
--
-- Limits the Worker applies: one started free crawl per site a day, a few requests per
-- visitor a day (salted IP hash), and a cap on free crawls started per day across all sites
-- (free_crawl_days). The claim works once and only until expires_at.

CREATE TABLE free_crawls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Null until the e-mail is verified; the crawl id follows once its Workflow starts.
  tenant_id uuid REFERENCES tenants (id) ON DELETE CASCADE,
  site_id uuid,
  crawl_id uuid,
  -- The site's origin as asked for, and its host (lower case, without www.) for the limits.
  site_url text NOT NULL,
  host text NOT NULL,
  -- Where the verification, the claim link and the "inventory ready" e-mail go.
  email text NOT NULL,
  institution_type text,
  -- SHA-256 of a salted hash of the client IP: the per-visitor daily limit counts it.
  ip_sha256 bytea,
  verify_token_sha256 bytea UNIQUE,
  verified_at timestamptz,
  claim_token_sha256 bytea UNIQUE,
  claimed_by uuid REFERENCES users (id) ON DELETE SET NULL,
  claimed_at timestamptz,
  invite_sent_at timestamptz,
  ready_sent_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id) ON DELETE CASCADE,
  CHECK (crawl_id IS NULL OR tenant_id IS NOT NULL)
);

CREATE INDEX free_crawls_host_idx ON free_crawls (host, created_at);
CREATE INDEX free_crawls_ip_idx ON free_crawls (ip_sha256, created_at);
CREATE INDEX free_crawls_crawl_idx ON free_crawls (crawl_id);

ALTER TABLE free_crawls ENABLE ROW LEVEL SECURITY;
ALTER TABLE free_crawls FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON free_crawls
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- A request starts with no tenant and unverified.
CREATE POLICY request_insert ON free_crawls FOR INSERT TO app_rw
  WITH CHECK (tenant_id IS NULL AND verified_at IS NULL AND claim_token_sha256 IS NULL);

-- The verification link names only its own request; with it the Worker marks the request
-- verified and, with the new tenant set as context, fills in the tenant, site and crawl.
CREATE POLICY verify_lookup ON free_crawls FOR SELECT TO app_rw
  USING (
    verify_token_sha256 IS NOT NULL
    AND verify_token_sha256 = sha256(convert_to(app_setting('app.free_crawl_verify'), 'UTF8'))
  );
CREATE POLICY verify_update ON free_crawls FOR UPDATE TO app_rw
  USING (
    verify_token_sha256 IS NOT NULL
    AND verify_token_sha256 = sha256(convert_to(app_setting('app.free_crawl_verify'), 'UTF8'))
  );

-- The limits count recent requests of one host, or from one visitor, across tenants. They
-- name the host or the visitor they ask about.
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

-- Free crawls started per day (UTC), across all sites: the daily cap. No tenant data.
CREATE TABLE free_crawl_days (
  day date PRIMARY KEY,
  started integer NOT NULL DEFAULT 0 CHECK (started >= 0)
);
ALTER TABLE free_crawl_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE free_crawl_days FORCE ROW LEVEL SECURITY;
CREATE POLICY counter ON free_crawl_days TO app_rw USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON free_crawl_days TO app_rw;

-- Someone who belongs to several tenants signs in to the one they chose last. Sign-up gives
-- every new person an empty workspace first, so claiming a free crawl chooses its tenant:
-- they land on the crawl, not on the empty workspace. A time, not a flag, so choosing one
-- membership needs no write to the others (another tenant's rows are out of reach).
ALTER TABLE memberships ADD COLUMN preferred_at timestamptz;
