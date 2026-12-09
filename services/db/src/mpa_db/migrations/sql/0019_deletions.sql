-- Deleting a tenant's data on request (Enterprise PRD item 11, ADR-0008): one row per request,
-- kept after the data is gone as the deletion certificate. workers/pipeline deletions.ts
-- removes the stored files first, then the rows; evidence under retention in S3 is not
-- deletable (Object Lock), so the certificate lists it with its retain-until date instead.
-- A request the Worker could not finish (a deploy, an error) stays `pending` and the hourly
-- sweep finishes it: every step is safe to repeat.

CREATE TABLE deletions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('document')),
  -- The deleted row's id: no foreign key, since the row goes away.
  target_id uuid NOT NULL,
  -- What the stored files are keyed by, captured before anything is removed.
  plan jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  requested_by uuid REFERENCES users (id) ON DELETE SET NULL,
  requested_via text NOT NULL CHECK (requested_via IN ('api', 'dashboard')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  certificate jsonb
);

-- One open request per target, so a second DELETE returns the first.
CREATE UNIQUE INDEX deletions_open_target_idx ON deletions (tenant_id, kind, target_id)
  WHERE status = 'pending';
CREATE INDEX deletions_pending_idx ON deletions (requested_at) WHERE status = 'pending';

ALTER TABLE deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE deletions FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON deletions
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- The hourly sweep finds unfinished requests across tenants (then works in each tenant).
CREATE POLICY pending_lookup ON deletions FOR SELECT
  USING (app_setting('app.pending_deletions') = 'on' AND status = 'pending');

GRANT SELECT, INSERT, UPDATE ON deletions TO app_rw;
