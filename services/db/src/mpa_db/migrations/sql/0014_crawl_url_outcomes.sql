-- Why a crawl URL ended as it did, and when (Inventory Spec 2). `reason` says why a URL
-- failed or was skipped (http_404, ConnectTimeout, robots, too_large, ...), so a crawl's
-- failures can be listed, and a failed URL keeps the pages that linked to it: most failures
-- are broken links on the site itself. `done_at` gives the crawl's recent pace, for its
-- estimate of the time left.

ALTER TABLE crawl_frontier ADD COLUMN reason text;
ALTER TABLE crawl_frontier ADD COLUMN done_at timestamptz;

CREATE INDEX crawl_frontier_failed_idx ON crawl_frontier (crawl_id)
  WHERE state = 'failed';
