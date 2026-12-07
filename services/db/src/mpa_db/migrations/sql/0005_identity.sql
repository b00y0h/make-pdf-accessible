-- 0005_identity: sign-in and campus SSO (ADR-0007, Enterprise Spec 3).
--
-- Sign-in runs in the auth Worker (workers/auth) on BetterAuth with its SSO
-- plugin. BetterAuth keeps its own tables (users' credentials, sessions,
-- linked accounts, SSO provider configuration) in the `auth` schema, reached
-- only by the `auth_rw` role. Everything that decides who may do what stays in
-- `public` under row-level security: tenants, memberships and roles, verified
-- email domains, and which SSO connection belongs to which tenant. A token or
-- an assertion never names a tenant or a role.

-- ---------------------------------------------------------------------------
-- auth_rw: the auth Worker's role
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth_rw') THEN
    CREATE ROLE auth_rw NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
      NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

DO $$
DECLARE
  r pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO r FROM pg_roles WHERE rolname = 'auth_rw';
  IF r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb THEN
    RAISE EXCEPTION 'auth_rw must be NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) THEN
    RAISE EXCEPTION 'auth_rw must not be a member of any other role';
  END IF;
END
$$;

-- BetterAuth names its tables without a schema; this makes them resolve to
-- `auth` for this role (Hyperdrive and Neon both apply role settings).
ALTER ROLE auth_rw SET search_path = auth, public;

GRANT USAGE ON SCHEMA public TO auth_rw;
GRANT EXECUTE ON FUNCTION app_setting(text), app_current_tenant_id(),
  app_current_user_id() TO auth_rw;

-- ---------------------------------------------------------------------------
-- auth schema: BetterAuth's tables (better-auth 1.7 and @better-auth/sso 1.7,
-- default model and field names). Ids are UUID strings made by the Worker.
-- Not tenant data: they hold credentials and sessions, so no role but auth_rw
-- can read them. Changes to BetterAuth's schema land here as a new migration.
-- ---------------------------------------------------------------------------

CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO auth_rw;

CREATE TABLE auth."user" (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false,
  image text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth.session (
  id text PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  token text NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL,
  "ipAddress" text,
  "userAgent" text,
  "userId" text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE
);
CREATE INDEX session_user_id_idx ON auth.session ("userId");

CREATE TABLE auth.account (
  id text PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  scope text,
  password text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL
);
CREATE INDEX account_user_id_idx ON auth.account ("userId");
CREATE UNIQUE INDEX account_provider_account_key
  ON auth.account ("providerId", "accountId");

CREATE TABLE auth.verification (
  id text PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX verification_identifier_idx ON auth.verification (identifier);

CREATE TABLE auth."ssoProvider" (
  id text PRIMARY KEY,
  issuer text NOT NULL,
  "oidcConfig" text,
  "samlConfig" text,
  "userId" text REFERENCES auth."user" (id) ON DELETE SET NULL,
  "providerId" text NOT NULL UNIQUE,
  "organizationId" text,
  domain text NOT NULL,
  -- The plugin writes it; our own tenant_domains is what decides (its domain
  -- verification is switched off).
  "domainVerified" boolean NOT NULL DEFAULT false
);

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO auth_rw;

-- ---------------------------------------------------------------------------
-- tenant_domains: email domains a tenant has proved it owns (DNS TXT).
-- A verified domain routes sign-in to the tenant's SSO connection, lets SSO
-- users from that domain join the tenant, and, when the tenant requires SSO,
-- blocks password and social sign-in for addresses at that domain.
-- ---------------------------------------------------------------------------

CREATE TABLE tenant_domains (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  domain text NOT NULL
    CHECK (domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
  -- The value expected in the TXT record _mpa-verify.<domain>.
  verification_token text NOT NULL,
  verified_at timestamptz,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, domain)
);

-- Any tenant may claim a domain; only one can hold it verified.
CREATE UNIQUE INDEX tenant_domains_verified_key
  ON tenant_domains (domain) WHERE verified_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- sso_connections: which BetterAuth SSO provider belongs to which tenant, and
-- the role a user gets on first sign-in through it (just-in-time).
-- ---------------------------------------------------------------------------

CREATE TABLE sso_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- auth."ssoProvider"."providerId"; short, since SAML account names include it.
  provider_id text NOT NULL UNIQUE CHECK (provider_id ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  protocol text NOT NULL CHECK (protocol IN ('saml', 'oidc')),
  name text NOT NULL,
  jit_role text NOT NULL DEFAULT 'viewer'
    CHECK (jit_role IN ('admin', 'editor', 'reviewer', 'viewer')),
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE INDEX sso_connections_tenant_idx ON sso_connections (tenant_id);

CREATE TRIGGER sso_connections_set_updated_at
  BEFORE UPDATE ON sso_connections
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- Which connection a verified domain signs in through (a tenant may have more
-- than one, e.g. staff on SAML and a medical school on OIDC).
ALTER TABLE tenant_domains
  ADD COLUMN sso_connection_id uuid,
  ADD FOREIGN KEY (tenant_id, sso_connection_id)
    REFERENCES sso_connections (tenant_id, id) ON DELETE SET NULL (sso_connection_id);

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

ALTER TABLE tenant_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_domains FORCE ROW LEVEL SECURITY;
ALTER TABLE sso_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE sso_connections FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenant_domains
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());
-- Identifier-first sign-in looks up the e-mail's domain before any tenant is
-- known; only verified domains are visible that way.
CREATE POLICY sign_in_lookup ON tenant_domains FOR SELECT
  USING (verified_at IS NOT NULL AND domain = app_setting('app.lookup_domain'));

CREATE POLICY tenant_isolation ON sso_connections
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());
-- An SSO callback knows only the provider it came through; identifier-first
-- sign-in knows only the e-mail's domain, which may route to a connection.
CREATE POLICY sign_in_lookup ON sso_connections FOR SELECT
  USING (
    provider_id = app_setting('app.sso_provider_id')
    OR EXISTS (
      SELECT 1 FROM tenant_domains d
      WHERE d.sso_connection_id = sso_connections.id AND d.verified_at IS NOT NULL
        AND d.domain = app_setting('app.lookup_domain')
    )
  );

-- The tenant's name and SSO requirement, read during the same lookups.
CREATE POLICY sign_in_lookup ON tenants FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM tenant_domains d
      WHERE d.tenant_id = tenants.id AND d.verified_at IS NOT NULL
        AND d.domain = app_setting('app.lookup_domain')
    )
    OR EXISTS (
      SELECT 1 FROM sso_connections c
      WHERE c.tenant_id = tenants.id
        AND c.provider_id = app_setting('app.sso_provider_id')
    )
  );

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------

GRANT SELECT, INSERT, UPDATE ON tenants TO auth_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON users, user_identities, memberships,
  tenant_domains, sso_connections TO auth_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_domains, sso_connections TO app_rw;
