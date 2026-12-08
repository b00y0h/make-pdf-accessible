-- Crawl resilience (Inventory Spec 2). A URL taken from the frontier stays 'pending' until it
-- is done, so a URL that crashes the crawler (a PDF that runs it out of memory, say) used to
-- be taken first by every retry and fail the whole crawl. `attempts` counts how often a URL
-- was started; past the crawler's limit it is marked 'failed' and the crawl goes on.
--
-- A failed crawl keeps its reason (`error_code`, `error_message`), and can be resumed from its frontier:
-- each resume starts a new Workflow instance, numbered by `resumes`.

ALTER TABLE crawl_frontier ADD COLUMN attempts integer NOT NULL DEFAULT 0
  CHECK (attempts >= 0);

ALTER TABLE crawls ADD COLUMN error_code text;
ALTER TABLE crawls ADD COLUMN error_message text;
ALTER TABLE crawls ADD COLUMN resumes integer NOT NULL DEFAULT 0 CHECK (resumes >= 0);
