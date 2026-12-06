-- 0002_documents_jobs: documents, jobs, artifacts, review, evidence and the
-- pipeline's state tables (Enterprise Spec 2, Remediation Pipeline PRD and
-- Specs 3 and 5, ADR-0001, ADR-0006).
--
-- Every table carries tenant_id, and every reference to another tenant-scoped
-- row is a composite (tenant_id, id) foreign key, so a row can never point at
-- another tenant's parent even if application code passes the wrong id.
-- Status columns are text with CHECK lists rather than enum types: a value is
-- added by replacing a constraint, inside a transaction.

-- ---------------------------------------------------------------------------
-- documents
-- ---------------------------------------------------------------------------

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size bigint CHECK (byte_size >= 0),
  page_count integer CHECK (page_count >= 0),
  source_kind text NOT NULL DEFAULT 'upload'
    CHECK (source_kind IN ('upload', 'url', 'cms', 'lms', 'api')),
  title text,
  has_text_layer boolean,
  document_class text NOT NULL DEFAULT 'unknown'
    CHECK (document_class IN ('born_digital', 'scanned', 'mixed', 'form',
                              'stem', 'unknown')),
  status text NOT NULL DEFAULT 'inventoried'
    CHECK (status IN ('inventoried', 'queued', 'processing', 'remediated',
                      'verified', 'partial', 'failed', 'exempt')),
  current_job_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sha256),
  UNIQUE (tenant_id, id)
);

CREATE INDEX documents_tenant_status_idx ON documents (tenant_id, status);

CREATE TRIGGER documents_set_updated_at
  BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- ---------------------------------------------------------------------------
-- jobs
-- ---------------------------------------------------------------------------

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'splitting', 'processing_pages', 'merging',
                      'validating', 'qa', 'evidence', 'completed', 'partial',
                      'failed', 'cancelled')),
  profile text NOT NULL
    CHECK (profile IN ('pdf_ua1_standard', 'pdf_ua2_math', 'html_first', 'forms')),
  engine text,
  engine_version text,
  validator_version text,
  qa_model_id text,
  source_sha256 char(64) NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  recipe char(64) NOT NULL CHECK (recipe ~ '^[0-9a-f]{64}$'),
  cache_key text NOT NULL,
  cache_hit boolean NOT NULL DEFAULT false,
  page_count integer CHECK (page_count >= 0),
  failed_pages integer[] NOT NULL DEFAULT '{}',
  workflow_instance_id text,
  output_key text,
  error_code text,
  error_message text,
  -- Pipeline Spec 1 convention: {status: run|not_run|skipped|error, reason?, ...}
  -- so the job API reports what ran without reading R2
  remediation jsonb,
  validation jsonb,
  cost_cents numeric(12, 4),
  cost_breakdown jsonb,
  requested_by uuid REFERENCES users (id) ON DELETE SET NULL,
  requested_via text NOT NULL DEFAULT 'api'
    CHECK (requested_via IN ('dashboard', 'api', 'connector', 'accessible_link',
                             'scheduler')),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id)
    REFERENCES documents (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX jobs_tenant_document_idx ON jobs (tenant_id, document_id);
CREATE INDEX jobs_tenant_status_idx ON jobs (tenant_id, status);
CREATE INDEX jobs_cache_key_idx ON jobs (cache_key);

CREATE TRIGGER jobs_set_updated_at
  BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

ALTER TABLE documents
  ADD CONSTRAINT documents_current_job_fkey
  FOREIGN KEY (tenant_id, current_job_id) REFERENCES jobs (tenant_id, id)
  ON DELETE SET NULL (current_job_id)
  DEFERRABLE INITIALLY DEFERRED;

-- ---------------------------------------------------------------------------
-- page_tasks: per-page pipeline state (high write; batch updates per step)
-- ---------------------------------------------------------------------------

CREATE TABLE page_tasks (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  job_id uuid NOT NULL,
  page_number integer NOT NULL CHECK (page_number >= 1),
  stage text,  -- free text: ocr, tag, describe, ...
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'skipped')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  engine_ms integer,
  ocr_confidence numeric(5, 4) CHECK (ocr_confidence BETWEEN 0 AND 1),
  alt_text_count integer,
  error_code text,
  error_message text,
  started_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  PRIMARY KEY (job_id, page_number),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX page_tasks_tenant_job_status_idx
  ON page_tasks (tenant_id, job_id, status);

CREATE TRIGGER page_tasks_set_updated_at
  BEFORE UPDATE ON page_tasks
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- ---------------------------------------------------------------------------
-- artifact_index: the content-addressed cache (ADR-0001)
-- ---------------------------------------------------------------------------

CREATE TABLE artifact_index (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  recipe char(64) NOT NULL CHECK (recipe ~ '^[0-9a-f]{64}$'),
  job_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'complete', 'failed')),
  artifact_prefix text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sha256, recipe),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id) ON DELETE CASCADE
);

CREATE TRIGGER artifact_index_set_updated_at
  BEFORE UPDATE ON artifact_index
  FOR EACH ROW EXECUTE FUNCTION app_set_updated_at();

-- ---------------------------------------------------------------------------
-- artifacts
-- ---------------------------------------------------------------------------

CREATE TABLE artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  job_id uuid NOT NULL,
  document_id uuid NOT NULL,
  kind text NOT NULL
    CHECK (kind IN ('tagged_pdf', 'html', 'markdown', 'csv_zip', 'epub',
                    'evidence_json', 'validator_report', 'qa_elements',
                    'timeline', 'preview')),
  bucket text NOT NULL,
  object_key text NOT NULL,
  content_type text,
  byte_size bigint CHECK (byte_size >= 0),
  sha256 char(64) CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- SSE-C data key wrapped by the tenant's KMS key (ADR-0008 layer 3)
  wrapped_data_key bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bucket, object_key),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id)
    REFERENCES documents (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX artifacts_tenant_document_idx ON artifacts (tenant_id, document_id);
CREATE INDEX artifacts_tenant_job_idx ON artifacts (tenant_id, job_id);

-- ---------------------------------------------------------------------------
-- review_items: the human review queue (Pipeline Spec P3)
-- ---------------------------------------------------------------------------

CREATE TABLE review_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  job_id uuid NOT NULL,
  element_ref text NOT NULL,
  kind text NOT NULL
    CHECK (kind IN ('alt_text', 'reading_order', 'heading_level', 'table_header',
                    'list_structure', 'language', 'link_text', 'ocr_page')),
  proposed jsonb NOT NULL DEFAULT '{}',
  confidence numeric(5, 4) CHECK (confidence BETWEEN 0 AND 1),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'approved', 'edited', 'rejected')),
  resolution jsonb,
  resolved_by uuid REFERENCES users (id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id)
    REFERENCES documents (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX review_items_queue_idx ON review_items (tenant_id, status, kind);

-- ---------------------------------------------------------------------------
-- evidence_packs (ADR-0004); the pack itself lives in the Object Lock bucket
-- ---------------------------------------------------------------------------

CREATE TABLE evidence_packs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  job_id uuid NOT NULL,
  schema_version text NOT NULL DEFAULT 'evidence.v1',
  evidence_prefix text NOT NULL,
  manifest_sha256 char(64) NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  signing_key text,
  signature_alg text,
  verified_by uuid REFERENCES users (id) ON DELETE SET NULL,
  verified_at timestamptz,
  retain_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, job_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id)
    REFERENCES documents (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX evidence_packs_tenant_document_idx
  ON evidence_packs (tenant_id, document_id);

-- ---------------------------------------------------------------------------
-- document_locations: where a document is found, many per document
-- ---------------------------------------------------------------------------

CREATE TABLE document_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('url', 'cms', 'lms', 'upload', 'api')),
  -- URL, or the source system's id for the file (CMS attachment, LMS file)
  locator text NOT NULL,
  connector text,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, document_id, kind, locator),
  FOREIGN KEY (tenant_id, document_id)
    REFERENCES documents (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX document_locations_locator_idx ON document_locations (tenant_id, locator);

-- ---------------------------------------------------------------------------
-- idempotency_keys: replay protection for POST /v1/jobs and similar
-- ---------------------------------------------------------------------------

CREATE TABLE idempotency_keys (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  scope text NOT NULL,
  request_sha256 char(64) NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  response_status integer,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (tenant_id, scope, key)
);

CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['documents', 'jobs', 'page_tasks', 'artifact_index',
                           'artifacts', 'review_items', 'evidence_packs',
                           'document_locations', 'idempotency_keys']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = app_current_tenant_id()) '
      'WITH CHECK (tenant_id = app_current_tenant_id())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_rw', t);
  END LOOP;
END
$$;
