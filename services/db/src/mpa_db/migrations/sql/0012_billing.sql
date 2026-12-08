-- Self-service billing through Stripe (BUSINESS-PLAN section 5; pricing review 2026-12-07).
--
-- A `starter` plan joins the tiers. Buying it happens before the buyer has an account:
-- Stripe Checkout takes the payment, its webhook (pipeline Worker, app_rw) creates the
-- tenant and its billing account, and the buyer then signs in and claims the tenant with the
-- Checkout Session id they were sent back with (auth Worker, auth_rw). The session id is the
-- claim secret; only its SHA-256 is stored, and a claim clears it.
--
-- billing_usage records each job's billable pages once, so a redelivered job event never
-- counts twice, and remembers whether its overage reached Stripe's meter.

ALTER TABLE tenants DROP CONSTRAINT tenants_plan_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_plan_check
  CHECK (plan IN ('free', 'starter', 'team', 'campus', 'system'));

CREATE TABLE billing_accounts (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL UNIQUE,
  stripe_subscription_id text UNIQUE,
  -- The plan's price lookup key (starter_monthly, starter_yearly, ...).
  lookup_key text,
  -- Stripe's subscription status: active, trialing, past_due, canceled, unpaid, ...
  status text NOT NULL DEFAULT 'incomplete',
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  -- Included pages are per year from allowance_start, whatever the billing interval.
  allowance_pages integer NOT NULL DEFAULT 0 CHECK (allowance_pages >= 0),
  allowance_start timestamptz NOT NULL DEFAULT now(),
  pages_used integer NOT NULL DEFAULT 0 CHECK (pages_used >= 0),
  claim_token_sha256 bytea UNIQUE,
  buyer_email text,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER billing_accounts_set_updated_at
  BEFORE UPDATE ON billing_accounts
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

CREATE TABLE billing_usage (
  job_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  pages integer NOT NULL CHECK (pages >= 0),
  -- Pages past the yearly allowance: what goes to the Stripe meter.
  overage_pages integer NOT NULL CHECK (overage_pages >= 0),
  reported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX billing_usage_tenant_idx ON billing_usage (tenant_id, created_at);

ALTER TABLE billing_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE billing_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_usage FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON billing_accounts
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- Stripe's subscription events name the customer, not our tenant.
CREATE POLICY stripe_customer_lookup ON billing_accounts FOR SELECT
  USING (stripe_customer_id = app_setting('app.stripe_customer_id'));

-- The buyer's claim names only the Checkout Session they paid in.
CREATE POLICY claim_lookup ON billing_accounts FOR SELECT
  USING (
    claim_token_sha256 IS NOT NULL
    AND claim_token_sha256 = sha256(convert_to(app_setting('app.claim_token'), 'UTF8'))
  );

CREATE POLICY tenant_isolation ON billing_usage
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON billing_accounts, billing_usage TO app_rw;
-- The claim: find the account, then (with the tenant set) clear the token.
GRANT SELECT, UPDATE (claim_token_sha256, claimed_at) ON billing_accounts TO auth_rw;
