-- 0007_crawler: what the crawler (Inventory Spec 2) needs beyond 0006.
--
-- inventory_items.alternate_urls: other URLs that served the same bytes. The
-- crawler merges duplicates by SHA-256 into the first URL's row and keeps the
-- others here, so a link to any of them finds the item.
--
-- crawl_frontier.referrers: up to 50 [page_url, link_text] pairs for a URL
-- still waiting, so links to a PDF found before it is fetched survive between
-- batches of the crawl Workflow. queued_at orders the queue (breadth first by
-- depth, then discovery).

ALTER TABLE inventory_items
  ADD COLUMN alternate_urls text[] NOT NULL DEFAULT '{}';

CREATE INDEX inventory_items_alternate_urls_idx
  ON inventory_items USING gin (alternate_urls);

ALTER TABLE crawl_frontier
  ADD COLUMN referrers jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(referrers) = 'array'),
  ADD COLUMN queued_at timestamptz NOT NULL DEFAULT clock_timestamp();

DROP INDEX crawl_frontier_pending_idx;
CREATE INDEX crawl_frontier_pending_idx ON crawl_frontier (crawl_id, depth, queued_at)
  WHERE state = 'pending';
