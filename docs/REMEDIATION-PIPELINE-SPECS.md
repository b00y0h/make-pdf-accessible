# Make PDF Accessible — Remediation Pipeline v2 Implementation Specs

These specs replace the mock tagging, hardcoded scores and whole-document worker with the page-parallel, engine-pluggable, validated pipeline defined in `docs/REMEDIATION-PIPELINE-PRD.md` (ADR-0001 to ADR-0005, ADR-0011). Starting state: `services/functions/tag_pdf/main.py`, `alt_text/main.py` and `validate/main.py` return canned values; `services/worker/worker.py` stores the original file as the accessible PDF and writes literal scores; `infra/step-functions/pdf-processing-workflow.json` chains seven Lambdas with no fan-out, and nothing starts it (the Celery worker is the only live path); artifacts are keyed by document id.

Hosting follows ADR-0013: the pipeline runs on Cloudflare (a Workflow per job, Containers for every Python, engine and validator step, R2 for files, Queues for events, Postgres for job and page state), and AWS keeps only KMS, the Object-Locked evidence bucket and Bedrock, reached with IAM Roles Anywhere credentials. Where an older passage in these specs still says Lambda, Fargate, Step Functions, DynamoDB, EventBridge, Secrets Manager or S3 (other than the evidence bucket), read Container, Container, Workflow, Postgres, Queues, Secrets Store and R2. Infrastructure paths follow ADR-0012 (Alchemy): an `infra/alchemy/src/platform/<name>.ts` row is a module the platform stack (`infra/alchemy/stacks/platform.ts`) composes, created when its step needs it; per-environment settings live in `infra/alchemy/src/config.ts`. Terraform resource names in these specs (`aws_*`) mean the equivalent Alchemy resource (`AWS.*`), and Cloudflare resources come from `@alchemy.run/cloudflare`. The legacy Terraform platform root was removed unapplied, so rows that delete or edit its files (DocumentDB, OpenSearch, Lambda layers, v1 Step Functions) are done; recreate only what a spec still needs. CI checks every stack with an offline `alchemy plan`; see `infra/alchemy/README.md` for what runs locally and what needs AWS.

Design decisions these specs follow (ratified in the ADRs or taken in the ADR completion plan, `docs/ADR-COMPLETION-PLAN.md` section 2.1):

- **Recipe fingerprint (ADR-0001).** `recipe` is the lowercase hex SHA-256 of the canonical JSON (keys sorted, no insignificant whitespace, UTF-8) of `{profile, engine.name, engine.version, validator.name, validator.version, BEDROCK_MODEL_ALT_TEXT, BEDROCK_MODEL_SEMANTIC_QA, BEDROCK_MODEL_CLASSIFY, prompt_versions, guardrail_version}`, plus `HTML_BUILDER_VERSION` for the `html_first` profile. `html_first` names an engine too: its HTML is built from the structure tree the tagging engine writes (`mpa_pipeline.exports.html`), so an engine change must re-render it (decided 2026-12-07 when the builder was wired; the earlier rule had `engine` as `null` there). It is the `artifact_index` sort key, `jobs.cache_key`, part of the artifact and evidence prefixes, and recorded in `evidence.json.job`.
- **Ingest runs before the Workflow starts (ADR-0001, ADR-0002).** The API's ingest step hashes the bytes and looks up `artifact_index`; a cache hit returns without creating a `remediate` Workflow instance. The Workflow begins at split.
- **Canonical key layout (ADR-0008).** Every R2 bucket and the S3 evidence bucket key objects as `{tenant_id}/{kind}/...`: `{tenant_id}/incoming/...`, `{tenant_id}/originals/{sha256}.pdf`, `{tenant_id}/artifacts/{sha256}/{recipe}/...`, `{tenant_id}/evidence/{sha256}/{recipe}/{job_id}/`, and `{tenant_id}/pages/{job_id}/...` for split pages. One shared key-builder module (`services/pipeline/src/mpa_pipeline/storage/keys.py`) produces every key.
- **Evidence signing and lock (ADR-0004).** A separate `manifest.json` lists `evidence.json` and every report with its SHA-256; `manifest.sig` is the KMS signature over `sha256(manifest.json)`. Object Lock mode is per environment (`COMPLIANCE` in prod, `GOVERNANCE` in dev and staging); retention defaults to 1,095 days (3 years).
- **Bedrock client (ADR-0011).** `AnthropicBedrock` over bedrock-runtime; defaults `us.anthropic.claude-opus-5-5` for alt text and semantic QA and `us.anthropic.claude-haiku-5-5` for classification, with `us.anthropic.claude-sonnet-5-5` as the eval-gated step-down; structured outputs through `output_config.format`.
- **Per-tenant concurrency (ADR-0002, ADR-0008).** `plan_limits`, keyed on the tiers `free`, `team`, `campus` and `system`, is the single source for both concurrent jobs (enforced at submission) and page concurrency (`page_concurrency`, the Workflow's batch size). `plan_limits` exists since migration 0016 (it also carries included pages and the crawl cap); the Worker reads `page_concurrency` in the split step and falls back to `config.pageConcurrencyByTier` only for a job split before that. Concurrent jobs are recorded in `concurrent_jobs` but not enforced yet.
- **Tenant-scoped storage access (ADR-0008, ADR-0013).** Containers never get bucket-wide R2 credentials: the Workflow mints R2 temporary credentials scoped to `{tenant_id}/` for each job and passes them to the step. Originals and artifacts are written with SSE-C using a per-object data key from KMS (tier or System key, `tenant_id` in the encryption context); the wrapped key is stored on the object's row.

Every file path below was verified against the repository at the time of writing. New directories are marked _Create_.

---

## Spec 1 — Remove mock outputs and hardcoded scores (slice P0)

**Status 2026-12-06: done.** Implemented as written, with these differences. The worker keeps `status = "completed"` and records `remediation` and `validation` objects instead of a new `exports_only` status, because the API's status enum, the dashboard and the web demo all treat `completed` as the end of a job and a new value would have left them polling forever. The preview is kept, but rendered from page 1 with PyMuPDF instead of drawn with placeholder text, so acceptance 2 holds. The alt text step, the HTML export's conformance `<meta>` tags, the text export's accessibility statement, the web demo's generated analysis report and the processing-step list (which named tagging, alt text, contrast and validation steps that do not run) were also removed or rewritten, and the unused `web/components/PDFUploader.tsx` was deleted. `services/worker/tests/test_no_mock_outputs.py` checks acceptance 1 and 2.

### Problem

`services/worker/worker.py` uploads `pdf_content` as `accessible/{doc_id}/accessible.pdf` with the comment `# For now, same as original` and then calls `doc_repo.update_scores` with `{"overall": 92, ...}`; `services/functions/tag_pdf/main.py` returns `tags_applied = 25`; `services/functions/validator/validation_service.py` scores the app's JSON. Any demo misrepresents the product. Target: no artifact or score exists that the pipeline did not produce.

### Files to touch

| File                                                                                                                                                                      | Action                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/worker/worker.py`                                                                                                                                               | Delete the `accessible_pdf` upload entry and the `update_scores` call; keep `status = "completed"` and record `remediation = {"status": "not_run", "reason": "ENGINE_NOT_CONFIGURED"}` until Spec 3 lands |
| `services/worker/worker.py` (`analysis_report`, preview)                                                                                                                  | Remove the literal scores in `analysis_report` and stop uploading a placeholder preview PNG the pipeline did not render                                                                                   |
| `services/functions/tag_pdf/main.py`                                                                                                                                      | Replace the mock with a guard: unless `ENGINE_DEFAULT` is set (Spec 3 wires it), return `{"status": "failed", "error_code": "ENGINE_NOT_CONFIGURED"}` (a structured result, not an exception)             |
| `services/functions/validate/main.py`                                                                                                                                     | Same pattern; returns `status = "skipped"` with `reason = "validator not configured"`                                                                                                                     |
| `services/functions/tagger/main.py`, `services/functions/validator/`, `services/functions/exporter/`, `services/functions/notifier/`, `services/functions/notify/main.py` | Guard or delete the canned outputs (`tags_applied = 47`, scores computed from the app's own JSON, mock notification counts)                                                                               |
| `dashboard/src/app/(dashboard)/documents/page.tsx`, `dashboard/src/lib/api.ts`, `dashboard/src/components/AltTextReview.tsx`, `web/app/documents/[id]/page.tsx`           | Remove score fallbacks and compliance badges that render when no evidence exists                                                                                                                          |
| `integrations/wordpress/make-pdf-accessible.php`                                                                                                                          | Default `make_pdf_accessible_auto_process` to off (ADR-0001: no blanket processing)                                                                                                                       |
| `services/api/app/routes/documents.py`                                                                                                                                    | Stop returning `accessible_pdf` in download listings when the artifact kind is absent                                                                                                                     |
| `dashboard/src/app/(dashboard)/documents/[id]/page.tsx`                                                                                                                   | Show "Accessible PDF: not available for this job" instead of a score badge when no evidence exists                                                                                                        |
| `README.md`, `STATUS.md`                                                                                                                                                  | State what is implemented today; remove "95% Enterprise-Ready"                                                                                                                                            |

### Acceptance criteria

1. `grep -rn '"overall": 92' services/` returns nothing; no code path calls `update_scores` with literals.
2. A demo upload yields HTML, Markdown, CSV and preview artifacts and no `accessible_pdf` artifact.
3. The dashboard document page renders without a score when none exists.

### Implementation

1A. In `services/worker/worker.py`, remove the tuple beginning `("accessible_pdf", f"accessible/{doc_id}/accessible.pdf", ...)` from `uploads` and delete the `scores = {...}` block and `doc_repo.update_scores(...)`.
1B. Replace the body of `lambda_handler` in `services/functions/tag_pdf/main.py` with a guard that reads `os.environ.get("ENGINE_DEFAULT")` and returns `{"doc_id": ..., "status": "failed", "error_code": "ENGINE_NOT_CONFIGURED"}` when unset.
1C. Update the README's status section to a table of implemented vs planned capabilities that links to this document.

---

## Spec 2 — Pipeline package, engine adapter contract and fake engine

**Status:** Planned in detail (2026-12-06); this is the next pipeline spec to build. Depends on nothing.

### Problem

Engine calls are scattered and there is no contract: `tag_pdf` returns a literal, the worker re-implements extraction, and nothing a later spec builds (Specs 3 to 5) can be tested without a PDFix licence. Target: an installable `services/pipeline` package that every pipeline step imports, holding the `EngineAdapter` protocol, a `FakeEngine` that produces real (minimal) tagged PDFs with pikepdf, the shared Pydantic v2 models, the recipe fingerprint and the tenant key-builder, with contract tests that any future adapter must pass. It is type-checked with `mypy --strict` on Python 3.11 and runs in CI as part of `All Required Checks`.

### Locked decisions

- **Layout and import name.** `services/pipeline/` is a project with a `src` layout; the import package is `mpa_pipeline` (`from mpa_pipeline.engines.base import EngineAdapter`). `services/` is not a Python package, so `services.pipeline` imports would only work from the repository root and never inside a container image. Every image installs the package with `pip install ./services/pipeline`.
- **Python 3.11, strict.** The package's own `pyproject.toml` sets `requires-python = ">=3.11"`, mypy `strict = true` with `python_version = "3.11"`, and Ruff `target-version = "py311"`. The root `pyproject.toml` (3.9 targets, not strict) is not changed here.
- **Synchronous, bytes in and bytes out.** Adapters take and return bytes and models; they never touch R2, S3, the database or the network. Task entrypoints (Spec 3) own I/O. This keeps contract tests fast and identical for every engine.
- **Models are frozen.** Every model sets `model_config = ConfigDict(frozen=True, extra="forbid")`, so evidence data cannot be mutated after it is computed and unknown fields fail loudly.
- **The fake engine is honest.** `FakeEngine` reports `name = "fake"` and its own version; the recipe includes them, so fake output can never be served from the cache as if a real engine had produced it.
- **Fixtures are generated, then committed.** A deterministic generator writes the 40-page and scanned fixtures; the files are committed so Spec 5's local Workflow test can read them without the generator, and a test checks the committed bytes match the generator's output.

### Files to touch

| File                                                                                                                  | Action                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/pipeline/pyproject.toml`                                                                                    | Create: project `mpa-pipeline`, dependencies `pydantic>=2.13`, `pikepdf>=10.18`; extras `dev` = `pytest`, `mypy`, `ruff`, `black`; mypy strict 3.11; Ruff py311; pytest `testpaths = ["tests"]`                                          |
| `services/pipeline/README.md`                                                                                         | Create: what the package is, how to install and test it, the adapter contract in one paragraph                                                                                                                                           |
| `services/pipeline/src/mpa_pipeline/__init__.py`, `py.typed`                                                          | Create: package version `__version__ = "0.1.0"`; `py.typed` marks it typed for consumers                                                                                                                                                 |
| `services/pipeline/src/mpa_pipeline/models.py`                                                                        | Create: `JobStatus`, `Profile`, `PageText`, `TextBlock`, `TagOptions`, `TaggedPage`, `DocMeta`, `EngineCapabilities`, `QAElement`, `ManifestEntry`, `EvidenceManifest`                                                                   |
| `services/pipeline/src/mpa_pipeline/engines/__init__.py`, `base.py`                                                   | Create: the `EngineAdapter` protocol (`runtime_checkable`) and `EngineError` with a machine-readable `error_code`                                                                                                                        |
| `services/pipeline/src/mpa_pipeline/engines/fake.py`                                                                  | Create: `FakeEngine` over pikepdf                                                                                                                                                                                                        |
| `services/pipeline/src/mpa_pipeline/engines/registry.py`                                                              | Create: `get_engine(name)` returning an adapter by name; only `fake` is registered now; unknown names raise `EngineError("ENGINE_NOT_CONFIGURED")`                                                                                       |
| `services/pipeline/src/mpa_pipeline/recipe.py`                                                                        | Create: `RecipeInputs` model and `compute_recipe(inputs) -> str` (canonical JSON, SHA-256 hex)                                                                                                                                           |
| `services/pipeline/src/mpa_pipeline/storage/__init__.py`, `keys.py`                                                   | Create: the tenant-prefixed key-builder (`incoming_key`, `original_key`, `artifact_prefix`, `evidence_prefix`, `page_key`) with input validation                                                                                         |
| `services/pipeline/tests/conftest.py`                                                                                 | Create: the `engine` fixture parametrised over registered adapters, and fixture-file loaders                                                                                                                                             |
| `services/pipeline/tests/test_engine_contract.py`                                                                     | Create: contract tests run against every adapter                                                                                                                                                                                         |
| `services/pipeline/tests/test_fake_engine.py`, `test_models.py`, `test_recipe.py`, `test_keys.py`, `test_fixtures.py` | Create                                                                                                                                                                                                                                   |
| `services/pipeline/tests/fixtures/generate.py`                                                                        | Create: deterministic generator for `born-digital-40p.pdf` and `scanned-3p.pdf`                                                                                                                                                          |
| `services/pipeline/tests/fixtures/born-digital-40p.pdf`, `scanned-3p.pdf`                                             | Create (generated)                                                                                                                                                                                                                       |
| `services/shared/models.py`                                                                                           | Unchanged. The plan placed `JobStatus` there; it lives in `mpa_pipeline.models` instead, so the shared module (3.9-era, used by the worker) does not grow a second job model. Spec 9 moves the remaining shared models into the package. |
| `.github/workflows/required-checks.yml`                                                                               | Add a `pipeline-tests` job (Python 3.11: install `./services/pipeline[dev]`, `ruff check`, `black --check`, `mypy`, `pytest`) and add it to `All Required Checks`                                                                        |
| `Makefile`                                                                                                            | Add `test-pipeline` and `typecheck-pipeline` targets (run in `venv/`), (`make lint` already covers the package: Ruff picks up its `pyproject.toml`)                                                                                      |

### Acceptance criteria

1. `cd services/pipeline && mypy` passes with `strict = true` on Python 3.11, and `FakeEngine` is accepted wherever an `EngineAdapter` is expected (a typed assignment in `test_engine_contract.py` proves it statically; `isinstance(engine, EngineAdapter)` proves it at runtime).
2. The contract tests take the adapter from a parametrised fixture (`fake` today; Spec 3 adds `pdfix` and the Adobe adapter adds `adobe_autotag`) and assert, for every page of `born-digital-40p.pdf`: `tag_page` returns a one-page PDF that pikepdf opens, with `/MarkInfo /Marked true` and a `/StructTreeRoot`; `merge` of all 40 returns a 40-page PDF with `/Lang` and `/Title` from `DocMeta`, `/ViewerPreferences /DisplayDocTitle true`, a structure tree, and XMP `pdfuaid:part` equal to the profile's part; `capabilities()` is stable across calls.
3. `tag_page` on a page of `scanned-3p.pdf` with no `PageText` succeeds and records `ocr_required = True` in `TaggedPage`; with `PageText` it uses the text's language and block count.
4. `compute_recipe` matches committed golden values for three input sets, changes when any single field changes, does not change when keys are reordered, and includes `html_builder_version` only for the `html_first` profile (a validation error otherwise).
5. The key-builder produces exactly the layout in the design decisions above, and rejects a `tenant_id` that is not a UUID, a `sha256` that is not 64 lowercase hex characters, a recipe that is not 64 lowercase hex characters, and any path component containing `/` or `..`.
6. `JobStatus` contains `partial`; `EvidenceManifest` round-trips through JSON, sorts its entries by path, and `canonical_bytes()` is byte-identical across runs (the input the KMS signature in Spec 4 is computed over).
7. The committed fixtures match the generator's output: same page count, content streams and image data. (Compared structurally rather than byte for byte, so a pikepdf or qpdf upgrade that only changes serialisation does not fail the suite.)
8. The `pipeline-tests` job passes in CI and is part of `All Required Checks`.

### Implementation

2A. **Project.** `pyproject.toml` with setuptools `src` layout. Tool config lives in this file so the root config does not apply: `[tool.mypy] strict = true, python_version = "3.11", files = ["src", "tests"]`, plus `[[tool.mypy.overrides]] module = "pikepdf.*"` only if pikepdf's bundled types prove incomplete; `[tool.ruff] target-version = "py311", line-length = 88` with the root's rule set; `[tool.black] target-version = ["py311"]`.

2B. **Models (`models.py`).**

```python
class JobStatus(StrEnum):
    queued, splitting, processing_pages, merging, validating, qa,
    evidence, completed, partial, failed, cancelled        # from the pipeline PRD

class Profile(StrEnum):
    pdf_ua1_standard, pdf_ua2_math, html_first, forms

PROFILE_PDFUA_PART: dict[Profile, int | None]   # ua1 -> 1, ua2_math -> 2, forms -> 1, html_first -> None

class TextBlock(Model):  text: str; kind: Literal["heading", "paragraph", "list_item", "table_cell", "caption", "other"]; level: int | None (1..6, headings only)
class PageText(Model):   page_number: int (>=1); lang: str | None; blocks: tuple[TextBlock, ...]; source: Literal["text_layer", "textract"]; confidence: float | None (0..1)
class TagOptions(Model): profile: Profile; lang: str (BCP 47, default "en"); page_number: int (>=1)
class TaggedPage(Model): page_number: int; pdf: bytes; struct_elements: int (>=0); ocr_required: bool; engine: str; engine_version: str
class DocMeta(Model):    title: str (non-empty); lang: str; profile: Profile; subject: str | None
class EngineCapabilities(Model): tables: bool; lists: bool; forms: bool; math: bool; languages: tuple[str, ...]; max_pages_per_call: int (>=1); pdfua_parts: tuple[int, ...]
class QAElement(Model):  element_id: str; page_number: int; kind: Literal["figure", "heading", "table", "reading_order", "link", "form_field"]; confidence: float (0..1); finding: str | None; model: str; prompt_version: str
class ManifestEntry(Model): path: str (relative, no leading "/"); sha256: str (64 hex); bytes: int (>=0)
class EvidenceManifest(Model):
    schema_version: Literal["manifest.v1"]; job_id: UUID; tenant_id: UUID; document_sha256: str; recipe: str
    entries: tuple[ManifestEntry, ...]   # validator sorts by path, rejects duplicates
    signing_key_arn: str | None; created_at: datetime (UTC)
    def canonical_bytes(self) -> bytes   # json.dumps(model_dump(mode="json"), sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
```

`Model` is a private base with the frozen, `extra="forbid"` config. `pdf: bytes` fields are excluded from `repr` so logs never carry document content.

2C. **Adapter contract (`engines/base.py`).**

```python
@runtime_checkable
class EngineAdapter(Protocol):
    @property
    def name(self) -> str: ...
    @property
    def version(self) -> str: ...
    def tag_page(self, page_pdf: bytes, page_text: PageText | None, options: TagOptions) -> TaggedPage: ...
    def merge(self, pages: Sequence[TaggedPage], doc_meta: DocMeta) -> bytes: ...
    def capabilities(self) -> EngineCapabilities: ...

class EngineError(Exception):
    def __init__(self, error_code: str, message: str) -> None   # e.g. ENGINE_NOT_CONFIGURED, INVALID_INPUT, ENCRYPTED_PDF
```

Contract rules the tests enforce: `tag_page` input must be exactly one page (else `EngineError("INVALID_INPUT")`); `merge` takes pages in any order, sorts them by `page_number`, rejects duplicates and an empty list, and accepts gaps, because a `partial` job merges the pages that succeeded (Spec 5); adapters never mutate their inputs.

2D. **`FakeEngine` (`engines/fake.py`).** `tag_page`: open with pikepdf, add `/MarkInfo << /Marked true >>`, and build a `/StructTreeRoot` with one `/Document` element whose children are one `/P` per text block (or a single `/Figure` with `/Alt "Scanned page; text not recognised"` when there is no text and the page is image-only), with a `/ParentTree`; set `ocr_required` when the page has no text-layer and no `PageText`. It does not attach marked-content to page content streams, so veraPDF will still fail it; it exists to give downstream steps a structurally valid tagged PDF, not a compliant one. `merge`: concatenate the pages with pikepdf, rebuild one structure tree whose `/Document` holds each page's children in page order, set `/Lang`, `/Info /Title`, `/ViewerPreferences /DisplayDocTitle true`, and XMP `dc:title` plus `pdfuaid:part` when the profile has a part. `version` is the package version.

2E. **Recipe (`recipe.py`).** `RecipeInputs` mirrors the fingerprint defined at the top of this document: `profile`, `engine_name | None`, `engine_version | None`, `validator_name`, `validator_version`, `model_alt_text`, `model_semantic_qa`, `model_classify`, `prompt_versions: dict[str, str]`, `guardrail_version | None`, `html_builder_version | None` (required for, and only allowed with, `html_first`; `engine_*` must be `None` for `html_first` and set otherwise). `compute_recipe` hashes `json.dumps(inputs.model_dump(mode="json"), sort_keys=True, separators=(",", ":"), ensure_ascii=False)` encoded as UTF-8.

2F. **Key-builder (`storage/keys.py`).** Pure functions returning strings: `incoming_key(tenant_id, upload_id)` → `{tenant}/incoming/{upload_id}.pdf`; `original_key(tenant_id, sha256)` → `{tenant}/originals/{sha256}.pdf`; `artifact_prefix(tenant_id, sha256, recipe)` → `{tenant}/artifacts/{sha256}/{recipe}/`; `evidence_prefix(tenant_id, sha256, recipe, job_id)` → `{tenant}/evidence/{sha256}/{recipe}/{job_id}/`; `page_key(tenant_id, job_id, page_number)` → `{tenant}/pages/{job_id}/{page:05d}.pdf`. Tenant and job ids are `UUID` objects, rendered lowercase.

2G. **Fixtures.** `generate.py` writes, with fixed document ids and no timestamps: `born-digital-40p.pdf` (40 Letter pages; each has a Helvetica heading "Section N" and three paragraphs, so text-layer detection and page counts are testable) and `scanned-3p.pdf` (3 pages, each a single grey-scale image XObject with no text operators). Run as `python tests/fixtures/generate.py`; `test_fixtures.py` regenerates into a temporary directory and compares each page's content stream and image data.

2H. **CI and Makefile.** `pipeline-tests` job in `required-checks.yml`: checkout, `setup-python` 3.11, `pip install "./services/pipeline[dev]"`, then in `services/pipeline`: `ruff check .`, `black --check .`, `mypy`, `pytest -q`. Add `needs.pipeline-tests.result` to the `All Required Checks` gate. Makefile: `test-pipeline` (`./venv/bin/pip install -e "services/pipeline[dev]"` once, then `cd services/pipeline && ../../venv/bin/pytest`), `typecheck-pipeline` (`mypy`), and both added to `help`.

### Out of scope

The PDFix and Adobe adapters (Spec 3 and step 9 of the ADR completion plan's build order), task entrypoints and Dockerfiles (Spec 3), the evidence assembler and signing (Spec 4: this spec only defines `EvidenceManifest` and its canonical bytes), R2, S3 or database clients, and moving worker modules into the package (Spec 9).

---

## Spec 3 — PDFix engine container

### Problem

No real tagging engine exists. Target: an `engine-pdfix` container image that implements the adapter over the PDFix SDK, runs as a Cloudflare Container called by the `remediate` Workflow, receives its licence from Secrets Store, and reads and writes R2 with tenant-scoped temporary credentials.

### Files to touch

| File                                                                                | Action                                                                                                                                                                       |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/pipeline/engines/pdfix.py`                                                | Create: adapter over the PDFix Python SDK                                                                                                                                    |
| `services/pipeline/tasks/tag_page_task.py`, `services/pipeline/tasks/merge_task.py` | Create: container entrypoints behind a small HTTP server (read the R2 input key, write the output key, return a small JSON result)                                           |
| `services/pipeline/Dockerfile.engine-pdfix`                                         | Create (linux/amd64)                                                                                                                                                         |
| `infra/alchemy/src/platform/containers.ts`                                          | Create: Container applications `engine-pdfix` and `validator-verapdf` (instance type, max instances, `sleepAfter`), the Durable Object classes that front them, log settings |
| `infra/alchemy/src/platform/secrets.ts`                                             | Add the `pdfix_license` Secrets Store secret (value supplied out of band), bound to the `engine-pdfix` Container's Worker                                                    |
| `.github/workflows/build-and-deploy-lambda.yml`                                     | Add the engine images to the build matrix, pushed to Cloudflare's container registry (rename the workflow to `build-and-deploy-services.yml` in a later spec)                |

### Acceptance criteria

1. `docker run engine-pdfix tag-page --input r2://.../pages/1.pdf` (or a local file) writes a tagged page whose structure tree has headings and paragraphs on the fixture `e2e/fixtures/test-document-with-rich.pdf` page 1.
2. The Container completes a page in under 120 s at the eval set's p95, including a cold start.
3. A Container started with credentials for tenant A cannot read or write any key under tenant B's prefix.
4. The licence is never logged or written to the image; activation in a container that sleeps when idle follows PDFix's answer to the licensing questions (ADR-0003).

### Implementation

3A. Adapter maps PDFix's tagging API to `tag_page`; `capabilities()` reports tables, lists, languages from the SDK; `merge` uses the SDK's document assembly, then sets `/Lang`, `/Title`, XMP `pdfuaid:part` per profile.
3B. Entrypoints accept `job_id`, `page`, `profile`, `input_key`, `output_key` and the scoped R2 credentials; they return `{status, duration_ms, engine}` to the Workflow step, which updates `page_tasks` in Postgres and sends `page.tagged` to the `job-events` queue.

---

## Spec 4 — veraPDF validator task and evidence pack v1

**Status:** Built (2026-12-06), except the Workflow's validate step, which Spec 5 wires to these services. As built: the validator is `mpa_pipeline.validation` (runner, parser, `POST /validate` service) rather than `tasks/validate_task.py`; the schema is `src/mpa_pipeline/evidence/schema/evidence.v1.json` and the verifier `src/mpa_pipeline/evidence/verify.py` (one self-contained file), both shipped in the package; signing is behind `mpa_pipeline.signing` (`KmsSigner`, `LocalKeySigner`). Locally, moto stands in for S3 Object Lock and KMS (`docker compose --profile pipeline`, `scripts/evidence_e2e.py`, CI job `pipeline-containers`). Not done here: `docs/eval/README.md` (no eval set yet) and deleting `services/functions/validate/` (Spec 9 retires the v1 functions together).

### Problem

Nothing validates the produced file; nothing durable records the result. Target: a `validator-verapdf` Container that runs veraPDF CLI against the merged PDF, plus an evidence step in the `pipeline` Container that assembles `evidence.json`, the reports and the timeline, writes a `manifest.json` listing each of them with its SHA-256, signs the manifest with KMS and writes everything to the S3 evidence bucket with Object Lock (ADR-0004: evidence stays on AWS).

### Files to touch

| File                                                      | Action                                                                                                                                                           |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/pipeline/Dockerfile.validator-verapdf`          | Create (veraPDF CLI, Java runtime)                                                                                                                               |
| `services/pipeline/tasks/validate_task.py`                | Create: runs `verapdf --format json --flavour ua1` (or `ua2`), writes `validator/verapdf.json`                                                                   |
| `workers/pipeline/src/remediate.ts` (validate step)       | The Workflow's validate step calls `validator-verapdf` for PDF profiles or `validator-html` (Spec 8) for `html_first`; `services/functions/validate/` is deleted |
| `services/pipeline/src/mpa_pipeline/evidence/assemble.py` | Create: evidence assembler, run by the `pipeline` Container's `evidence` entrypoint                                                                              |
| `services/pipeline/evidence/schema/evidence.v1.json`      | Create: JSON Schema                                                                                                                                              |
| `services/pipeline/src/mpa_pipeline/aws.py`               | Create: boto3 session from IAM Roles Anywhere (`credential_process` with AWS's signing helper)                                                                   |
| `infra/alchemy/src/platform/evidence.ts`                  | Create: `pdf_evidence` S3 bucket with Object Lock in `config.evidenceObjectLockMode` and default retention `config.evidenceRetentionDays`, SSE-KMS               |
| `infra/alchemy/src/config.ts`                             | Add `evidenceObjectLockMode` (`COMPLIANCE` in prod, `GOVERNANCE` in dev and staging) and `evidenceRetentionDays` (default 1095)                                  |
| `infra/alchemy/src/platform/kms.ts`                       | Create: asymmetric signing key `evidence` (RSA-3072, SIGN_VERIFY)                                                                                                |
| `infra/alchemy/src/platform/roles-anywhere.ts`            | Create: the `pipeline` profile and role; grant `kms:Sign` on the evidence key and `s3:PutObject` with Object Lock headers on the evidence bucket                 |
| `docs/eval/README.md`                                     | Create: eval set description and how to run it                                                                                                                   |

### Acceptance criteria

1. For the fixture documents, `validator/verapdf.json` exists in the evidence prefix and `evidence.json` validates against `evidence.v1.json`.
2. `manifest.sig` verifies over `sha256(manifest.json)` with the key's public key using `services/pipeline/evidence/verify.py`, and every file `manifest.json` lists matches its recorded SHA-256.
3. Before retention ends, `DeleteObjectVersion` on an evidence object version and a request that shortens its retention both fail with `AccessDenied` (in governance mode, unless the caller holds `s3:BypassGovernanceRetention`). Object Lock does not block a new `PutObject` to the same key; that creates a new version and the locked one is kept.

### Implementation

4A. Evidence assembler input: job id; it lists artifacts in R2, reads validator and QA outputs, computes SHA-256 per artifact, writes `evidence.json` and `timeline.jsonl` (from `job_events`), then writes `manifest.json` listing every file in the pack with its SHA-256, signs `sha256(manifest.json)` with `kms:Sign` (RSASSA_PKCS1_V1_5_SHA_256) and writes `manifest.sig`. The pack lives under `{tenant_id}/evidence/{sha256}/{recipe}/{job_id}/` in the S3 evidence bucket; the API serves it through presigned GET URLs valid 15 minutes.
4B. Object Lock: bucket created with `object_lock_enabled = true` and `aws_s3_bucket_object_lock_configuration` in `config.evidenceObjectLockMode`; per-tenant retention (`tenants.evidence_retention_years`, default 3, increase-only) passed as `ObjectLockRetainUntilDate` on put.

---

## Spec 5 — Split, page fan-out, merge, and the `remediate` Workflow

**Status:** Built for local use (2026-12-06); run it with `make local` (`docs/LOCAL-PIPELINE.md`). As built: the jobs API and ingest live in the TypeScript Worker (`workers/pipeline/src/api.ts`: `POST /v1/jobs`, `GET /v1/jobs[/{id}[/pages|/output|/validation|/inspect|/original]]`, `GET /v1/jobs/{id}/pages/{n}/{source|tagged}`) rather than `services/api/app/services/ingest.py`; the Workflow is `workers/pipeline/src/remediate.ts` and its page fan-out is a pool of at most `page_concurrency` page steps; the `pipeline` Container is one HTTP server, `mpa_pipeline.tasks.server` (`split`, `tag-page`, `merge`, `evidence`), so `split_task.py` and `merge_task.py` are its routes. Containers receive and return bytes and the Workflow reads and writes R2 itself, so no step needs R2 credentials and no per-job credentials are minted; revisit when a document is too large to pass through a Worker's memory. Tables come from `services/db` (`page_tasks`, `artifact_index`, `jobs.validation`, `evidence_packs`, and `job_events`, which the Queue consumer fills with step and page-attempt events and `GET /v1/jobs/{id}/inspect` reads for the job timeline). The end-to-end test is `tests/test_remediate_local.py` (CI job `pipeline-worker`), not `tests/test_pipeline_integration.py`. OCR and describe (2026-12-07): both run in the `pipeline` Container rather than separate `ocr` and describe images. OCR is `mpa_pipeline.tasks.ocr` (route `/ocr-page`): OCRmyPDF with Tesseract and the pdfium rasteriser, no Ghostscript, `PageText.source` renamed from `textract` to `ocr`, mean word confidence in `page_tasks.ocr_confidence`, and an `ocr_page` review item under `OCR_REVIEW_CONFIDENCE`; the OCR text goes to `tag-page` as JSON `{pdf_b64, page_text}`. The recipe gains `ocr_engine` (omitted from the canonical JSON when null, so existing recipes are unchanged). The per-page describe step is `mpa_pipeline.describe` (route `/describe-page`): figure crops with pypdfium2 instead of PyMuPDF (AGPL), alt text from a stub or from Claude on Bedrock (`ALT_TEXT_MODE`), each machine description an open `alt_text` review item and a `figure` entry in `qa/elements.jsonl`. Not done yet: the post-merge QA step and the review workbench API (Spec 6), webhooks, and `timeline.jsonl` in the evidence pack built from `job_events` rows (it is still built from the Workflow's own step list), the Alchemy module `infra/alchemy/src/platform/pipeline.ts` for deployed stages, starting a job from an object already in `incoming`, and page ranges for documents over 5,000 pages.

### Problem

`infra/step-functions/pdf-processing-workflow.json` runs whole-document Lambdas serially. Target: an ingest step in the API that runs before the Workflow starts, then a `remediate` Cloudflare Workflow with split → page fan-out (OCR?, tag, describe) → merge → validate → QA → exports → evidence → notify, page state in Postgres, and per-tier concurrency.

### Files to touch

| File                                                                             | Action                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workers/pipeline/src/remediate.ts`                                              | Create: the `remediate` Workflow (TypeScript): steps, per-page batches of `page_concurrency`, retries with backoff, per-page failure capture, R2 temporary-credential minting per job                                                  |
| `workers/pipeline/src/events.ts`                                                 | Create: the `job-events` Queue consumer, writing `job_events` and sending webhooks                                                                                                                                                     |
| `infra/alchemy/src/platform/pipeline.ts`                                         | Create: the Workflow, the `job-events` Queue, the `pipeline` and `ocr` Container applications, R2 buckets `pages` (lifecycle: delete after 7 days) and `artifacts`, the Hyperdrive binding                                             |
| `services/db/src/mpa_db/migrations/sql/0002_documents_jobs.sql`                  | Done: `page_tasks` (primary key `(job_id, page_number)`) and `artifact_index` (unique on `tenant_id`, `sha256`, `recipe`), both with forced RLS                                                                                        |
| `services/pipeline/src/mpa_pipeline/recipe.py`                                   | Create: the recipe fingerprint (canonical JSON and SHA-256, as defined at the top of this document), with golden-value tests                                                                                                           |
| `services/pipeline/src/mpa_pipeline/storage/keys.py`                             | Create: the shared tenant-prefixed key-builder every writer uses                                                                                                                                                                       |
| `services/api/app/services/ingest.py`                                            | Create: runs before the Workflow starts (streamed SHA-256, encrypted-PDF rejection, `artifact_index` lookup, quota check after the lookup); on a hit records `cache_hit = true` and emits `job.completed` without creating an instance |
| `services/pipeline/tasks/split_task.py`, `services/pipeline/tasks/merge_task.py` | Create: `pipeline` Container entrypoints                                                                                                                                                                                               |
| `services/pipeline/tasks/ocr_task.py`, `services/pipeline/Dockerfile.ocr`        | Create: OCRmyPDF and Tesseract per page, writing `page_tasks.ocr_confidence`; replaces `services/functions/ocr` and Textract; rename the `PageText.source` value `textract` to `ocr` in `mpa_pipeline.models`                          |
| `services/functions/router/main.py`                                              | Delete; the API creates the Workflow instance with `profile` and `tenant_id`                                                                                                                                                           |
| `infra/alchemy/src/config.ts`                                                    | Add `pageConcurrencyByTier` (keyed `free`, `team`, `campus`, `system`): defaults until `plan_limits` exists                                                                                                                            |
| `tests/test_pipeline_integration.py`                                             | Extend with a local run of the Workflow under `alchemy dev` using the fake engine                                                                                                                                                      |

### Acceptance criteria

1. A 40-page fixture completes with 40 `page_tasks` rows in `succeeded`; making one page's container fail on every attempt yields a `partial` document listing that page.
2. Two submissions of the same bytes with the same recipe produce one `artifact_index` row; the second job reports `cache_hit = true` and creates no Workflow instance.
3. The number of page steps in flight never exceeds the tenant tier's `page_concurrency`.
4. No step result exceeds 1 MiB: steps pass R2 keys and small JSON only.

### Implementation

5A. Split (`pipeline` Container, pikepdf): writes `{tenant_id}/pages/{job_id}/{n:05d}.pdf` in the `pages` bucket and returns `{ "pages": n, "has_text_layer": [...] }` to the Workflow.
5B. Per page, as one batch member: OCR step when the page has no text layer; then the tag step (`engine-pdfix`); then the describe step (`pipeline` Container, Spec 6). A page whose step exhausts its retries is caught in the Workflow code, which writes `page_tasks.status = failed` and lets the batch continue. For documents beyond about 8,000 pages (the 25,000-step limit), the Workflow processes page ranges instead of single pages.
5C. After the fan-out: if any page failed → `status = partial` but proceed to merge with the successful pages so the customer still gets output and evidence marks the gaps.

---

## Spec 6 — Bedrock alt text and semantic QA with confidence, review items and workbench API

**Status:** Semantic QA built (2026-12-17): after merge the `qa` Workflow step posts the merged file to the pipeline Container's `POST /qa` (`services/pipeline/src/mpa_pipeline/qa/`), which samples every heading and table and up to five paragraph runs (cap 40, 6B) and scores them. `QA_MODE=rules` (default) uses deterministic checks only (empty or very long headings, skipped levels, tables without TH, one-row or ragged tables, broken paragraph joins and repeats); `QA_MODE=bedrock` adds one Claude request per document (`BEDROCK_MODEL_SEMANTIC_QA`, prompt `qa.v1`) and keeps the lower confidence. Scores go to `qa/elements.jsonl`; those under `QA_CONFIDENCE_THRESHOLD` (0.6) become `heading_level`, `table_header` or `reading_order` review items, which a person approves or rejects (nothing is written back to the PDF). The recipe's `model_semantic_qa` is the Bedrock model only in bedrock mode (`rules` or `none` otherwise). Workbench built (2026-12-10). The review API is in the pipeline Worker (`workers/pipeline/src/review.ts`: `GET /v1/review`, `GET /v1/review/summary`, `POST /v1/review/{id}` with `approve`, `edit` or `reject`, which needs `review:write` and sets `documents.status = verified` once the current job has no open items); the screen is the dashboard's `/review`, and `/alt-text` redirects to it. Alt text is approved or edited, not rejected (a figure needs words or a decorative mark). Write-back (2026-12-10): answering the last open item of a finished job starts a review run of the `remediate` Workflow (instance `review-<job>-<revision>-<time>`, `reviewRun` in `remediate.ts`). It sends the edits to the `pipeline` Container's `POST /apply-review` (`mpa_pipeline.describe.apply`, which finds `page:N/figure:K` in the merged PDF by each figure's page and order), stores the result at `<artifact prefix>reviewed/<job>/<revision>/output.pdf` so the cached artifact other jobs share is unchanged, validates it again and points `jobs.output_key` at it. It then signs a new pack revision at `<pack prefix>revisions/<n>/` with `review` filled in (`supersedes`, `verified_by`, `edits_applied`) and `review/decisions.jsonl`; the first pack stays as it was. `evidence_packs` gains `revision` and `supersedes_sha256` (migration 0025), and readers take the highest revision. Each edit's `resolution.applied` says whether it reached the file. html_first outputs (2026-12-10): the review run rebuilds the `html_first` page from the reviewed PDF in step `review export html` (`reviewRun` in `workers/pipeline/src/remediate.ts`; `workers/pipeline/workflow-contract.json`), the ADR-0005 run's U3 (`3a12d82`).

### Problem

`services/functions/alt_text/main.py` is a mock; `services/worker/src/pdf_worker/aws/bedrock.py` has a real client but no confidence or structured output; no review model. Target: one Bedrock service used by the per-page describe step and the post-merge QA step, writing `qa/elements.jsonl` and `review_items`.

### Files to touch

| File                                                                                 | Action                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/pipeline/llm/bedrock_client.py`                                            | Create: wrapper over the Anthropic SDK's `AnthropicBedrock` client (bedrock-runtime, credentials from IAM Roles Anywhere, optionally through AI Gateway with `cf-aig-collect-log-payload: false`) reading `BEDROCK_MODEL_*` and `BEDROCK_REGION`; asserts a US inference-profile id; structured outputs through `output_config.format`; per-role effort; retries; token metering including thinking tokens |
| `services/pipeline/prompts/alt_text.v1.md`, `services/pipeline/prompts/qa.v1.md`     | Create: versioned prompts                                                                                                                                                                                                                                                                                                                                                                                  |
| `services/pipeline/tasks/describe_task.py` (replaces `services/functions/alt_text/`) | Create: per-page figure crops (PyMuPDF) → descriptions with `confidence`, `decorative`, `long_description`                                                                                                                                                                                                                                                                                                 |
| `services/pipeline/tasks/qa_task.py`                                                 | Create: semantic QA sampler and scorer, a `pipeline` Container entrypoint                                                                                                                                                                                                                                                                                                                                  |
| `services/api/app/routes/review.py`                                                  | Create: `GET /v1/review/items`, `POST /v1/review/items/{id}`                                                                                                                                                                                                                                                                                                                                               |
| `services/api/app/main.py`                                                           | Mount `review.router` under `/v1`                                                                                                                                                                                                                                                                                                                                                                          |
| `dashboard/src/app/(dashboard)/review/page.tsx`, `dashboard/src/components/review/*` | Create: workbench (queue, viewer, approve/edit/reject, keyboard shortcuts)                                                                                                                                                                                                                                                                                                                                 |
| `dashboard/src/app/(dashboard)/alt-text/page.tsx`                                    | Redirect to `/review?kind=alt_text`                                                                                                                                                                                                                                                                                                                                                                        |
| `infra/alchemy/src/platform/roles-anywhere.ts`                                       | Bedrock IAM on the `pipeline` role: allow `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the US inference-profile ARNs for the configured models and on the foundation-model ARNs in every region those profiles route to; Guardrails ARN variable                                                                                                                                   |

### Acceptance criteria

1. Every figure in the fixture set has an entry in `qa/elements.jsonl` with `confidence` in [0,1]; entries under `QA_CONFIDENCE_THRESHOLD` appear in `GET /v1/review/items`.
2. Approving the last open item sets the document to `verified` and appends `review.verified_by` to the evidence pack (a new manifest version; the prior pack is retained).
3. `usage_meters` (or, before the Enterprise spec lands, `jobs.cost_breakdown`) records Bedrock input/output tokens per job.

### Implementation

6A. Model ids are read from the environment; never hard-code them. Defaults: `BEDROCK_MODEL_ALT_TEXT` and `BEDROCK_MODEL_SEMANTIC_QA` = `us.anthropic.claude-opus-5-5`, `BEDROCK_MODEL_CLASSIFY` = `us.anthropic.claude-haiku-5-5`; `us.anthropic.claude-sonnet-5-5` replaces Opus for a role only after the eval set shows no quality loss. The prompt version and model id are written to `evidence.json.job` and feed the recipe.
6B. QA sampling caps: all headings, all tables, all figures, up to 5 reading-order runs; cap 40 elements per document in the default profile.

---

## Spec 7 — Accessible Link resolver and content-hash cache path

**Status:** Built (2026-12-07) in the pipeline Worker rather than the edge Worker: `GET /v1/links/{tenant}/{sha256}` (`workers/pipeline/src/links.ts`) serves the cached output, or starts a job and answers with the preparing page. It is rate limited per client IP with the Workers Rate Limiting binding `LINK_LIMITER` (120 requests a minute; Alchemy `LINK_RATE_LIMIT`), answering 429 past it. Not built: the `a11y.` custom domain through Cloudflare for SaaS, which needs the production zone (step 16); links use the Worker's own hostname until then.

### Problem

No on-demand entry point. Target: `GET /v1/links/{tenant}/{hash}`, served by the edge Worker on the `a11y.` custom domain and backed by the API.

### Files to touch

| File                                         | Action                                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `services/api/app/routes/links.py`           | Create                                                                                                               |
| `services/api/app/main.py`                   | Mount under `/v1`; exclude from the API-key middleware `excluded_paths` (public, rate limited)                       |
| `services/api/app/services/link_resolver.py` | Create: hash → source URL (from inventory), freshness check (ETag/Last-Modified), `artifact_index` lookup, job start |
| `services/api/app/templates/preparing.html`  | Create: accessible "preparing" page (no auto-refresh faster than 10 s; `aria-live` status)                           |
| `workers/edge/src/links.ts`                  | Create: the edge Worker route for `/v1/links/*` with a rate limit binding                                            |
| `infra/alchemy/src/platform/domains.ts`      | Add the `a11y.` custom domain to the edge Worker                                                                     |

### Acceptance criteria

1. First request for an inventoried PDF returns 202 with the preparing page; after completion, requests stream the artifact from R2 through the edge Worker (SSE-C key unwrapped for the request only); p50 under 300 ms on cache hit.
2. Changing the source bytes triggers a new job on the next request while the old artifacts stay served until the new evidence exists.

---

## Spec 8 — HTML-first profile hardening and validation

**Status:** Built (2026-12-07). The builder is `mpa_pipeline.exports.html` (route `/export-html`), run by the Workflow's export step for `html_first`; validation is `validator-html` (axe-core and the Nu checker). Builder 1.1.0 embeds each figure that has alt text as a `data:` image, cropped from a rendering of what its marked content paints (else its `/BBox`), with other content on the page left out of the crop; pictures stop at 8 MB per page of HTML, after which figures keep only their `role="img"` text alternative. The Accessible Link CSP allows `img-src data:` for this. Validation proof (2026-12-10): CI now proves AC-1 (zero axe violations, zero Nu errors). `tests/test_remediate_local.py` asserts the `html_first` job is compliant with no failed rules and that its pack holds both reports (`validator/axe.json`, `validator/html-validator.json`), and `services/pipeline/tests/test_html_validator.py` runs the fixture test over `born-digital-40p.pdf` and `scanned-3p.pdf` (the ADR-0005 run's U4, `a10f849`).

### Problem

`services/worker/src/semantic_html_builder.py` produces good HTML but is only reachable through the Celery worker, and its output is not validated. Target: the builder runs in the Exports step for `html_first`, output validated with axe-core and the Nu HTML checker, reports stored in the evidence pack.

### Files to touch

| File                                                     | Action                                                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `services/pipeline/exports/html_builder.py`              | Move from `services/worker/src/semantic_html_builder.py` (keep tests)                             |
| `services/pipeline/exports/templates/accessible_html.py` | Move from `services/worker/src/pdf_worker/templates/accessible_html.py`                           |
| `services/pipeline/tasks/exports_task.py`                | Create (replaces `services/functions/exports/`): builds HTML, Markdown, CSV zip; calls validation |
| `services/pipeline/Dockerfile.validator-html`            | Create: Node + axe-core (Playwright) + `vnu.jar`                                                  |
| `services/pipeline/tasks/validate_html_task.py`          | Create                                                                                            |

### Acceptance criteria

1. HTML for the fixture set passes axe with zero violations and Nu with zero errors; reports exist at `validator/axe.json` and `validator/html-validator.json`.
2. Heading levels never skip; tables have `<th scope>`; the document has `lang` and `<title>`.

---

## Spec 9 — Retire the Celery worker and v1 state machine

### Problem

Two pipelines. Target: one, the `remediate` Workflow.

### Files to touch

| File                                                                                                        | Action                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/worker/worker.py`, `services/worker/celeryconfig.py`, `services/api/app/celery_app.py`            | Delete                                                                                                                                                     |
| `services/worker/src/pdf_worker/**`                                                                         | Move reusable modules (`utils/pdf.py`, `quota/*`) into `services/pipeline/`; delete the rest, including the `aws/*` S3, SQS, DynamoDB and Textract clients |
| `docker-compose.yml`                                                                                        | Remove `worker` and Redis (decided 2026-12-07: Redis is dropped; see Decisions below)                                                                      |
| `infra/step-functions/`, `services/functions/` (every Lambda the Workflow's Containers replaced)            | Delete                                                                                                                                                     |
| `infra/alchemy/src/platform/monitoring.ts`                                                                  | Alerts on Workflow failures, Container errors and queue backlog (Cloudflare notifications)                                                                 |
| `Makefile`, `.github/workflows/ci.yml`, `release.yml`, `required-checks.yml`, `build-and-deploy-lambda.yml` | Remove the worker image, build targets, test jobs and required-check entries                                                                               |
| `services/timeout-monitor/`                                                                                 | Delete; Workflow step timeouts and retries replace the heartbeat monitor                                                                                   |
| `services/worker/src/embeddings_service.py`, `chunking_service.py`                                          | Either give the corpus task and Titan embeddings a fourth model role (ADR-0011) or delete them; record which                                               |
| `services/functions/structure/`                                                                             | Fold into the per-page describe step or delete with v1                                                                                                     |
| `PDF_PROCESSING_PIPELINE.md`                                                                                | Replace with a pointer to the PRD and this spec                                                                                                            |

### Decisions

- **Redis is dropped (owner, 2026-12-07).** Nothing deployed uses it: jobs run on Workflows and Queues, state is in Postgres. Rate limits move to the Workers Rate Limiting binding (included with Workers Paid); a Durable Object counter is the fallback if exact per-tenant quotas are needed. No managed Redis is added. Remove `redis` from `docker-compose.yml`, `pyproject.toml`, the Makefile, `README.md`, `CLAUDE.md` and `docs/costs/RUNBOOK.md`.

### Acceptance criteria

1. `grep -rn celery services/ | wc -l` is 0; `make up` starts without a worker container.
2. All entry points (dashboard upload, `/v1/jobs`, connectors, Accessible Link, scheduler) start the `remediate` Workflow.
3. `grep -rn boto3 services/` finds only the evidence, KMS and Bedrock clients in `services/pipeline`.

---

## Suggested execution order

1. Spec 1 first — it is small and unblocks honest demos immediately; everything else builds on a truthful baseline.
2. Spec 2 — the contract and fake engine are prerequisites for testing Specs 3 to 5 without a license.
3. Spec 4 before Spec 3 in calendar time if the PDFix license is not yet signed: validation and evidence work with the fake engine and are the moat.
4. Spec 3 — the real engine; can land whole-document first, then per page.
5. Spec 5 — page parallelism and cache; depends on Specs 2 to 4.
6. Spec 6 — alt text, QA and the workbench; depends on Spec 5's fan-out for per-page describe and on Spec 4 for evidence updates.
7. Spec 8 — HTML profile; independent of 6, depends on 5's Exports step.
8. Spec 7 — Accessible Link; depends on 5's cache and on the Inventory spec for hash → URL mapping.
9. Spec 9 last — only after every entry point uses the Workflow.

Net effect: one Cloudflare Workflow pipeline that produces validated, evidenced outputs from a licensed engine, with page-level resilience, content-hash caching, an on-demand link, and a review workbench.
