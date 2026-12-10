-- Evidence pack revisions (Pipeline Spec 6, acceptance 2). When the last open review item of
-- a job is answered, the pipeline writes the reviewed alt text into the delivered PDF and
-- signs a new pack beside the first one (<pack prefix>revisions/<n>/). The first pack stays
-- in Object Lock as it was; each revision names the manifest it supersedes. A job keeps one
-- row per revision, and readers take the highest.

ALTER TABLE evidence_packs
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 1000),
  ADD COLUMN supersedes_sha256 char(64)
    CHECK (supersedes_sha256 IS NULL OR supersedes_sha256 ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT evidence_packs_revision_supersedes
    CHECK ((revision = 1) = (supersedes_sha256 IS NULL));

ALTER TABLE evidence_packs DROP CONSTRAINT evidence_packs_tenant_id_job_id_key;
ALTER TABLE evidence_packs
  ADD CONSTRAINT evidence_packs_tenant_job_revision_key UNIQUE (tenant_id, job_id, revision);
