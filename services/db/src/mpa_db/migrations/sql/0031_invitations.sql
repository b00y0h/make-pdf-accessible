-- Team invitations: an owner or admin invites someone who has not signed in yet. The auth
-- Worker stores a hash of a random token and e-mails a link carrying the token; whoever opens
-- it while signed in joins the tenant with the invited role. Sign-up does not need a verified
-- address, so the link, which only the invited mailbox receives, is the proof, never an
-- address that merely matches.
--
-- An invitation is open until it is accepted, revoked or past expires_at (14 days).

CREATE TABLE tenant_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(email) AND position('@' IN email) > 1),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'reviewer', 'viewer', 'billing')),
  token_sha256 bytea NOT NULL UNIQUE,
  invited_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '14 days',
  accepted_at timestamptz,
  accepted_by uuid REFERENCES users (id) ON DELETE SET NULL,
  revoked_at timestamptz
);

-- One open invitation per address per tenant; inviting again replaces the token.
CREATE UNIQUE INDEX tenant_invitations_open_idx ON tenant_invitations (tenant_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

ALTER TABLE tenant_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_invitations FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenant_invitations
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- Accepting: the link's token finds its invitation before the tenant is known.
CREATE POLICY invite_token_lookup ON tenant_invitations FOR SELECT TO auth_rw
  USING (token_sha256 = sha256(convert_to(app_setting('app.invite_token'), 'UTF8')));

GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_invitations TO auth_rw;
