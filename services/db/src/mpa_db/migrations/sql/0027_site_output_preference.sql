-- Per-site override of the HTML-first default (ADR-0005; docs/ADR-COMPLETION-PLAN.md §7).
-- A site's output preference feeds triage ahead of R-HTML-01 and after every exclusion
-- rule (mpa_triage rules R-SITE-PDF-01 and R-SITE-HTML-01). `rules` is today's behaviour:
-- the triage rules decide. The column inherits the table's forced row-level security.
-- Additive: the default fills every existing row without a rewrite.

ALTER TABLE sites
  ADD COLUMN output_preference text NOT NULL DEFAULT 'rules',
  ADD CONSTRAINT sites_output_preference_check
    CHECK (output_preference IN ('rules', 'convert_html', 'remediate_pdf'));
