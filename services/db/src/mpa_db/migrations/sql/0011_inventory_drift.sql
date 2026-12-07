-- inventory.drift (Inventory Spec 6): webhook endpoints may subscribe to it. The crawl
-- Workflow sends it after a re-crawl that found new, changed or removed documents.
ALTER TABLE webhook_endpoints DROP CONSTRAINT webhook_endpoints_events_check;
ALTER TABLE webhook_endpoints ADD CONSTRAINT webhook_endpoints_events_check
  CHECK (events <@ ARRAY['job.completed', 'job.failed', 'job.partial',
                         'publication.verified', 'inventory.drift']::text[]
         AND cardinality(events) > 0);
