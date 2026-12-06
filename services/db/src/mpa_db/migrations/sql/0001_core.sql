-- 0001_core: the application role, tenancy tables and row-level security
-- (Enterprise Spec 1, ADR-0006, ADR-0008).
--
-- Runs as the database owner (`migrator` on Neon, created in the console). The
-- application connects as `app_rw`, which this migration creates without a
-- password and without LOGIN: `mpa-db set-app-password` gives it both, once per
-- database branch, so no secret ever lives in a migration.

-- ---------------------------------------------------------------------------
-- Application role
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    CREATE ROLE app_rw NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
      NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- A role that can bypass row-level security, or switch to one that can, would
-- defeat every policy below. Neon console roles join neon_superuser, which is
-- why app_rw is created here and must belong to no other role.
DO $$
DECLARE
  r pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO r FROM pg_roles WHERE rolname = 'app_rw';
  IF r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb THEN
    RAISE EXCEPTION 'app_rw must be NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    WHERE m.member = r.oid
  ) THEN
    RAISE EXCEPTION 'app_rw must not be a member of any other role';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO app_rw;

-- ---------------------------------------------------------------------------
-- Request context
--
-- Every transaction starts with set_config('app.tenant_id', <uuid>, true), the
-- function form of SET LOCAL. Once a custom setting has been used on a
-- connection, current_setting(..., true) returns '' rather than NULL after the
-- transaction ends, so these helpers map '' to NULL before the cast. With no
-- context, every policy compares against NULL and matches nothing.
-- ---------------------------------------------------------------------------

CREATE FUNCTION app_setting(name text) RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting(name, true), '') $$;

CREATE FUNCTION app_current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT app_setting('app.tenant_id')::uuid $$;

CREATE FUNCTION app_current_user_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT app_setting('app.user_id')::uuid $$;

CREATE FUNCTION app_set_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

GRANT EXECUTE ON FUNCTION app_setting(text), app_current_tenant_id(),
  app_current_user_id() TO app_rw;

-- ---------------------------------------------------------------------------
-- tenants
-- ---------------------------------------------------------------------------

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE
    CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'other'
    CHECK (kind IN ('university', 'community_college', 'k12_district',
                    'local_government', 'healthcare', 'publisher', 'other')),
  plan text NOT NULL DEFAULT 'free'
    CHECK (plan IN ('free', 'team', 'campus', 'system')),
  region text NOT NULL DEFAULT 'us-east-1',
  kms_key_arn text,
  compliance_date date NOT NULL DEFAULT DATE '2027-04-26',
  evidence_retention_years integer NOT NULL DEFAULT 3
    CHECK (evidence_retention_years BETWEEN 1 AND 7),
  sso_required boolean NOT NULL DEFAULT false,
  stripe_customer_id text,
  stripe_subscription_id text,
  status text NOT NULL DEFAULT 'trial'
    CHECK (status IN ('trial', 'active', 'past_due', 'suspended', 'deleted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Evidence retention can be raised, never lowered (Enterprise PRD).
CREATE FUNCTION tenants_retention_increase_only() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.evidence_retention_years < OLD.evidence_retention_years THEN
    RAISE EXCEPTION 'evidence_retention_years can only increase (% -> %)',
      OLD.evidence_retention_years, NEW.evidence_retention_years
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tenants_retention_increase_only
  BEFORE UPDATE OF evidence_retention_years ON tenants
  FOR EACH ROW EXECUTE FUNCTION tenants_retention_increase_only();

CREATE TRIGGER tenants_set_updated_at
  BEFORE UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- ---------------------------------------------------------------------------
-- users and their sign-in identities
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL CHECK (position('@' in email) > 1),
  name text,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TRIGGER users_set_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

CREATE TABLE user_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider text NOT NULL,
  subject text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, subject)
);

CREATE INDEX user_identities_user_id_idx ON user_identities (user_id);

-- ---------------------------------------------------------------------------
-- memberships
-- ---------------------------------------------------------------------------

CREATE TABLE memberships (
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'viewer'
    CHECK (role IN ('owner', 'admin', 'editor', 'reviewer', 'viewer', 'billing')),
  invited_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tenant_id)
);

CREATE INDEX memberships_tenant_id_idx ON memberships (tenant_id);

-- ---------------------------------------------------------------------------
-- api_keys (tenant-bound, stored hashed)
-- ---------------------------------------------------------------------------

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name text NOT NULL,
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  prefix text NOT NULL,
  scopes text[] NOT NULL DEFAULT '{}',
  kind text NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'connector')),
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX api_keys_tenant_id_idx ON api_keys (tenant_id);

-- ---------------------------------------------------------------------------
-- Row-level security
--
-- FORCE makes the policies apply to the table owner too, so only a role with
-- BYPASSRLS (never app_rw) can see across tenants.
-- ---------------------------------------------------------------------------

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
ALTER TABLE user_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_identities FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;

-- tenants: the current tenant reads and writes its own row; a signed-in user
-- can also read the tenants they belong to (to pick one).
CREATE POLICY tenant_isolation ON tenants
  USING (id = app_current_tenant_id())
  WITH CHECK (id = app_current_tenant_id());
CREATE POLICY member_read ON tenants FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.tenant_id = tenants.id AND m.user_id = app_current_user_id()
  ));

-- users: a user manages their own row; a tenant sees its members.
CREATE POLICY self_access ON users
  USING (id = app_current_user_id())
  WITH CHECK (id = app_current_user_id());
CREATE POLICY tenant_member_read ON users FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.user_id = users.id AND m.tenant_id = app_current_tenant_id()
  ));

-- user_identities: a user manages their own; sign-in looks one up by
-- (provider, subject) before the user is known.
CREATE POLICY self_access ON user_identities
  USING (user_id = app_current_user_id())
  WITH CHECK (user_id = app_current_user_id());
CREATE POLICY sign_in_lookup ON user_identities FOR SELECT
  USING (provider = app_setting('app.identity_provider')
         AND subject = app_setting('app.identity_subject'));

-- memberships: managed within the current tenant; a user lists their own.
CREATE POLICY tenant_isolation ON memberships
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY self_read ON memberships FOR SELECT
  USING (user_id = app_current_user_id());

-- api_keys: managed within the current tenant; the API resolves a presented
-- key by its hash before it knows the tenant. Knowing the hash requires the key.
CREATE POLICY tenant_isolation ON api_keys
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY key_lookup ON api_keys FOR SELECT
  USING (key_hash = app_setting('app.api_key_hash'));

-- ---------------------------------------------------------------------------
-- Grants: data access only, no DDL, no TRUNCATE (TRUNCATE ignores RLS).
-- ---------------------------------------------------------------------------

GRANT SELECT, INSERT, UPDATE ON tenants TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON users, user_identities, memberships,
  api_keys TO app_rw;
