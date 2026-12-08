-- One place for each plan's limits (ADR-0008 layer 4; ADR completion plan 2.1). Until now
-- they were spread over the pipeline Worker (free pages in allowance.ts, crawl caps in
-- crawl.ts, Starter's yearly pages in billing.ts) and the infrastructure config (page
-- concurrency). The Worker now reads them here; its constants stay only as a fallback for
-- a plan with no row.
--
--   included_pages   pages a plan includes
--   included_per     'once': a hard cap for the tenant's life (free: refused with 402 past it)
--                    'year': per allowance year; pages past it are billed as overage
--   page_concurrency page steps in flight per job (the remediate Workflow's fan-out)
--   concurrent_jobs  jobs a tenant may have running at once. Recorded, not enforced yet:
--                    whether extra jobs wait or are refused is still open.
--   crawl_max_pages  pages one crawl may fetch
--
-- Not tenant data: every tenant may read every row, nobody but the migrator writes them.

CREATE TABLE plan_limits (
  plan text PRIMARY KEY CHECK (plan IN ('free', 'starter', 'team', 'campus', 'system')),
  included_pages integer NOT NULL CHECK (included_pages >= 0),
  included_per text NOT NULL CHECK (included_per IN ('once', 'year')),
  page_concurrency integer NOT NULL CHECK (page_concurrency > 0),
  concurrent_jobs integer NOT NULL CHECK (concurrent_jobs > 0),
  crawl_max_pages integer NOT NULL CHECK (crawl_max_pages > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER plan_limits_set_updated_at
  BEFORE UPDATE ON plan_limits
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- Team, Campus and System are sold by invoice: their included pages are set on each
-- billing account, so the 0 here is only the default for a new one.
INSERT INTO plan_limits
  (plan, included_pages, included_per, page_concurrency, concurrent_jobs, crawl_max_pages)
VALUES
  ('free',       50, 'once',  10,  1,   1000),
  ('starter',  1500, 'year',  20,  3,   5000),
  ('team',        0, 'year',  50, 10,  20000),
  ('campus',      0, 'year', 200, 25, 250000),
  ('system',      0, 'year', 500, 50, 450000);

ALTER TABLE plan_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_limits FORCE ROW LEVEL SECURITY;
CREATE POLICY readable_by_all ON plan_limits FOR SELECT USING (true);

GRANT SELECT ON plan_limits TO app_rw;
