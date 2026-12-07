-- Scheduled re-crawls (Inventory Spec 6). A site's `schedule` is daily, weekly or monthly
-- (null = manual) and `next_crawl_at` is when the pipeline Worker's hourly cron starts its
-- next crawl. The cron runs before any tenant is known, so a lookup policy (like api_keys'
-- key_lookup) lets it see the due sites, and only those, when it sets app.due_sites.

UPDATE sites SET schedule = NULL
 WHERE schedule IS NOT NULL AND schedule NOT IN ('daily', 'weekly', 'monthly');

ALTER TABLE sites
  ADD CONSTRAINT sites_schedule_check
    CHECK (schedule IS NULL OR schedule IN ('daily', 'weekly', 'monthly')),
  ADD COLUMN next_crawl_at timestamptz;

UPDATE sites SET next_crawl_at = now() WHERE schedule IS NOT NULL;

CREATE INDEX sites_next_crawl_idx ON sites (next_crawl_at)
  WHERE schedule IS NOT NULL AND status = 'active';

CREATE POLICY due_lookup ON sites FOR SELECT
  USING (
    app_setting('app.due_sites') = 'on'
    AND schedule IS NOT NULL
    AND status = 'active'
    AND next_crawl_at <= now()
  );
