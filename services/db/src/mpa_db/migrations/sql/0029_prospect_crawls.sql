-- Prospect crawls, and signing in by e-mail to see a crawl.
--
-- A platform operator (Bob) crawls a prospect's site for them before they have heard of us:
-- the pipeline Worker records the request already verified (the operator vouches for it),
-- gives it a tenant of its own, the site and the crawl, exactly as a verified free crawl from
-- the marketing site (0028). The row is marked `operator` and keeps who started it; its
-- results e-mail goes to the operator, never to the prospect, who hears from us only in the
-- operator's own outreach.
--
-- The prospect signs in with an e-mailed sign-in link (auth Worker, BetterAuth magic link),
-- which proves they hold the address. Signing in that way claims every verified, unclaimed,
-- unexpired free crawl recorded for that address, visitor or operator, as the claim link
-- does: they become the tenant's owner and land on the crawl. A password sign-up proves
-- nothing about the address, so it claims nothing by address.
--
-- The counts the crawl found are kept on the row when its results notice goes out, so the
-- operator's list of prospects needs no cross-tenant query.

ALTER TABLE free_crawls
  ADD COLUMN source text NOT NULL DEFAULT 'visitor'
    CHECK (source IN ('visitor', 'operator')),
  ADD COLUMN created_by text,
  ADD COLUMN pdf_count integer,
  ADD COLUMN need_work_count integer,
  ADD COLUMN need_work_pages integer,
  ADD CONSTRAINT free_crawls_operator_has_creator
    CHECK (source = 'visitor' OR created_by IS NOT NULL);

CREATE INDEX free_crawls_email_idx ON free_crawls (lower(email));

-- The operator's list of the prospect crawls (workers/pipeline prospects.ts), only once the
-- Worker has checked with the auth Worker that the caller is a platform operator.
CREATE POLICY operator_read ON free_crawls FOR SELECT TO app_rw
  USING (source = 'operator' AND app_setting('app.platform_operator') = 'on');

-- Signing in by e-mail link names one address; the auth Worker finds the crawls it may claim.
CREATE POLICY email_claim_lookup ON free_crawls FOR SELECT TO auth_rw
  USING (
    tenant_id IS NOT NULL
    AND verified_at IS NOT NULL
    AND app_setting('app.claim_email') <> ''
    AND lower(email) = lower(app_setting('app.claim_email'))
  );

-- Clean-up (workers/pipeline freecrawl.ts sweepFreeCrawls, hourly).
--
-- A request nobody verified is deleted two days on: its link worked for one, and the limits
-- look back one. A free crawl nobody claimed before it expired takes its whole tenant with
-- it (sites, crawls, inventory: all cascade from the tenant), so no crawl of a stranger's site
-- is kept for nobody. The sweep finds both kinds through this policy, and only them.
CREATE POLICY sweep_lookup ON free_crawls FOR SELECT TO app_rw
  USING (
    app_setting('app.free_crawl_sweep') = 'on'
    AND claimed_at IS NULL
    AND (
      (tenant_id IS NULL AND verified_at IS NULL
        AND created_at < now() - interval '2 days')
      OR (tenant_id IS NOT NULL AND expires_at < now())
    )
  );
CREATE POLICY sweep_unverified ON free_crawls FOR DELETE TO app_rw
  USING (
    tenant_id IS NULL AND verified_at IS NULL AND claimed_at IS NULL
    AND created_at < now() - interval '2 days'
  );

-- Delete an expired, unclaimed free crawl's tenant. app_rw may not delete tenants, so this
-- runs as the owner, and refuses unless the tenant is still only that crawl: every free
-- crawl in it unclaimed and expired, nobody a member, on the free plan, no billing account,
-- no documents, and no crawl queued or running (a deploy must never cut one short).
CREATE FUNCTION purge_unclaimed_free_crawl(tenant uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- The owner is under row-level security too (FORCE): read and delete as the tenant.
  PERFORM set_config('app.tenant_id', tenant::text, true);
  IF NOT EXISTS (SELECT 1 FROM free_crawls WHERE tenant_id = tenant)
     OR EXISTS (
       SELECT 1 FROM free_crawls
        WHERE tenant_id = tenant AND (claimed_at IS NOT NULL OR expires_at >= now())
     )
     OR EXISTS (SELECT 1 FROM memberships WHERE tenant_id = tenant)
     OR EXISTS (SELECT 1 FROM tenants WHERE id = tenant AND plan <> 'free')
     OR EXISTS (SELECT 1 FROM billing_accounts WHERE tenant_id = tenant)
     OR EXISTS (SELECT 1 FROM documents WHERE tenant_id = tenant)
     OR EXISTS (
       SELECT 1 FROM crawls WHERE tenant_id = tenant AND status IN ('queued', 'running')
     )
  THEN
    RETURN false;
  END IF;
  PERFORM set_config('app.actor', 'system:free-crawl-expired', true);
  DELETE FROM tenants WHERE id = tenant;
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION purge_unclaimed_free_crawl(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_unclaimed_free_crawl(uuid) TO app_rw;
