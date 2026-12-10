-- Jobs whose Workflow stopped without saying so. A Workflow instance that dies outright
-- (for example on Cloudflare's per-instance subrequest limit) never runs its `fail` step,
-- so its job would sit in a running status for ever and the customer would wait on it.
-- The hourly cron asks each such job's Workflow instance how it is; when the instance
-- errored, was terminated or is gone, the job is marked failed (pipeline Worker
-- stalled.ts). The cron runs before any tenant is known, so this lookup policy shows it
-- running jobs not updated for ten minutes, and only while app.stalled_jobs is on.

CREATE POLICY stalled_lookup ON jobs FOR SELECT
  USING (app_setting('app.stalled_jobs') = 'on'
         AND status IN ('queued', 'splitting', 'processing_pages', 'merging',
                        'validating', 'qa', 'evidence')
         AND updated_at < now() - interval '10 minutes');
