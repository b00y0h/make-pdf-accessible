-- Frontier purge (Inventory Spec 2): crawl_frontier rows exist only to run a crawl. Rows
-- expire seven days after they were queued (0006 expires_at); the pipeline Worker's hourly
-- cron deletes expired rows of crawls that have finished. The cron runs before any tenant is
-- known, so, like due_lookup on sites (0008), these policies apply only inside a transaction
-- that sets app.purge_frontier = 'on', and they show nothing but what may be deleted: the
-- finished crawls, and their expired frontier rows. A crawl that is still queued or running
-- keeps its frontier whatever its age.

CREATE POLICY frontier_purge_lookup ON crawls FOR SELECT
  USING (
    app_setting('app.purge_frontier') = 'on'
    AND status IN ('completed', 'cancelled', 'failed')
  );

CREATE POLICY frontier_purge_select ON crawl_frontier FOR SELECT
  USING (
    app_setting('app.purge_frontier') = 'on'
    AND expires_at <= now()
    AND EXISTS (SELECT 1 FROM crawls c WHERE c.id = crawl_frontier.crawl_id
      AND c.status IN ('completed', 'cancelled', 'failed'))
  );

CREATE POLICY frontier_purge_delete ON crawl_frontier FOR DELETE
  USING (
    app_setting('app.purge_frontier') = 'on'
    AND expires_at <= now()
    AND EXISTS (SELECT 1 FROM crawls c WHERE c.id = crawl_frontier.crawl_id
      AND c.status IN ('completed', 'cancelled', 'failed'))
  );
